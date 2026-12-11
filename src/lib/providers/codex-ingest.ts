import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { open } from "node:fs/promises";
import { setImmediate as yieldToTail } from "node:timers/promises";
import { createZstdDecompress } from "node:zlib";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import type { AgentEvent, CodexIngestRow, RowOrigin, SourceRef } from "@/types";
import {
  createAgent, createEvent, createSession, getAgent, getCodexIngest, getDb, getSession,
  getSessionTokenUsage, upsertCodexIngest, upsertTokenUsage,
} from "@/lib/db";
import {
  agentIdFor, mapEventRecord, ownsCodexRecord, readCodexLines, readLastTimestamp,
  readSessionInfo, readTokenTotals, sessionIdFor, type CodexSessionInfo, type CodexTokenTotals,
} from "./codex-rollout";
import {
  decodeCodexStep, decodeCodexTurn, decodeCodexUsage, newCodexState,
  type CodexRecordLookup, type CodexState,
} from "@/lib/telemetry/codex-calls";
import { decodeCodexQuota } from "@/lib/telemetry/codex-quota";
import { maskSecrets, toPreview } from "@/lib/telemetry/redact";
import {
  deleteSyncedRows, deriveTokenUsage, recordQuotaSample, setAgentFields, setAgentLink,
  upsertModelCall, upsertToolStep, upsertTurn,
} from "@/lib/telemetry/store";
import { OpenAIClient } from "./openai-client";

export interface IngestResult {
  inserted: number;
  newByteOffset: number;
  threadId: string | null;
  hasMore?: boolean;
}

export const LIVE_WINDOW_MS = 5 * 60_000;
const READ_SIZE = 64 * 1024;

interface Checkpoint {
  version: 1;
  byteOffset: number;
  nextLine: number;
  cutoff: number;
  // A restored file can contain both pre-cutover history and later activity.
  discovered?: { end: number; cutoverMs: number };
  archive?: { size: number; mtimeMs: number; prefixHash?: string };
  purged?: boolean;
  // A purge or Clear all removed the session at this byte. Bytes below it are
  // history; only live bytes appended after it bring the session back.
  purgedAt?: number;
  // Cumulative counts at the purge, so fallback totals cover only new work.
  purgedTotals?: CodexTokenTotals | null;
  startOrdinal: number | null;
  decoder: CodexState | null;
  cumulative: CodexTokenTotals | null;
  legacyModel: string;
  incomplete: boolean;
}

function checkpoint(cursor: CodexIngestRow | null, cutoff: number): Checkpoint {
  if (cursor?.telemetry_state) {
    const saved: Checkpoint = JSON.parse(cursor.telemetry_state);
    if (saved.version !== 1) throw new Error("Unsupported Codex checkpoint version");
    return saved;
  }
  return { version: 1, byteOffset: 0, nextLine: 1, cutoff, startOrdinal: null, decoder: null,
    cumulative: null, legacyModel: "codex", incomplete: false };
}

// Yield bounded batches ending at physical newlines. A single large record can
// span multiple reads. An unexpected EOF aborts the transaction for this pass.
export class CompleteLines {
  private pending: Buffer[] = [];

  push(chunk: Buffer): Buffer | null {
    const boundary = chunk.lastIndexOf(10) + 1;
    if (!boundary) {
      this.pending.push(chunk);
      return null;
    }
    const complete = chunk.subarray(0, boundary);
    const bytes = this.pending.length ? Buffer.concat([...this.pending, complete]) : complete;
    this.pending = boundary < chunk.length ? [chunk.subarray(boundary)] : [];
    return bytes;
  }

  remainder() { return Buffer.concat(this.pending); }
}

function* completeBatches(fd: number, start: number, end: number) {
  const lines = new CompleteLines();
  while (start < end) {
    const buf = Buffer.allocUnsafe(Math.min(READ_SIZE, end - start));
    const n = readSync(fd, buf, 0, buf.length, start);
    if (!n) throw new Error("Codex rollout shortened during read");
    start += n;
    const bytes = lines.push(buf.subarray(0, n));
    if (bytes) yield bytes;
  }
}

