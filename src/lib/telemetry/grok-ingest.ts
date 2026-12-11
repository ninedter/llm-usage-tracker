import { createHash } from "node:crypto";
import { lstatSync, opendirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { readBoundedSnapshot } from "@/lib/providers/antigravity-analytics";
import { sessionRoot } from "@/lib/monitor/grok-live";
import { getDb, getSession } from "@/lib/db";
import type { FileIngestRow, RowOrigin, ToolStepRow } from "@/types";
import { EMPTY_EVENT_STATE, EMPTY_UPDATE_STATE, grokCallRows, grokCtx, mapGrokTurns, parseGrokEvents,
  parseGrokUpdates, readUsageTurns, type GrokApiRow, type GrokCtx, type GrokEventState, type GrokUpdateState,
  type StepPatch } from "./grok-calls";
import { ensureTelemetrySession, TELEMETRY_LIVE_WINDOW_MS } from "./session-rows";
import { deleteSyncedRows, getFileIngest, listSessionCalls, recordProjections, upsertFileIngest,
  upsertModelCall, upsertToolStep, upsertTurn } from "./store";
import { readAppended } from "./tail";

const localSteps = `SELECT ${recordProjections.tool_steps} FROM tool_steps
  WHERE machine_id = 'local' AND provider = 'xai'`;

export function mergeGrokStep(patch: StepPatch, ctx: GrokCtx, now: number, origin: RowOrigin): boolean {
  const db = getDb();
  return db.transaction(() => {
    const stored = db.prepare(localSteps + " AND step_id = ?").get(patch.step_id) as ToolStepRow | undefined;
    function latest<K extends keyof ToolStepRow>(key: K) {
      return patch[key] === undefined ? stored?.[key] ?? null : patch[key];
    }

    const terminal = stored?.outcome === "error" || stored?.outcome === "cancelled" || stored?.outcome === "ok";
    const lateStart = patch.outcome === "running" && terminal;
    const provisionalOk = patch.outcome === "ok" && (stored?.outcome === "error" || stored?.outcome === "cancelled");
    return upsertToolStep({
      provider: "xai", session_id: ctx.sessionId, agent_id: ctx.agentId, step_id: patch.step_id,
      call_id: latest("call_id"), turn_id: latest("turn_id"), skill: latest("skill"),
      child_agent_id: latest("child_agent_id"), files_affected: latest("files_affected"),
      tool_name: stored && stored.tool_name !== "other" ? stored.tool_name : patch.tool_name ?? "other",
      mcp_server: stored?.mcp_server ?? patch.mcp_server ?? null,
      started_at: stored?.started_at ?? patch.started_at ?? null,
      input_preview: stored?.input_preview ?? patch.input_preview ?? null,
      input_bytes: stored?.input_bytes ?? patch.input_bytes ?? null,
      source_ref: stored?.source_ref ?? patch.source_ref ?? null,
      // A running update carries null placeholders for the end time and result.
      ended_at: lateStart ? stored.ended_at : latest("ended_at"),
      result_preview: lateStart ? stored.result_preview : latest("result_preview"),
      outcome: lateStart || provisionalOk ? stored.outcome : patch.outcome ?? stored?.outcome ?? "unknown",
      duration_ms: latest("duration_ms"), duration_source: latest("duration_source"),
      exit_code: latest("exit_code"), result_bytes: latest("result_bytes"),
      origin, updated_at: now,
    });
  }).immediate();
}

export function linkGrokSteps(ctx: GrokCtx, map: Map<number, number>, now: number, changed?: Set<string>): number {
  if (!map.size) return 0;
  const callIds = new Set(Array.from(map.values(), n => `${ctx.sessionId}:turn:${n}`));
  const db = getDb();
  return db.transaction(() => {
    const rows = db.prepare(localSteps + " AND session_id = ? AND turn_id IS NOT NULL AND call_id IS NOT turn_id")
      .all(ctx.sessionId) as ToolStepRow[];
    let written = 0;
    for (const row of rows) {
      if (row.turn_id !== null && callIds.has(row.turn_id)
        && upsertToolStep({ ...row, call_id: row.turn_id, updated_at: now })) {
        written++;
        changed?.add(row.step_id);
      }
    }
    return written;
  }).immediate();
}

export interface GrokSessionDir { root: string; project: string; session: string }
export interface IngestCounts { calls: number; steps: number; turns: number }

type Poll = { now: number; maxBytes?: number };
type Position = { offset: number; line: number };
type Reference = Position & { end: number };
type ApiReference = Omit<GrokApiRow, "reply"> & { reply: Reference | null; digest: string | null };
type RememberedReply = NonNullable<GrokApiRow["reply"]>;
interface UpdateCursor {
  reply: (Position & { bytes: number }) | null;
  digest: string | null;
  api: ApiReference[];
}
interface LogCursor { line: number; hw: number; skipPartial: boolean; rotated?: boolean }
const emptyUpdates: UpdateCursor = { reply: null, digest: null, api: [] };
const replayLimit = 1024 * 1024;

function fileStat(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() ? stat : undefined;
}

function readObject(path: string, limit: number): Record<string, unknown> {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return {};
  const raw = readBoundedSnapshot(path, limit, "Cannot read Grok session file");
  const value: unknown = raw && JSON.parse(raw);
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function saveCursor(previous: FileIngestRow | null, path: string, offset: number, size: number,
  mtime: number, state: object, now: number) {
  const encoded = JSON.stringify(state);
  const ms = Math.trunc(mtime);
  if (previous?.byte_offset === offset && previous.file_size === size && previous.mtime_ms === ms
    && previous.state === encoded) return;
  upsertFileIngest({ provider: "xai", file_path: path, byte_offset: offset, file_size: size,
    mtime_ms: ms, state: encoded, last_seen_at: now, status: offset === size ? "done" : "active" });
}

/** Consume complete lines. Keep the first-seen boundary even while a bounded backfill is in progress. */
function tailLog<S extends object>(root: string, path: string, opts: Poll, initial: S,
  consume: (text: string, at: Position, origin: RowOrigin, state: S) => S) {
  const previous = getFileIngest("xai", path);
  const from = previous?.byte_offset ?? 0;
  const saved: S & Partial<LogCursor> = previous?.state ? JSON.parse(previous.state) : initial;
  let chunk;
  try {
    chunk = readAppended(join(root, path), from, { maxBytes: opts.maxBytes, skipPartial: saved.skipPartial });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ELOOP") throw error;
    return { state: saved, done: true, backfilling: false, mtime: null };
  }
  const hw = saved.hw ?? chunk.size;
  const rotated = chunk.reset || saved.rotated;
  const backfillEnd = rotated ? 0 : hw;
  let state: S = chunk.reset ? initial : saved;
  let line = chunk.reset ? 1 : saved.line ?? 1;
  let offset = chunk.consumed - Buffer.byteLength(chunk.text);
  const priorEnd = chunk.reset ? 0 : from;
  if (!chunk.reset && !chunk.skipped && saved.skipPartial && offset > priorEnd) line++;
  // Group by origin while preserving UTF-8 byte offsets and one-based line numbers.
  let group = "";
  let start = { offset, line };
  let origin: RowOrigin = offset < backfillEnd ? "backfill" : "live";
  for (const raw of chunk.text.match(/[^\n]*\n/g) ?? []) {
    if (origin === "backfill" && offset >= backfillEnd) {
      state = consume(group, start, origin, state);
      group = "";
      start = { offset, line };
      origin = "live";
    }
    group += raw;
    offset += Buffer.byteLength(raw);
    line++;
  }
  if (group) state = consume(group, start, origin, state);
  saveCursor(previous, path, chunk.consumed, chunk.size, chunk.mtimeMs,
    { ...state, line, hw, rotated, skipPartial: chunk.skipped }, opts.now);
  const backfilling = chunk.consumed < Math.min(backfillEnd, chunk.size) && chunk.consumed > priorEnd;
  return { state, done: chunk.consumed === chunk.size, backfilling, mtime: Math.trunc(chunk.mtimeMs) };
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

/** Offsets alone cannot distinguish an in-place rewrite of the same length. */
function readRange(path: string, ref: Reference, expected: string | null) {
  const length = ref.end - ref.offset;
  if (!expected || length <= 0 || length > replayLimit) return null;
  try {
    const part = readAppended(path, ref.offset, { maxBytes: length });
    if (!part.reset && part.consumed === ref.end && digest(part.text) === expected) return part.text;
  } catch {
    // A stale local reference must not prevent recording usage.
  }
  return null;
}

function apiForJoin(row: ApiReference, root: string, ctx: GrokCtx, opts: { path: string; now: number },
  memory: WeakMap<ApiReference, RememberedReply>): GrokApiRow {
  const { reply, digest: expected, ...counts } = row;
  // grokCallRows accesses reply only after finding a unique time-and-counter match.
  return {
    ...counts,
    get reply() {
      const remembered = memory.get(row);
      if (remembered) return remembered;
      if (!reply) return null;
      const text = readRange(join(root, opts.path), reply, expected);
      return text ? parseGrokUpdates(text, reply, EMPTY_UPDATE_STATE, ctx, opts).api[0]?.reply ?? null : null;
    },
  };
}

function consumeUpdates(text: string, at: Position, saved: UpdateCursor, root: string,
  ctx: GrokCtx, opts: { path: string; now: number }, onStep: (patch: StepPatch) => void,
  memory: WeakMap<ApiReference, RememberedReply>) {
  let state: GrokUpdateState = EMPTY_UPDATE_STATE;
  let hash = createHash("sha256");
  let valid = true;
  const api = [...saved.api];
  if (saved.reply) {
    const prefix = readRange(join(root, opts.path), { ...saved.reply, end: at.offset }, saved.digest);
    valid = prefix !== null;
    if (prefix !== null) {
      hash.update(prefix);
      state = parseGrokUpdates(prefix, saved.reply, EMPTY_UPDATE_STATE, ctx, opts).state;
    } else {
      // Carry the invalid reference to completion. A suffix alone is never a preview.
      state = { reply: { ...saved.reply, text: "" } };
    }
  }
  let { offset, line } = at;
  let added = false;
  for (const raw of text.match(/[^\n]*\n/g) ?? []) {
    const before = state.reply;
    const parsed = parseGrokUpdates(raw, { offset, line }, state, ctx, opts);
    offset += Buffer.byteLength(raw);
    line++;
    if (before || parsed.state.reply) hash.update(raw);
    for (const patch of parsed.steps) onStep(patch);
    for (const row of parsed.api) {
      const ref = before && { offset: before.offset, line: before.line, end: offset };
      const { reply: parsedReply, ...counts } = row;
      const entry: ApiReference = { ...counts, reply: ref,
        digest: ref && valid ? hash.copy().digest("hex") : null };
      // The cursor keeps the range. This tick's join can still use the masked preview.
      if (ref && valid && parsedReply) memory.set(entry, parsedReply);
      api.push(entry);
      added = true;
    }
    if (before && !parsed.state.reply) {
      hash = createHash("sha256");
      valid = true;
    }
    state = parsed.state;
  }
  const reply = state.reply && { offset: state.reply.offset, line: state.reply.line, bytes: state.reply.bytes };
  return {
    state: { reply, digest: reply && valid ? hash.digest("hex") : null, api: api.slice(-500) },
    earlier: api.slice(0, -500), added,
  };
}

function firstEventAt(text: string) {
  for (const raw of text.split("\n")) {
    try {
      const ts = JSON.parse(raw)?.ts;
      const ms = typeof ts === "string" ? Date.parse(ts) : NaN;
      if (Number.isFinite(ms)) return ms;
    } catch { /* Skip malformed lines, as the event parser does. */ }
  }
  return null;
}

function ingestUsage(dir: GrokSessionDir, ctx: GrokCtx, opts: Poll, eventState: GrokEventState,
  refs: ApiReference[], refresh: boolean, changedSteps: Set<string>,
  memory: WeakMap<ApiReference, RememberedReply>) {
  const usagePath = join(dir.project, dir.session, "usage.json");
  const usageFile = join(dir.root, usagePath);
  const stat = fileStat(usageFile);
  const previous = getFileIngest("xai", usagePath);
  const usageState: { firstSeenAt: number; hw: number; mtime: number; mapped: Record<string, number> } =
    previous?.state ? JSON.parse(previous.state) : { firstSeenAt: opts.now, hw: stat?.size ?? 0, mtime: 0, mapped: {} };
  let calls = 0;
  let model: string | undefined;
  let lastRowTime = 0;
  let firstTurn: number | undefined;
  const db = getDb();
  if (stat && (!previous || stat.size !== previous.file_size || stat.mtimeMs !== usageState.mtime || refresh)) {
    const turns = readUsageTurns(readObject(usageFile, 8 * 1024 * 1024));
    const ends = { ...eventState.ends };
    // Closed turns outlive the parser's 500-end window, including after log rotation.
    const closed = db.prepare(`SELECT turn_id, ended_at FROM turns
      WHERE machine_id = 'local' AND provider = 'xai' AND session_id = ? AND ended_at IS NOT NULL`)
      .all(ctx.sessionId) as { turn_id: string; ended_at: number }[];
    for (const row of closed) ends[row.turn_id.slice((ctx.sessionId + ":turn:").length)] = row.ended_at;
    const map = mapGrokTurns(turns, ends);
    const api = refs.map(row => apiForJoin(row, dir.root, ctx, { path: join(dir.project, dir.session, "updates.jsonl"), now: opts.now }, memory));
    const stored = new Map(listSessionCalls(ctx.sessionId).filter(row => row.provider === "xai").map(row => [row.call_id, row]));
    const previousCalls = new Map(stored);
    const obsolete = new Set<string>();
    const callId = (number: number, mapped?: number) => ctx.sessionId + ":turn:" + (mapped ?? "u" + number);
    for (const turn of turns) {
      const oldId = callId(turn.number, usageState.mapped[turn.number]);
      const nextId = callId(turn.number, map.get(turn.number));
      const old = previousCalls.get(oldId);
      if (old && oldId !== nextId) {
        obsolete.add(oldId);
        stored.set(nextId, old);
      }
    }
    const rows = grokCallRows(turns, ctx, api, map, { path: usagePath, now: opts.now,
      origin: end => end <= usageState.firstSeenAt ? "backfill" : "live" }, stored);
    for (const row of rows) {
      obsolete.delete(row.call_id);
      if (upsertModelCall(row)) calls++;
      if (row.ended_at !== null) {
        firstTurn = Math.min(firstTurn ?? row.ended_at, row.ended_at);
        if (row.ended_at >= lastRowTime) {
          model = row.model;
        }
        lastRowTime = Math.max(lastRowTime, row.ended_at);
      }
    }
    deleteSyncedRows("model_calls", [...obsolete].map(id => ["xai", id]));
    for (const id of obsolete) {
      const linked = db.prepare(localSteps + " AND session_id = ? AND call_id = ?").all(ctx.sessionId, id) as ToolStepRow[];
      for (const row of linked) {
        if (upsertToolStep({ ...row, call_id: null, updated_at: opts.now })) changedSteps.add(row.step_id);
      }
    }
    for (const turn of turns) delete usageState.mapped[turn.number];
    Object.assign(usageState.mapped, Object.fromEntries(map));
    usageState.mtime = stat.mtimeMs;
    saveCursor(previous, usagePath, stat.size, stat.size, stat.mtimeMs, usageState, opts.now);
  }
  if (changedSteps.size || refresh || calls) {
    linkGrokSteps(ctx, new Map(Object.entries(usageState.mapped).map(([n, event]) => [+n, event])), opts.now, changedSteps);
  }

  return { calls, model, firstTurn, lastRowTime, mtime: stat?.mtimeMs };
}

function ingestSession(dir: GrokSessionDir, opts: Poll) {
  const ctx = grokCtx(dir.session);
  const prefix = join(dir.project, dir.session);
  const folder = join(dir.root, prefix);
  const changedSteps = new Set<string>();
  const changedTurns = new Set<string>();
  let lastRowTime = 0;
  let mappingChanged = false;
  let newApi = false;
  const earlierApi: ApiReference[] = [];
  const memory = new WeakMap<ApiReference, RememberedReply>();
  const merge = (patch: StepPatch, origin: RowOrigin) => {
    lastRowTime = Math.max(lastRowTime, patch.ended_at ?? 0, patch.started_at ?? 0);
    if (mergeGrokStep(patch, ctx, opts.now, origin)) changedSteps.add(patch.step_id);
  };

  const eventPath = join(prefix, "events.jsonl");
  const initialEvent: GrokEventState & { firstAt: number | null } = { ...EMPTY_EVENT_STATE, firstAt: null };
  const events = tailLog(dir.root, eventPath, opts, initialEvent, (text, at, origin, saved) => {
    const parsed = parseGrokEvents(text, at, saved, ctx, { path: eventPath, now: opts.now });
    for (const patch of parsed.steps) merge(patch, origin);
    for (const turn of parsed.turns) {
      lastRowTime = Math.max(lastRowTime, turn.ended_at ?? turn.started_at ?? 0);
      if (upsertTurn({ ...turn, origin })) {
        changedTurns.add(turn.turn_id);
        if (turn.ended_at !== null) mappingChanged = true;
      }
    }
    return { ...parsed.state, firstAt: saved.firstAt ?? firstEventAt(text) };
  });
  const updatePath = join(prefix, "updates.jsonl");
  const updateOpts = { path: updatePath, now: opts.now };
  // Snapshot the update high-water mark immediately. Historical event patches get the
  // same first-writer precedence whether they fit in one poll or take several.
  const updatePoll = events.backfilling ? { ...opts, maxBytes: 0 } : opts;
  const updates = tailLog(dir.root, updatePath, updatePoll, emptyUpdates, (text, at, origin, saved) => {
    const parsed = consumeUpdates(text, at, saved, dir.root, ctx, updateOpts, patch => merge(patch, origin), memory);
    newApi ||= parsed.added;
    for (const row of parsed.earlier) earlierApi.push(row);
    return parsed.state;
  });

  const usage = ingestUsage(dir, ctx, opts, events.state, earlierApi.concat(updates.state.api), newApi || mappingChanged, changedSteps, memory);
  const summaryFile = join(folder, "summary.json");
  const skillsFile = join(folder, "announcement_state.json");
  const summary = readObject(summaryFile, 256 * 1024);
  const skills = readObject(skillsFile, 256 * 1024).announced_skill_names;
  const cwdValue = (summary.info as { cwd?: unknown } | null)?.cwd;
  const cwd = typeof cwdValue === "string" && cwdValue ? cwdValue : decodeURIComponent(dir.project);
  const createdAt = typeof summary.created_at === "string" ? Date.parse(summary.created_at) : NaN;
  const existing = getSession(ctx.sessionId, "local");
  const times = [events.mtime, updates.mtime, usage.mtime, fileStat(summaryFile)?.mtimeMs, fileStat(skillsFile)?.mtimeMs]
    .filter((n): n is number => n != null).map(Math.trunc);
  const startedAt = Number.isFinite(createdAt) ? createdAt : events.state.firstAt ?? usage.firstTurn ?? existing?.started_at ?? Math.min(...times);
  if (Number.isFinite(startedAt)) {
    const lastActivityAt = Math.max(startedAt, existing?.ended_at ?? 0, lastRowTime, usage.lastRowTime, ...times);
    const running = events.state.open || getDb().prepare(`SELECT 1 FROM tool_steps WHERE machine_id = 'local'
      AND provider = 'xai' AND session_id = ? AND outcome = 'running' LIMIT 1`).get(ctx.sessionId);
    const project = basename(cwd);
    ensureTelemetrySession({ provider: "xai", sessionId: ctx.sessionId, project, cwd,
      entrypoint: typeof summary.session_kind === "string" && summary.session_kind.trim() ? summary.session_kind : "cli",
      startedAt, lastActivityAt, description: project + " (Grok)", model: events.state.open?.model ?? usage.model,
      agentState: running ? "working" : lastActivityAt >= opts.now - TELEMETRY_LIVE_WINDOW_MS ? "idle" : "completed",
      metadata: Array.isArray(skills) ? { announced_skill_names: skills.filter(s => typeof s === "string") } : undefined });
  }
  return { calls: usage.calls, steps: changedSteps.size, turns: changedTurns.size, done: events.done && updates.done };
}

export function ingestGrokSession(dir: GrokSessionDir, opts: Poll): IngestCounts & { done: boolean } {
  // Cursors, row merges, re-keyed calls and session metadata become visible together.
  return getDb().transaction(() => ingestSession(dir, opts)).immediate();
}

const sessionLimit = 50_000;
const trackedFiles = ["events.jsonl", "updates.jsonl", "usage.json"] as const;

function logPollFailure(error: unknown) {
  // JSON parse errors can quote source text. Only report the error class or filesystem code.
  const reason = error instanceof Error ? (error as NodeJS.ErrnoException).code ?? error.name : "unknown error";
  console.warn("[grok-telemetry] Skipping unreadable source", reason);
}

function* directories(path: string): Generator<string> {
  try {
    const dir = opendirSync(path);
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (entry.isDirectory()) yield entry.name;
      }
    } finally { dir.closeSync(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") logPollFailure(error);
  }
}

export function pollGrokSessions(opts: { now: number; budgetMs?: number; maxBytes?: number }):
  { sessions: number; pending: number } & IngestCounts {
  const deadline = performance.now() + (opts.budgetMs ?? 250);
  const root = sessionRoot();
  const totals = { sessions: 0, pending: 0, calls: 0, steps: 0, turns: 0 };
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return totals;
  const cursorFor = getDb().prepare(`SELECT file_size, mtime_ms, byte_offset FROM file_ingest
    WHERE provider = 'xai' AND file_path = ?`);
  const dirty: { dir: GrokSessionDir; newest: number }[] = [];
  let visited = 0;
  for (const project of directories(root)) {
    for (const session of directories(join(root, project))) {
      try {
        let changed = false;
        let newest = -Infinity;
        for (const name of trackedFiles) {
          const path = join(project, session, name);
          const stat = fileStat(join(root, path));
          if (!stat) continue;
          newest = Math.max(newest, stat.mtimeMs);
          const cursor = cursorFor.get(path) as Pick<FileIngestRow, "file_size" | "mtime_ms" | "byte_offset"> | undefined;
          if (!cursor || cursor.file_size !== stat.size || cursor.mtime_ms !== Math.trunc(stat.mtimeMs)
            || cursor.byte_offset < stat.size) changed = true;
        }
        if (changed) dirty.push({ dir: { root, project, session }, newest });
      } catch (error) { logPollFailure(error); }
      if (++visited >= sessionLimit) break;
    }
    if (visited >= sessionLimit) break;
  }

  dirty.sort((a, b) => b.newest - a.newest);
  totals.pending = dirty.length;
  for (const { dir } of dirty) {
    // Discovery can consume the budget on its own. Always allow one ingest to make progress.
    try {
      const result = ingestGrokSession(dir, opts);
      totals.sessions++;
      totals.calls += result.calls;
      totals.steps += result.steps;
      totals.turns += result.turns;
      if (result.done) totals.pending--;
    } catch (error) {
      logPollFailure(error);
      totals.pending--;
    }
    if (performance.now() >= deadline) break;
  }
  return totals;
}
