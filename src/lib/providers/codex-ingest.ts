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
}

export const LIVE_WINDOW_MS = 5 * 60_000;
const READ_SIZE = 64 * 1024;

interface Checkpoint {
  version: 1;
  byteOffset: number;
  nextLine: number;
  cutoff: number;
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
function* completeBatches(fd: number, start: number, end: number) {
  let pending: Buffer[] = [];
  while (start < end) {
    const buf = Buffer.allocUnsafe(Math.min(READ_SIZE, end - start));
    const n = readSync(fd, buf, 0, buf.length, start);
    if (!n) throw new Error("Codex rollout shortened during read");
    start += n;
    const bytes = buf.subarray(0, n);
    const boundary = bytes.lastIndexOf(10) + 1;
    if (!boundary) {
      pending.push(bytes);
      continue;
    }
    const complete = bytes.subarray(0, boundary);
    yield pending.length ? Buffer.concat([...pending, complete]) : complete;
    pending = boundary < n ? [bytes.subarray(boundary)] : [];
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

function ensureOwner(info: CodexSessionInfo) {
  const sessionId = sessionIdFor(info.thread_id);
  const agentId = agentIdFor(info.thread_id);
  const metadata = info.is_subagent ? JSON.stringify({ parent_thread_id: info.parent_thread_id, subagent: true }) : null;
  createSession({ id: sessionId, status: "active", project: maskSecrets(info.project), cwd: maskSecrets(info.cwd),
    entrypoint: maskSecrets(info.entrypoint), started_at: info.started_at, ended_at: null, metadata }, "openai");
  createAgent({ id: agentId, session_id: sessionId, parent_agent_id: null, type: "main",
    subagent_type: info.is_subagent ? "codex" : null, description: maskSecrets(info.description),
    status: "working", current_tool: null, started_at: info.started_at, ended_at: null, metadata });
  setAgentFields(agentId, { kind: info.kind });
  if (info.parent_thread_id) {
    setAgentLink(agentId, { link_parent_session_id: sessionIdFor(info.parent_thread_id),
      link_parent_agent_id: agentIdFor(info.parent_thread_id), launch_method: "native_subagent", link_quality: "exact" });
  }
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
  const stale = db.prepare(`SELECT s.id,
    (SELECT MAX(timestamp) FROM agent_events WHERE machine_id = s.machine_id AND session_id = s.id) AS last_ts
    FROM sessions s WHERE s.machine_id = ? AND s.provider = 'openai' AND s.status = 'active' AND s.updated_at < ?`)
    .all(LOCAL_MACHINE_ID, cutoff) as { id: string; last_ts: number | null }[];
  const session = db.prepare("UPDATE sessions SET status = 'completed', ended_at = ?, updated_at = ? WHERE machine_id = ? AND id = ?");
  const agents = db.prepare(`UPDATE agents SET status = 'completed', ended_at = ?, current_tool = NULL
    WHERE machine_id = ? AND session_id = ? AND status IN ('working', 'idle')`);
  for (const row of stale) {
    const end = row.last_ts ?? cutoff;
    session.run(end, end, LOCAL_MACHINE_ID, row.id);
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
    const context = record as { type?: string; payload?: { model?: unknown } };
    if (context.type === "turn_context" && typeof context.payload?.model === "string" && context.payload.model) {
      state.legacyModel = context.payload.model;
    }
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

interface IngestOptions { root: string; origin: RowOrigin; nowMs: number; untilByte?: number }

function ingestPlain(fd: number, path: string, filePath: string, events: AgentEvent[] | undefined, opts?: IngestOptions): IngestResult {
  const cursor = getCodexIngest(filePath);
  const watermark = cursor?.byte_offset ?? 0;
  const unchanged = { inserted: 0, newByteOffset: watermark, threadId: cursor?.thread_id || null };
  const { size, mtimeMs } = fstatSync(fd);
  const now = opts?.nowMs ?? Date.now();
  const origin = opts?.origin ?? "live";
  const end = opts?.untilByte ?? size;
  if (!Number.isSafeInteger(end) || end < 0) throw new RangeError("Invalid Codex byte boundary");
  const state = checkpoint(cursor, origin === "backfill" ? Math.max(watermark, end) : watermark);
  if (end > size || end <= state.byteOffset || size < watermark) return unchanged;
  // Purging a session deliberately retains its ingest cursor.
  const priorSession = cursor?.thread_id ? getSession(sessionIdFor(cursor.thread_id), LOCAL_MACHINE_ID) : null;
  if (cursor?.thread_id && !priorSession) return unchanged;

  if (state.decoder && !state.decoder.exactMode) state.decoder.exactMode = hasExact(state.decoder.ownerThreadId);
  let inserted = 0;
  let changedCalls = false;
  let observedTotals = false;
  let lastTs = 0;
  let tool = cursor?.thread_id ? getAgent(agentIdFor(cursor.thread_id), LOCAL_MACHINE_ID)?.current_tool ?? null : null;
  let accountKey: string | undefined;
  const account = () => accountKey ??= OpenAIClient.readCodexAuth()?.accountId ?? "default";
  const lookup = plainLookup(fd, path, end, state);
  const start = state.byteOffset;
  for (const bytes of completeBatches(fd, start, end)) {
    for (const { record, ref } of readCodexLines(bytes, path, state.byteOffset, state.nextLine)) {
      if (!state.decoder) {
        const info = readSessionInfo([record]);
        if (!info) continue;
        if (cursor?.thread_id && cursor.thread_id !== info.thread_id) throw new Error("Codex rollout owner changed");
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
      const rowOrigin = ref.offset < state.cutoff ? "backfill" : origin;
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
          events?.push(created);
          if (ev.event_type === "tool_call") tool = toolName;
          else if (ev.event_type === "tool_result") tool = null;
        }
      }
    }
    for (const byte of bytes) if (byte === 10) state.nextLine++;
    state.byteOffset += bytes.length;
  }
  if (state.byteOffset === start) return unchanged;
  // Only lines complete at cutover belong to the historical prefix.
  if (end === state.cutoff) state.cutoff = state.byteOffset;
  const threadId = state.decoder?.ownerThreadId ?? null;
  const live = now - mtimeMs < LIVE_WINDOW_MS;
  if (threadId) {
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
        writeCumulative(sessionId, { ...state.cumulative, model: state.legacyModel }, now);
      } else if (changedCalls || crossedWatermark) {
        deriveTokenUsage(sessionId, "openai");
      }
    }
    if (lastTs && (!priorSession || lastTs > priorSession.updated_at || inserted || changedCalls)) {
      updateActivity(threadId, Math.max(lastTs, priorSession?.updated_at ?? 0), live, tool);
    }
  }
  const byteOffset = Math.max(watermark, state.byteOffset);
  upsertCodexIngest({ file_path: filePath, byte_offset: byteOffset, thread_id: threadId ?? cursor?.thread_id ?? "",
    last_seen_at: now, status: live ? "active" : "done", telemetry_state: JSON.stringify(state) });
  return { inserted, newByteOffset: byteOffset, threadId };
}

export function ingestRolloutFile(filePath: string, onEvent?: (e: AgentEvent) => void, opts?: IngestOptions): IngestResult {
  let fd: number;
  let path: string;
  let fullPath: string;
  try {
    const root = realpathSync(opts?.root ?? (process.env.CODEX_HOME || join(homedir(), ".codex")));
    fullPath = realpathSync(filePath);
    path = relative(root, fullPath);
    if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) throw new Error("Rollout outside Codex root");
    fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const cursor = getCodexIngest(filePath);
    return { inserted: 0, newByteOffset: cursor?.byte_offset ?? 0, threadId: cursor?.thread_id || null };
  }

  const events: AgentEvent[] | undefined = onEvent ? [] : undefined;
  let result: IngestResult;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error("Expected a regular Codex rollout file");
    const named = statSync(fullPath);
    if (opened.dev !== named.dev || opened.ino !== named.ino || realpathSync(fullPath) !== fullPath) {
      throw new Error("Codex rollout changed while opening");
    }
    result = getDb().transaction(ingestPlain).immediate(fd, path, filePath, events, opts);
  } finally {
    closeSync(fd);
  }
  if (onEvent && events) for (const event of events) onEvent(event);
  return result;
}