function plainLookup(fd: number, path: string, end: number, state: Checkpoint): CodexRecordLookup {
  return ref => {
    if (ref.path !== path || !Number.isSafeInteger(ref.offset) || !Number.isSafeInteger(ref.line) ||
        ref.offset < 0 || ref.offset >= end || ref.line < 1) return null;
    if (ref.offset > 0) {
      const previous = Buffer.alloc(1);
      if (readSync(fd, previous, 0, 1, ref.offset - 1) !== 1 || previous[0] !== 10) return null;
    }
    for (const bytes of completeBatches(fd, ref.offset, end)) {
      const newline = bytes.indexOf(10);
      const [entry] = readCodexLines(bytes.subarray(0, newline + 1), path, ref.offset, ref.line);
      if (entry && state.decoder && ownsCodexRecord(entry.record, state.decoder.ownerThreadId, state.startOrdinal)) return entry;
      break;
    }
    return null;
  };
}

function ensureOwner(info: CodexSessionInfo, startedAt = info.started_at) {
  const sessionId = sessionIdFor(info.thread_id);
  const agentId = agentIdFor(info.thread_id);
  const metadata = info.is_subagent ? JSON.stringify({ parent_thread_id: info.parent_thread_id, subagent: true }) : null;
  createSession({ id: sessionId, status: "active", project: maskSecrets(info.project), cwd: maskSecrets(info.cwd),
    entrypoint: maskSecrets(info.entrypoint), started_at: startedAt, ended_at: null, metadata }, "openai");
  createAgent({ id: agentId, session_id: sessionId, parent_agent_id: null, type: "main",
    subagent_type: info.is_subagent ? "codex" : null, description: maskSecrets(info.description),
    status: "working", current_tool: null, started_at: startedAt, ended_at: null, metadata });
  setAgentFields(agentId, { kind: info.kind });
  if (info.parent_thread_id) {
    setAgentLink(agentId, { link_parent_session_id: sessionIdFor(info.parent_thread_id),
      link_parent_agent_id: agentIdFor(info.parent_thread_id), launch_method: "native_subagent", link_quality: "exact" });
  }
}

function sinceBaseline(totals: CodexTokenTotals, base: CodexTokenTotals | null | undefined): CodexTokenTotals {
  if (!base) return totals;
  const since = (k: "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens") =>
    Math.max(0, totals[k] - base[k]);
  return { model: totals.model, input_tokens: since("input_tokens"), output_tokens: since("output_tokens"),
    cache_read_tokens: since("cache_read_tokens"), cache_write_tokens: since("cache_write_tokens") };
}

function writeCumulative(sessionId: string, totals: CodexTokenTotals, now: number) {
  const previous = getSessionTokenUsage(sessionId, LOCAL_MACHINE_ID).find(r => r.model === totals.model);
  if (previous?.provider === "openai" && previous.cost === 0 && previous.input_tokens === totals.input_tokens &&
      previous.output_tokens === totals.output_tokens && previous.cache_read_tokens === totals.cache_read_tokens &&
      previous.cache_write_tokens === totals.cache_write_tokens) return;
  const deleted = getDb().prepare(`SELECT deleted_at FROM sync_deletions WHERE machine_id = ?
    AND table_name = 'token_usage' AND row_key = ?`).pluck().get(LOCAL_MACHINE_ID, JSON.stringify([sessionId, totals.model])) as number | undefined;
  upsertTokenUsage({ session_id: sessionId, ...totals, cost: 0,
    updated_at: Math.max(now, (previous?.updated_at ?? -1) + 1, (deleted ?? -1) + 1) }, "openai");
}

function closeIdle(now: number) {
  const db = getDb();
  const cutoff = now - LIVE_WINDOW_MS;
  const stale = db.prepare(`SELECT s.id, s.updated_at,
    (SELECT MAX(timestamp) FROM agent_events WHERE machine_id = s.machine_id AND session_id = s.id) AS last_ts
    FROM sessions s WHERE s.machine_id = ? AND s.provider = 'openai' AND s.status = 'active' AND s.updated_at < ?`)
    .all(LOCAL_MACHINE_ID, cutoff) as { id: string; updated_at: number; last_ts: number | null }[];
  const session = db.prepare("UPDATE sessions SET status = 'completed', ended_at = ?, updated_at = ? WHERE machine_id = ? AND id = ?");
  const agents = db.prepare(`UPDATE agents SET status = 'completed', ended_at = ?, current_tool = NULL
    WHERE machine_id = ? AND session_id = ? AND status IN ('working', 'idle')`);
  for (const row of stale) {
    const end = row.last_ts ?? cutoff;
    // The last owned record may have produced no event, so `end` can sit below
    // the stored version. The completion must be a strictly newer version, or
    // the hub's session guard drops it as a duplicate.
    session.run(end, Math.max(row.updated_at + 1, end), LOCAL_MACHINE_ID, row.id);
    agents.run(end, LOCAL_MACHINE_ID, row.id);
  }
  return stale.length;
}

export function closeIdleCodexSessions(now: number = Date.now()): number {
  return getDb().transaction(closeIdle).immediate(now);
}

function updateActivity(threadId: string, lastTs: number, live: boolean, tool: string | null) {
  const end = live ? null : lastTs;
  const sessionStatus = live ? "active" : "completed";
  getDb().prepare(`UPDATE sessions SET updated_at = ?, status = ?, ended_at = ?
    WHERE machine_id = ? AND id = ? AND (updated_at IS NOT ? OR status IS NOT ? OR ended_at IS NOT ?)`)
    .run(lastTs, sessionStatus, end, LOCAL_MACHINE_ID, sessionIdFor(threadId), lastTs, sessionStatus, end);
  const agentStatus = live ? "working" : "completed";
  const currentTool = live ? tool : null;
  getDb().prepare(`UPDATE agents SET status = ?, current_tool = ?, ended_at = ?
    WHERE machine_id = ? AND id = ? AND (status IS NOT ? OR current_tool IS NOT ? OR ended_at IS NOT ?)`)
    .run(agentStatus, currentTool, end, LOCAL_MACHINE_ID, agentIdFor(threadId), agentStatus, currentTool, end);
}

function trackLegacyModel(record: unknown, state: Checkpoint) {
  const context = record as { type?: string; payload?: { model?: unknown } };
  if (context.type === "turn_context" && typeof context.payload?.model === "string" && context.payload.model) {
    state.legacyModel = context.payload.model;
  }
}

// A skipped purged record writes nothing, but its cumulative counts move the
// baseline that totals published after the session returns are measured from.
function skipPurged(record: unknown, state: Checkpoint, decoder: CodexState) {
  if (decoder.exactMode) return;
  trackLegacyModel(record, state);
  const totals = readTokenTotals([record]);
  if (totals) state.cumulative = state.purgedTotals = { ...totals, model: state.legacyModel };
}

// The decoder only needs positioned records and a source lookup. Keep the
// accounting cutover independent of how a reader obtained those records.
function persistTelemetry(record: unknown, ref: SourceRef, state: Checkpoint, decoder: CodexState,
  rowOrigin: RowOrigin, now: number, lookup: CodexRecordLookup, account: () => string) {
  const threadId = decoder.ownerThreadId;
  const sessionId = sessionIdFor(threadId);
  let changed = false;
  let observedTotals = false;
  const wasExact = decoder.exactMode;
  const call = decodeCodexUsage(record, ref, decoder, rowOrigin, now, lookup);
  if (call) {
    if (!wasExact && decoder.exactMode) {
      const deltaIds = getDb().prepare(`SELECT call_id FROM model_calls WHERE machine_id = ? AND provider = 'openai'
        AND session_id = ? AND usage_quality = 'delta'`).pluck().all(LOCAL_MACHINE_ID, sessionId) as string[];
      deleteSyncedRows("model_calls", deltaIds.map(id => ["openai", id]), LOCAL_MACHINE_ID);
    }
    changed = upsertModelCall(call);
  }
  if (!decoder.exactMode) {
    trackLegacyModel(record, state);
    const totals = readTokenTotals([record]);
    if (totals) {
      totals.model = state.legacyModel;
      // A cumulative-only count or a gap keeps the legacy writer in charge.
      const prior = state.cumulative;
      const keys = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"] as const;
      if ((!prior && !call) || (call && call.model !== totals.model) || (prior && prior.model !== totals.model) ||
          keys.some(k => totals[k] !== (prior?.[k] ?? 0) + (call?.[k] ?? 0))) state.incomplete = true;
      state.cumulative = totals;
      observedTotals = true;
    }
  }
  const step = decodeCodexStep(record, ref, decoder, rowOrigin, now);
  if (step) upsertToolStep(step);
  const turn = decodeCodexTurn(record, decoder, rowOrigin, now);
  if (turn) upsertTurn(turn);
  for (const sample of decodeCodexQuota(record, threadId, account)) recordQuotaSample(sample);
  return { changed, observedTotals };
}

function hasExact(threadId: string) {
  return !!getDb().prepare(`SELECT 1 FROM model_calls WHERE machine_id = ? AND provider = 'openai'
    AND session_id = ? AND usage_quality = 'exact' LIMIT 1`).get(LOCAL_MACHINE_ID, sessionIdFor(threadId));
}

// The legacy mapper shortens these fields for display. Mask the whole value
// first so that shortening it cannot leave a recognizable credential prefix.
function legacyEvents(record: unknown, threadId: string) {
  const r = record as { payload?: Record<string, unknown> };
  const p = r.payload;
  if (p) {
    const field = p.type === "web_search_end" ? "query" : p.type === "custom_tool_call" ? "input" :
      p.type === "custom_tool_call_output" ? "output" : null;
    if (field && typeof p[field] === "string") {
      return mapEventRecord({ ...r, payload: { ...p, [field]: maskSecrets(p[field]) } }, threadId);
    }
  }
  return mapEventRecord(record, threadId);
}

interface IngestOptions { root: string; origin: RowOrigin; nowMs: number; untilByte?: number; singleBatch?: boolean }

function unchanged(cursor: CodexIngestRow | null): IngestResult {
  return { inserted: 0, newByteOffset: cursor?.byte_offset ?? 0, threadId: cursor?.thread_id || null };
}

interface BatchOptions {
  lookup: CodexRecordLookup;
  origin: RowOrigin;
  now: number;
  live: boolean;
  events?: AgentEvent[];
  singleBatch?: boolean;
  parseLines?: typeof readCodexLines;
  // Reads the rollout's owner header, to recreate a purged session.
  owner?: () => CodexSessionInfo | null;
}

function persistBatches(filePath: string, path: string, cursor: CodexIngestRow | null, state: Checkpoint,
  batches: Iterable<Buffer>, options: BatchOptions): IngestResult {
  const { lookup, origin, now, live, events, singleBatch, parseLines = readCodexLines, owner } = options;
  const watermark = cursor?.byte_offset ?? 0;
  let priorSession = cursor?.thread_id ? getSession(sessionIdFor(cursor.thread_id), LOCAL_MACHINE_ID) : null;
  if (state.purged) return unchanged(cursor);
  if (priorSession) delete state.purgedAt;
  else if (cursor?.thread_id) {
    // Archives are closed files, and a cursor without a decoder has no position to resume from.
    if (state.archive || !state.decoder || !owner) return unchanged(cursor);
    if (state.purgedAt === undefined) state.purgedTotals = state.cumulative;
    state.purgedAt = Math.max(state.purgedAt ?? 0, watermark);
  }

  if (state.decoder && !state.decoder.exactMode) state.decoder.exactMode = hasExact(state.decoder.ownerThreadId);
  let inserted = 0;
  let changedCalls = false;
  let observedTotals = false;
  let lastTs = 0;
  let tool = cursor?.thread_id ? getAgent(agentIdFor(cursor.thread_id), LOCAL_MACHINE_ID)?.current_tool ?? null : null;
  let accountKey: string | undefined;
  const account = () => accountKey ??= OpenAIClient.readCodexAuth()?.accountId ?? "default";
  const start = state.byteOffset;
  for (const bytes of batches) {
    for (const { record, ref } of parseLines(bytes, path, state.byteOffset, state.nextLine)) {
      if (!state.decoder) {
        const info = readSessionInfo([record]);
        if (!info) continue;
        if (cursor?.thread_id && cursor.thread_id !== info.thread_id) throw new Error("Codex rollout owner changed");
        // Purges keep the local cursor. A restored copy may use a new path.
        priorSession ??= getSession(sessionIdFor(info.thread_id), LOCAL_MACHINE_ID);
        if (!priorSession && getDb().prepare(
          "SELECT 1 FROM codex_ingest WHERE thread_id = ? LIMIT 1"
        ).get(info.thread_id)) {
          state.purged = true;
          upsertCodexIngest({ file_path: filePath, byte_offset: watermark, thread_id: info.thread_id,
            status: state.archive ? "active" : "done", last_seen_at: now, telemetry_state: JSON.stringify(state) });
          return unchanged(cursor);
        }
        ensureOwner(info);
        state.decoder = newCodexState(info.thread_id);
        state.decoder.exactMode = hasExact(info.thread_id);
        state.startOrdinal = info.history_start_ordinal;
        if (ref.offset >= watermark) lastTs = info.started_at;
        continue;
      }
      const decoder = state.decoder;
      const threadId = decoder.ownerThreadId;
      if (!ownsCodexRecord(record, threadId, state.startOrdinal)) continue;
      const sessionId = sessionIdFor(threadId);
      const restoredHistory = state.discovered && ref.offset < state.discovered.end &&
        readLastTimestamp([record]) < state.discovered.cutoverMs;
      const rowOrigin = ref.offset < state.cutoff || restoredHistory ? "backfill" : origin;
      if (state.purgedAt !== undefined) {
        // History and automatic backfill must not resurrect a purged session (ruling F14).
        if (rowOrigin !== "live" || ref.offset < state.purgedAt) {
          skipPurged(record, state, decoder);
          continue;
        }
        const info = owner?.();
        if (info?.thread_id !== threadId) throw new Error("Codex rollout owner changed");
        ensureOwner(info, readLastTimestamp([record]) || now);
        delete state.purgedAt;
      }
      const result = persistTelemetry(record, ref, state, decoder, rowOrigin, now, lookup, account);
      if (result.changed) changedCalls = true;
      if (result.observedTotals) observedTotals = true;

      if (ref.offset < watermark) continue;
      lastTs = Math.max(lastTs, readLastTimestamp([record]));
      for (const ev of legacyEvents(record, threadId)) {
        const toolName = toPreview(ev.tool_name).preview;
        const created = createEvent({ agent_id: agentIdFor(threadId), session_id: sessionId,
          event_type: ev.event_type, tool_name: toolName, summary: toPreview(ev.summary).preview,
          content: toPreview(ev.content).preview, timestamp: ev.timestamp,
          files_affected: ev.files_affected.length ? JSON.stringify(ev.files_affected.map(maskSecrets)) : null,
        }, "openai", ev.source_id);
        if (created.inserted) {
          inserted++;
          if (rowOrigin === "live") events?.push(created);
          if (ev.event_type === "tool_call") tool = toolName;
          else if (ev.event_type === "tool_result") tool = null;
        }
      }
    }
    for (const byte of bytes) if (byte === 10) state.nextLine++;
    state.byteOffset += bytes.length;
    if (singleBatch) break;
  }
  if (state.byteOffset === start) return unchanged(cursor);
  const threadId = state.decoder?.ownerThreadId ?? null;
  if (threadId && state.purgedAt === undefined) {
    const sessionId = sessionIdFor(threadId);
    // A migrated legacy cursor may already include later cumulative counts.
    // Publish reconstructed fallback totals only after catching its watermark.
    const caughtUp = state.byteOffset >= watermark;
    const crossedWatermark = start < watermark && caughtUp;
    if (state.decoder?.exactMode) {
      if (changedCalls) deriveTokenUsage(sessionId, "openai");
    } else if (caughtUp && state.cumulative && (observedTotals || crossedWatermark)) {
      if (state.incomplete || state.legacyModel !== state.cumulative.model) {
        state.incomplete = true;
        writeCumulative(sessionId, sinceBaseline({ ...state.cumulative, model: state.legacyModel }, state.purgedTotals), now);
      } else if (changedCalls || crossedWatermark) {
        deriveTokenUsage(sessionId, "openai");
      }
    }
    const newerActivity = !priorSession || lastTs > priorSession.updated_at;
    if (lastTs && (newerActivity || (!state.archive && (inserted || changedCalls)))) {
      updateActivity(threadId, Math.max(lastTs, priorSession?.updated_at ?? 0), live, tool);
    }
  }
  const byteOffset = Math.max(watermark, state.byteOffset);
  upsertCodexIngest({ file_path: filePath, byte_offset: byteOffset, thread_id: threadId ?? cursor?.thread_id ?? "",
    last_seen_at: now, status: state.archive || live ? "active" : "done", telemetry_state: JSON.stringify(state) });
  return { inserted, newByteOffset: byteOffset, threadId };
}

function readOwner(fd: number, path: string, end: number): CodexSessionInfo | null {
  let offset = 0;
  for (const bytes of completeBatches(fd, 0, end)) {
    for (const { record } of readCodexLines(bytes, path, offset, 1)) {
      const info = readSessionInfo([record]);
      if (info) return info;
    }
    offset += bytes.length;
  }
  return null;
}

function rolloutPath(filePath: string, root: string) {
  const fullPath = realpathSync(filePath);
  const path = relative(realpathSync(root), fullPath);
  if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) throw new Error("Rollout outside Codex root");
  return { fullPath, path };
}

function checkOpened(fd: number, fullPath: string) {
  const stat = fstatSync(fd);
  const named = statSync(fullPath);
  if (!stat.isFile() || stat.dev !== named.dev || stat.ino !== named.ino || realpathSync(fullPath) !== fullPath) {
    throw new Error("Expected a stable regular Codex rollout file");
  }
  return stat;
}

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
function openRollout(filePath: string, root: string) {
  const { path, fullPath } = rolloutPath(filePath, root);
  const fd = openSync(fullPath, readFlags);
  try {
    return { fd, path, stat: checkOpened(fd, fullPath) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

// Snapshot a physical newline, including when the writer has stopped mid-codepoint.
function completeEnd(fd: number, size: number) {
  if (!size) return 0;
  const lastByte = Buffer.allocUnsafe(1);
  if (readSync(fd, lastByte, 0, 1, size - 1) === 1 && lastByte[0] === 10) return size;
  const buf = Buffer.allocUnsafe(Math.min(READ_SIZE, size));
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - buf.length);
    const n = readSync(fd, buf, 0, end - start, start);
    if (n !== end - start) throw new Error("Codex rollout shortened during discovery");
    const last = buf.subarray(0, n).lastIndexOf(10);
    if (last !== -1) return start + last + 1;
    end = start;
  }
  return 0;
}

export function snapshotRollout(filePath: string, root: string, cutoverMs: number, initial: boolean) {
  const cursor = getCodexIngest(filePath);
  if (cursor?.telemetry_state) {
    const state = checkpoint(cursor, 0);
    return state.byteOffset < state.cutoff;
  }
  const { fd, stat } = openRollout(filePath, root);
  try {
    const end = completeEnd(fd, stat.size);
    const cutoff = initial || stat.mtimeMs < cutoverMs ? end : cursor?.byte_offset ?? 0;
    const state = checkpoint(cursor, cutoff);
    if (end > cutoff) state.discovered = { end, cutoverMs };
    upsertCodexIngest({ file_path: filePath, byte_offset: cursor?.byte_offset ?? 0, thread_id: cursor?.thread_id ?? null,
      status: cursor?.status ?? "active", last_seen_at: Date.now(), telemetry_state: JSON.stringify(state) });
    return state.byteOffset < state.cutoff;
  } finally { closeSync(fd); }
}

export function ingestRolloutFile(filePath: string, onEvent?: (e: AgentEvent) => void, opts?: IngestOptions): IngestResult {
  let opened;
  try {
    opened = openRollout(filePath, opts?.root ?? (process.env.CODEX_HOME || join(homedir(), ".codex")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return unchanged(getCodexIngest(filePath));
  }
  const { fd, path, stat } = opened;
  const events: AgentEvent[] | undefined = onEvent ? [] : undefined;
  let result;
  try {
    result = getDb().transaction(() => {
      const end = opts?.untilByte ?? stat.size;
      if (!Number.isSafeInteger(end) || end < 0) throw new RangeError("Invalid Codex byte boundary");
      const cursor = getCodexIngest(filePath);
      if (end > stat.size) return unchanged(cursor);
      const origin = opts?.origin ?? "live";
      const watermark = cursor?.byte_offset ?? 0;
      const historyEnd = origin === "backfill" && !cursor?.telemetry_state ? completeEnd(fd, end) : 0;
      const state = checkpoint(cursor, Math.max(watermark, historyEnd));
      const start = state.byteOffset;
      if (end <= start || stat.size < watermark) return unchanged(cursor);
      const now = opts?.nowMs ?? Date.now();
      // Commit a pending historical prefix before the same file's live suffix.
      const limit = opts?.singleBatch && start < state.cutoff ? Math.min(end, state.cutoff) : end;
      const res = persistBatches(filePath, path, cursor, state, completeBatches(fd, start, limit), {
        lookup: plainLookup(fd, path, end, state), origin, now, live: now - stat.mtimeMs < LIVE_WINDOW_MS,
        events, singleBatch: opts?.singleBatch, owner: () => readOwner(fd, path, end),
      });
      if (state.byteOffset > start && state.byteOffset < end) res.hasMore = true;
      return res;
    }).immediate();
  } finally { closeSync(fd); }
  if (onEvent && events) for (const event of events) onEvent(event);
  return result;
}

// Node 22's native decoder can emit "end" for a truncated final block. Check
// RFC 8878 section 3.1 frame extents too. The native stream checks the payload.
export async function* frameEnds(fd: number, size: number) {
  const buf = Buffer.allocUnsafe(5);
  let pos = 0;
  function header(length: number) {
    if (readSync(fd, buf, 0, length, pos) !== length) throw new Error("Truncated Zstd header");
    pos += length;
    return buf.readUIntLE(0, length);
  }
  let blocks = 0;
  do {
    const magic = header(4);
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      const skip = header(4);
      pos += skip;
    } else {
      if (magic !== 0xfd2fb528) throw new Error("Invalid Zstd frame");
      const flags = header(1);
      const single = (flags & 32) !== 0;
      const contentSizeBytes = [single ? 1 : 0, 2, 4, 8][flags >>> 6];
      pos += (single ? 0 : 1) + [0, 1, 2, 4][flags & 3] + contentSizeBytes;
      let block;
      do {
        block = header(3);
        const kind = (block >>> 1) & 3;
        if (kind === 3) throw new Error("Invalid Zstd block");
        pos += kind === 1 ? 1 : block >>> 3;
        if (++blocks % 256 === 0) await yieldToTail();
      } while (!(block & 1));
      if (flags & 4) pos += 4;
    }
    yield Math.min(pos, size);
    if (pos > size) throw new Error("Truncated Zstd frame");
  } while (pos < size);
}

type PositionedRecord = ReturnType<typeof readCodexLines>[number];

class ArchivePrefixChanged extends Error {}

export async function ingestArchivedRollout(filePath: string, root: string, nowMs: number,
  signal?: AbortSignal): Promise<IngestResult> {
  try {
    return await readArchive(filePath, root, nowMs, false, signal);
  } catch (error) {
    if (!(error instanceof ArchivePrefixChanged)) throw error;
    return readArchive(filePath, root, nowMs, true, signal);
  }
}

async function readArchive(filePath: string, root: string, nowMs: number, reset: boolean,
  signal?: AbortSignal): Promise<IngestResult> {
  const { fullPath, path } = rolloutPath(filePath, root);
  const file = await open(fullPath, readFlags);
  try {
    signal?.throwIfAborted();
    const { size, mtimeMs } = checkOpened(file.fd, fullPath);
    let cursor = getCodexIngest(filePath);
    let state = checkpoint(cursor, 0);
    const sameArchive = state.archive?.size === size && state.archive.mtimeMs === mtimeMs;
    if (sameArchive && cursor?.status === "done") return unchanged(cursor);
    if (cursor?.thread_id && !getSession(sessionIdFor(cursor.thread_id), LOCAL_MACHINE_ID)) return unchanged(cursor);
    if (reset || (!sameArchive && cursor?.status === "done")) {
      // A completed archive was replaced. Decode its new contents with fresh positions.
      state = checkpoint(null, 0);
      cursor = null;
    }
    const prefixHash = state.archive?.prefixHash;
    const hash = createHash("sha256");
    const archive = { size, mtimeMs, prefixHash };
    state.archive = archive;
    // A failed stream, including a replacement that fails before its first
    // newline, must be discoverable again.
    upsertCodexIngest({ file_path: filePath, thread_id: cursor?.thread_id ?? null, byte_offset: state.byteOffset,
      last_seen_at: nowMs, status: "active", telemetry_state: JSON.stringify(state) });
    const resume = state.byteOffset;
    const retained = new Map<number, PositionedRecord>();
    let offset = 0;
    let nextLine = 1;
    let inserted = 0;

    // Cache candidate records while decoding. The persisted cursor carries
    // only their positions, so repopulate those positions during prefix replay.
    function archiveLines(bytes: Uint8Array | string | readonly Uint8Array[], source: string, start: number, line: number) {
      const entries = readCodexLines(bytes, source, start, line);
      for (const entry of entries) {
        const record = entry.record as { payload?: { item?: { type?: string } } } | null;
        if (record?.payload?.item?.type === "AgentMessage") retained.set(entry.ref.offset, entry);
      }
      return entries;
    }
    const resumeRefs = [...(state.decoder?.replyCandidates ?? []), state.decoder?.lastReply]
      .flatMap(candidate => candidate ? [candidate.ref.offset] : []);
    function consume(bytes: Buffer) {
      signal?.throwIfAborted();
      // The decompressor can choose different chunk sizes on the next run.
      const skip = Math.min(bytes.length, Math.max(0, resume - offset));
      if (skip) {
        const prefix = bytes.subarray(0, skip);
        if (resumeRefs.some(ref => ref >= offset && ref < offset + skip)) {
          for (const entry of readCodexLines(prefix, path, offset, nextLine)) {
            if (resumeRefs.includes(entry.ref.offset)) retained.set(entry.ref.offset, entry);
          }
        }
        hash.update(prefix);
        for (const byte of prefix) if (byte === 10) nextLine++;
        offset += skip;
        if (offset === resume && (bytes[skip - 1] !== 10 || nextLine !== state.nextLine ||
            prefixHash !== hash.copy().digest("hex"))) throw new ArchivePrefixChanged();
      }
      const fresh = bytes.subarray(skip);
      if (!fresh.length) return;
      hash.update(fresh);
      archive.prefixHash = hash.copy().digest("hex");
      const result = getDb().transaction(() => persistBatches(filePath, path, cursor, state, [fresh], {
        lookup: ref => retained.get(ref.offset), origin: "backfill", now: nowMs, live: false, parseLines: archiveLines,
      })).immediate();
      inserted += result.inserted;
      cursor = getCodexIngest(filePath);
      const needed = new Set((state.decoder?.replyCandidates ?? []).map(c => c.ref.offset));
      if (state.decoder?.lastReply) needed.add(state.decoder.lastReply.ref.offset);
      for (const key of retained.keys()) if (!needed.has(key)) retained.delete(key);
      offset += fresh.length;
      nextLine = state.nextLine;
    }

    const lines = new CompleteLines();
    // Node 22 can silently stop at the first concatenated frame. Give each
    // frame its own native decoder, retaining JSONL framing across them all.
    let frameStart = 0;
    for await (const end of frameEnds(file.fd, size)) {
      signal?.throwIfAborted();
      const source = file.createReadStream({ start: frameStart, end: end - 1, autoClose: false });
      await pipeline(source, createZstdDecompress(), async chunks => {
        for await (const chunk of chunks) {
          const bytes = lines.push(chunk as Buffer);
          if (bytes) consume(bytes);
        }
      }, { signal });
      frameStart = end;
    }
    signal?.throwIfAborted();
    const finalStat = checkOpened(file.fd, fullPath);
    if (finalStat.size !== size || finalStat.mtimeMs !== mtimeMs) throw new Error("Archive changed during ingest");
    const tail = lines.remainder();
    if (tail.length) consume(tail); // A sealed archive can end with a record without a newline.
    if (offset < resume) throw new ArchivePrefixChanged();
    const threadId = state.decoder?.ownerThreadId ?? cursor?.thread_id ?? null;
    upsertCodexIngest({ file_path: filePath, thread_id: threadId, byte_offset: state.byteOffset, last_seen_at: nowMs,
      status: "done", telemetry_state: JSON.stringify(state) });
    return { inserted, newByteOffset: state.byteOffset, threadId };
  } finally { await file.close(); }
}
