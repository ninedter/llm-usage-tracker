import { createHash } from "node:crypto";
import { closeSync, constants, type Dirent, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { getAgent, getDb, getSession } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { antigravityUsageDirectory } from "@/lib/providers/antigravity-analytics";
import { broadcastEvent } from "@/lib/ws";
import type { ModelCallRow, RowOrigin, ToolStepRow, TurnRow } from "@/types";
import { toPreview } from "./redact";
import { closeIdleTelemetrySessions, ensureTelemetrySession } from "./session-rows";
import { deleteSyncedRows, getFileIngest, PREVIEW_MAX_AGE_MS, recordProjections, setAgentLink, upsertFileIngest,
  upsertModelCall, upsertToolStep, upsertTurn } from "./store";
import { readAppended } from "./tail";

/** Session directories visited per tick by the recovery walk. */
export const ANTIGRAVITY_DIRECTORY_PAGE = 8;

const DEFAULT_MAX_BYTES = 1_048_576;
const DEFAULT_MAX_ENTRIES = 64;
const NOTICE_BYTES = 4096;
const RECORD_MAX_BYTES = 4 * 1024 * 1024;
const KEY_CHUNK = 64;
const HEX16 = /^[0-9a-f]{16}$/;
const STATUS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RECORD_NAME = "calls/(?:planner/[0-9a-f]{16}/[0-9]+|hook/[0-9a-f]{16}/[0-9a-f]{16}|context/[0-9a-f]{16}/[0-9]+)\\.jsonl";
const RECORD_PATH = new RegExp(`^${RECORD_NAME}$`);
const NOTICE = new RegExp(`^(${RECORD_NAME}) ([0-9a-f]{64})$`);
const OPEN_READ = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

const JOURNALS = [
  { path: "calls/planner-live.index", live: true },
  { path: "calls/hook.index", live: true },
  { path: "calls/planner-backfill.index", live: false },
  { path: "calls/context.index", live: true },
] as const;

export interface ChildAllowRule {
  tool: string;
  field: string;
}

export interface IngestCounts {
  calls: number;
  steps: number;
  turns: number;
  skipped: number;
  bytes: number;
}

interface JournalState {
  generation: string;
  highWater: number;
  liveOffset: number;
  liveLine: number;
  histOffset: number;
  histLine: number;
  liveSkip: boolean;
  histSkip: boolean;
  discardAt: number | null;
  lastFingerprint: string | null;
}

interface RecordState {
  fingerprint: string;
  skipped?: boolean;
}

type Disposition = "pending" | "unmatched" | "ambiguous" | "matched";

/** Cursor of one hook file: its observation (no text) and the reconciliation outcome. */
interface HookState extends RecordState {
  id: string;
  s: string;
  model: string | null;
  b: number;
  c: number | null;
  d: number | null;
  disposition: Disposition;
  step: number | null;
}

/** Cursor of one statusline context file: the observed tuple and its attribution. */
interface ContextState extends RecordState {
  s: string;
  at: number;
  prev: number | null;
  input: number;
  output: number;
  cache: number;
  window: number;
  disposition: Disposition;
  step: number | null;
}

/** What one tick changed in one session, so reconciliation re-evaluates only affected overlaps. */
interface SessionWork {
  hooks: Set<string>;
  spans: [number, number][];
  times: number[];
  contexts: Set<string>;
}

type RecordExtra = Partial<HookState> | Partial<ContextState> | Record<string, never>;

interface WalkState {
  after: string | null;
  done: boolean;
}

interface Tick {
  root: string;
  now: number;
  allow: readonly ChildAllowRule[];
  bytesLeft: number;
  entriesLeft: number;
  calls: number;
  steps: number;
  turns: number;
  skipped: number;
  bytesRead: number;
  sessions: Set<string>;
  work: Map<string, SessionWork>;
}

interface Header {
  generation: string;
  size: number;
  mtimeMs: number;
}

type Region = "live" | "hist";
type Take = "advance" | "stall";

/**
 * The production allowlist is empty, so this returns null and no child edge is written.
 * A test injects the mapping. The allowed field is either a 16-hex property or
 * `child: {field, id}` naming that exact path. The id must be a different 16-hex
 * agent, and no other property may carry a different 16-hex id.
 */
export function verifiedAntigravityChild(
  parent16: string, toolName: string, evidence: unknown, allowlist: readonly ChildAllowRule[] = [],
): string | null {
  const record = plain(evidence);
  if (!record || !HEX16.test(parent16)) return null;
  const rules = allowlist.filter(item => item.tool === toolName);
  if (rules.length === 0) return null;
  let id: string | null = null;
  const matched = new Set<string>();
  for (const rule of rules) {
    const candidate = childIdFor(record, rule.field);
    if (candidate === "conflict") return null;
    if (!candidate) continue;
    if (id && id !== candidate) return null;
    id = candidate;
    matched.add(rule.field);
  }
  if (!id || id === parent16) return null;
  if (conflictingChildHex(record, id, matched)) return null;
  return `agy:${id}`;
}

function childIdFor(record: Record<string, unknown>, field: string): string | null | "conflict" {
  const direct = hex16(record[field]);
  const envelope = plain(record.child);
  const wrapped = envelope && envelope.field === field ? hex16(envelope.id) : null;
  if (direct && wrapped && direct !== wrapped) return "conflict";
  return direct ?? wrapped;
}

function conflictingChildHex(record: Record<string, unknown>, id: string, matched: ReadonlySet<string>): boolean {
  for (const [key, value] of Object.entries(record)) {
    if (matched.has(key)) continue;
    const envelope = key === "child" ? plain(value) : null;
    if (envelope) {
      const carrier = matched.has(String(envelope.field)) && hex16(envelope.id) === id;
      for (const [inner, innerValue] of Object.entries(envelope)) {
        if (inner === "field" || (carrier && inner === "id")) continue;
        const other = hex16(innerValue);
        if (other && other !== id) return true;
      }
      continue;
    }
    const other = hex16(value);
    if (other && other !== id) return true;
  }
  return false;
}

function hex16(value: unknown): string | null {
  return typeof value === "string" && HEX16.test(value) ? value : null;
}

/** Inclusive window from the hook: an unmatched pre stays in flight through started + 15 min. */
const HOOK_TTL_MS = 15 * 60_000;
/** Fresh checks bump activity at most once a minute, so the five-minute sweep leaves a live pre working. */
const HEARTBEAT_MS = 60_000;
/**
 * Earliest future heartbeat or expiry among open pres. `0` forces the next scan.
 * `Infinity` means every open pre is already completed, so later ticks skip the history scan.
 */
let nextDueAt = 0;

/** Counts due-scan queries. An idle tick after the last pre expires does not increment it. */
export const antigravityDueScan = { queries: 0 };

export function resetAntigravityDueForTests(): void {
  nextDueAt = 0;
  antigravityDueScan.queries = 0;
}

function noteHookState(rel: string): void {
  if (/^calls\/hook\/[0-9a-f]{16}\/[0-9a-f]{16}\.jsonl$/.test(rel)) nextDueAt = 0;
}

/** Next time a live pre needs a heartbeat. A due or never-beaten pre is stamped at `now` by the refresh that follows. */
function heartbeatDeadline(endedAt: number | null, now: number): number {
  if (endedAt != null && now < endedAt + HEARTBEAT_MS) return endedAt + HEARTBEAT_MS;
  return now + HEARTBEAT_MS;
}

type LifecycleNote = {
  type: "session_created" | "session_updated" | "agent_created" | "agent_updated";
  data: unknown;
};

let lifecycleNotes: LifecycleNote[] | null = null;

function noteLifecycle(note: LifecycleNote): void {
  if (lifecycleNotes) lifecycleNotes.push(note);
  else broadcastEvent(note);
}

function sessionHex(sessionId: string): string | null {
  const s16 = sessionId.startsWith("agy:") ? sessionId.slice(4) : "";
  return HEX16.test(s16) ? s16 : null;
}

interface HookObservation {
  b: number;
  c: number | null;
  model: string | null;
}

function hookObservations(sessionId: string): HookObservation[] {
  const s16 = sessionHex(sessionId);
  if (!s16) return [];
  const prefix = `calls/hook/${s16}/`;
  const rows = getDb().prepare(
    `SELECT state FROM file_ingest
     WHERE provider = 'google' AND file_path >= ? AND file_path < ? AND json_valid(state)`,
  ).all(prefix, `${prefix}~`) as { state: string }[];
  const hooks: HookObservation[] = [];
  for (const row of rows) {
    const state = parseState<Partial<HookState> & { skipped?: boolean }>(row.state);
    if (!state || state.skipped || typeof state.b !== "number" || !Number.isSafeInteger(state.b)) continue;
    if (state.c != null && (typeof state.c !== "number" || !Number.isSafeInteger(state.c))) continue;
    hooks.push({
      b: state.b,
      c: typeof state.c === "number" ? state.c : null,
      model: typeof state.model === "string" && state.model.length > 0 ? state.model : null,
    });
  }
  return hooks;
}

function callObservations(sessionId: string): { started_at: number | null; ended_at: number; model: string }[] {
  return getDb().prepare(
    `SELECT started_at, ended_at, model FROM model_calls
     WHERE machine_id = ? AND provider = 'google' AND session_id = ? AND ended_at IS NOT NULL`,
  ).all(LOCAL_MACHINE_ID, sessionId) as { started_at: number | null; ended_at: number; model: string }[];
}

function livePre(started: number, now: number): boolean {
  return started <= now && now <= started + HOOK_TTL_MS;
}

function pendingPre(hook: HookObservation, now: number): boolean {
  return hook.c == null && livePre(hook.b, now);
}

/**
 * Open pres that need a heartbeat, and expired pres whose display row is still live.
 * Sessions the tick already refreshed are skipped by the caller.
 */
function dueAntigravitySessions(now: number): string[] {
  antigravityDueScan.queries++;
  const rows = getDb().prepare(
    `SELECT json_extract(state, '$.s') AS s, json_extract(state, '$.b') AS b
     FROM file_ingest
     WHERE provider = 'google' AND file_path >= ? AND file_path < ?
       AND json_valid(state) AND json_extract(state, '$.skipped') IS NOT 1
       AND json_extract(state, '$.c') IS NULL
       AND json_type(state, '$.b') IN ('integer', 'real')`,
  ).all("calls/hook/", "calls/hook/~") as { s: unknown; b: unknown }[];
  const starts = new Map<string, number[]>();
  for (const row of rows) {
    if (typeof row.s !== "string" || !HEX16.test(row.s)) continue;
    if (typeof row.b !== "number" || !Number.isSafeInteger(row.b)) continue;
    const sessionId = `agy:${row.s}`;
    const list = starts.get(sessionId);
    if (list) list.push(row.b);
    else starts.set(sessionId, [row.b]);
  }
  let earliest = Number.POSITIVE_INFINITY;
  const due: string[] = [];
  for (const [sessionId, times] of starts) {
    const liveTimes = times.filter(b => livePre(b, now));
    const expired = times.some(b => now > b + HOOK_TTL_MS);
    const session = getSession(sessionId, LOCAL_MACHINE_ID);
    const agent = getAgent(sessionId, LOCAL_MACHINE_ID);
    if (liveTimes.length > 0) {
      const heartbeated = session?.status === "active" && agent?.status === "working"
        && session.ended_at != null && now - session.ended_at < HEARTBEAT_MS;
      if (!heartbeated) due.push(sessionId);
      const nextBeat = heartbeatDeadline(session?.ended_at ?? null, now);
      for (const b of liveTimes) {
        const expiryAt = b + HOOK_TTL_MS + 1;
        if (nextBeat < earliest) earliest = nextBeat;
        if (expiryAt < earliest) earliest = expiryAt;
      }
    } else if (expired && (session?.status !== "completed" || agent?.status === "working" || agent?.status === "idle")) {
      due.push(sessionId);
    }
    for (const b of times) if (b > now && b < earliest) earliest = b;
  }
  nextDueAt = earliest;
  return due;
}

/** Project durable pre/post and planner evidence onto the local Google session row. Does not write turns. */
export function refreshAntigravitySession(sessionId: string, now: number): void {
  if (!sessionHex(sessionId)) return;
  const hooks = hookObservations(sessionId);
  const calls = callObservations(sessionId);
  if (hooks.length === 0 && calls.length === 0) return;

  const starts: number[] = [];
  for (const hook of hooks) starts.push(hook.b);
  for (const call of calls) if (call.started_at != null) starts.push(call.started_at);
  if (starts.length === 0) for (const call of calls) starts.push(call.ended_at);
  const startedAt = Math.min(...starts);

  const activities: number[] = [];
  for (const hook of hooks) {
    activities.push(hook.b);
    if (hook.c != null) activities.push(hook.c);
  }
  for (const call of calls) activities.push(call.ended_at);
  const lastObserved = activities.length === 0 ? startedAt : Math.max(...activities);
  const pending = hooks.some(hook => pendingPre(hook, now));
  const existing = getSession(sessionId, LOCAL_MACHINE_ID);
  const beforeAgent = getAgent(sessionId, LOCAL_MACHINE_ID);

  let agentState: "working" | "completed";
  let lastActivityAt: number;
  if (pending) {
    const previous = existing?.ended_at ?? null;
    lastActivityAt = previous != null && now - previous < HEARTBEAT_MS ? previous : now;
    if (lastObserved > lastActivityAt) lastActivityAt = lastObserved;
    agentState = "working";
  } else {
    agentState = "completed";
    lastActivityAt = Math.max(existing?.ended_at ?? lastObserved, lastObserved);
  }

  const models: { at: number; model: string }[] = [];
  for (const hook of hooks) if (hook.model) models.push({ at: hook.c ?? hook.b, model: hook.model });
  for (const call of calls) if (call.model) models.push({ at: call.ended_at, model: call.model });
  models.sort((a, b) => a.at - b.at || a.model.localeCompare(b.model));
  const model = models.at(-1)?.model;

  ensureTelemetrySession({
    provider: "google", sessionId, project: "antigravity-cli", cwd: "", entrypoint: "agy-cli",
    startedAt, lastActivityAt, description: "Antigravity CLI", agentState, model,
  });

  const session = getSession(sessionId, LOCAL_MACHINE_ID);
  const agent = getAgent(sessionId, LOCAL_MACHINE_ID);
  if (session && !existing) noteLifecycle({ type: "session_created", data: session });
  else if (session && existing && existing.status !== session.status) noteLifecycle({ type: "session_updated", data: session });
  if (agent && !beforeAgent) noteLifecycle({ type: "agent_created", data: agent });
  else if (agent && beforeAgent && beforeAgent.status !== agent.status) noteLifecycle({ type: "agent_updated", data: agent });
}

/** Test seam. Production calls `refreshAntigravitySession` through this object. */
export const antigravitySessionRefresh = {
  run(sessionId: string, now: number): void {
    refreshAntigravitySession(sessionId, now);
  },
};

/** Test seam. Counts retry lookups and link writes. An idle tick does neither. */
export const antigravityNativeRetry = {
  queries: 0,
  links: 0,
};

export function ingestAntigravityCalls(
  opts: { now: number; maxBytes?: number; maxEntries?: number },
  allowlist: readonly ChildAllowRule[] = [],
): IngestCounts {
  const maxBytes = normalizeBudget(opts.maxBytes, DEFAULT_MAX_BYTES);
  const maxEntries = normalizeBudget(opts.maxEntries, DEFAULT_MAX_ENTRIES);
  const notes: LifecycleNote[] = [];
  const counts = getDb().transaction(() => {
    lifecycleNotes = notes;
    try {
      const root = antigravityUsageDirectory();
      if (!directoryExists(root)) {
        finish(opts.now);
        return { calls: 0, steps: 0, turns: 0, skipped: 0, bytes: 0 };
      }
      const tick: Tick = {
        root, now: opts.now, allow: allowlist, bytesLeft: maxBytes, entriesLeft: maxEntries,
        calls: 0, steps: 0, turns: 0, skipped: 0, bytesRead: 0, sessions: new Set(), work: new Map(),
      };
      const work = JOURNALS.map(journal => ({ journal, ...journalWork(root, journal.path) }));
      const hasLive = work.some(item => item.journal.live && item.live);
      const hasHist = work.some(item => item.hist);
      let liveBytes = hasLive ? maxBytes : 0;
      let histBytes = hasHist ? maxBytes : 0;
      let liveEntries = hasLive ? maxEntries : 0;
      let histEntries = hasHist ? maxEntries : 0;
      if (hasLive && hasHist) {
        histBytes = Math.min(Math.max(1, Math.floor(maxBytes / 4)), Math.max(0, maxBytes - 1));
        liveBytes = maxBytes - histBytes;
        histEntries = Math.min(Math.max(1, Math.floor(maxEntries / 4)), Math.max(0, maxEntries - 1));
        liveEntries = maxEntries - histEntries;
      }
      const liveUsed = drainPhase(tick, "live", liveBytes, liveEntries);
      drainPhase(tick, "hist", Math.min(tick.bytesLeft, histBytes + Math.max(0, liveBytes - liveUsed.bytes)),
        Math.min(tick.entriesLeft, histEntries + Math.max(0, liveEntries - liveUsed.entries)));
      walkRecords(tick);
      reconcileTick(tick);
      retryNativeEdges(tick.sessions);
      finish(opts.now, tick.sessions);
      return {
        calls: tick.calls, steps: tick.steps, turns: tick.turns, skipped: tick.skipped, bytes: tick.bytesRead,
      };
    } finally {
      lifecycleNotes = null;
    }
  }).immediate();
  for (const note of notes) broadcastEvent(note);
  return counts;
}

function normalizeBudget(value: number | undefined, fallback: number): number {
  if (value == null) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) return 0;
  return value;
}

function directoryExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function finish(now: number, sessions?: ReadonlySet<string>): void {
  const seen = new Set<string>();
  if (sessions) {
    for (const sessionId of sessions) {
      seen.add(sessionId);
      antigravitySessionRefresh.run(sessionId, now);
    }
  }
  // A hook write sets nextDueAt back to 0, so this tick still scans. Otherwise wait for the deadline.
  if (!(now < nextDueAt)) {
    for (const sessionId of dueAntigravitySessions(now)) {
      if (seen.has(sessionId)) continue;
      antigravitySessionRefresh.run(sessionId, now);
    }
  }
  closeIdleTelemetrySessions(now);
}

function touchSession(tick: Tick, sessionId: string): void {
  tick.sessions.add(sessionId);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function plain(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

function whole(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function counter(value: unknown): number | null | "bad" {
  if (value == null) return null;
  return whole(value) ?? "bad";
}

function contained(root: string, rel: string): string | null {
  if (!RECORD_PATH.test(rel) || rel.split("/").includes("..")) return null;
  const base = resolve(root);
  const abs = resolve(base, rel);
  if (abs !== base && !abs.startsWith(base + sep)) return null;
  return abs;
}

function loadJson<T>(path: string): T | null {
  const row = getFileIngest("google", path);
  if (!row?.state) return null;
  try {
    return JSON.parse(row.state) as T;
  } catch {
    return null;
  }
}

function emptyJournal(generation: string, size: number, highWater: number): JournalState {
  return {
    generation, highWater, liveOffset: highWater, liveLine: 1, histOffset: 0, histLine: 1,
    liveSkip: false, histSkip: false, discardAt: null, lastFingerprint: null,
  };
}

function restartJournal(state: JournalState, generation: string, size: number): JournalState {
  return {
    ...state, generation, histOffset: 0, histLine: 1, liveOffset: Math.min(state.highWater, size), liveLine: 1,
    liveSkip: false, histSkip: false, discardAt: null,
  };
}

function readHeader(path: string): Header | "missing" | "invalid" {
  try {
    const chunk = readAppended(path, 0, { maxBytes: 80 });
    const match = /^gen ([0-9a-f]{64})\n/.exec(chunk.text);
    if (!match) return "invalid";
    return { generation: match[1], size: chunk.size, mtimeMs: chunk.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "invalid";
  }
}

function highWaterOf(path: string, size: number): number {
  if (size <= 0) return 0;
  try {
    const tail = readAppended(path, size - 1, { maxBytes: 8 });
    if (tail.text.endsWith("\n")) return size;
    const from = Math.max(0, size - NOTICE_BYTES);
    const chunk = readAppended(path, from, { maxBytes: NOTICE_BYTES });
    return from + Buffer.byteLength(chunk.text);
  } catch {
    return size;
  }
}

function journalWork(root: string, rel: string): { live: boolean; hist: boolean } {
  const header = readHeader(join(root, rel));
  if (header === "missing" || header === "invalid") return { live: false, hist: false };
  const stored = loadJson<JournalState>(rel);
  if (!stored || typeof stored.highWater !== "number") return { live: false, hist: header.size > 0 };
  const reset = stored.generation !== header.generation || header.size < stored.histOffset || header.size < stored.liveOffset;
  if (reset) {
    return { live: header.size > stored.highWater, hist: Math.min(header.size, stored.highWater) > 0 };
  }
  return {
    hist: stored.histOffset < Math.min(header.size, stored.highWater),
    live: header.size > stored.highWater && Math.max(stored.liveOffset, stored.highWater) < header.size,
  };
}

function saveJournal(rel: string, state: JournalState, size: number, mtimeMs: number, now: number): void {
  const caughtUp = state.histOffset >= Math.min(size, state.highWater)
    && state.liveOffset >= size && !state.liveSkip && !state.histSkip;
  upsertFileIngest({
    provider: "google", file_path: rel, byte_offset: Math.max(state.histOffset, state.liveOffset),
    file_size: size, mtime_ms: Math.trunc(mtimeMs), state: JSON.stringify(state), last_seen_at: now,
    status: caughtUp ? "done" : "active",
  });
}

function drainPhase(tick: Tick, region: Region, capBytes: number, capEntries: number): { bytes: number; entries: number } {
  if (capBytes <= 0 || capEntries <= 0) return { bytes: 0, entries: 0 };
  const budgetBytes = tick.bytesLeft;
  const budgetEntries = tick.entriesLeft;
  tick.bytesLeft = Math.min(budgetBytes, capBytes);
  tick.entriesLeft = Math.min(budgetEntries, capEntries);
  for (const journal of JOURNALS) {
    if (tick.bytesLeft <= 0 || tick.entriesLeft <= 0) break;
    drainJournal(tick, journal.path, journal.live, region);
  }
  const usedBytes = Math.min(budgetBytes, capBytes) - tick.bytesLeft;
  const usedEntries = Math.min(budgetEntries, capEntries) - tick.entriesLeft;
  tick.bytesLeft = budgetBytes - usedBytes;
  tick.entriesLeft = budgetEntries - usedEntries;
  return { bytes: usedBytes, entries: usedEntries };
}

function drainJournal(tick: Tick, rel: string, liveJournal: boolean, region: Region): void {
  const abs = join(tick.root, rel);
  for (let guard = 0; guard < 10_000; guard++) {
    if (tick.bytesLeft <= 0 || tick.entriesLeft <= 0) return;
    const header = readHeader(abs);
    if (header === "missing" || header === "invalid") return;
    let state = loadJson<JournalState>(rel);
    if (!state || typeof state.highWater !== "number" || typeof state.generation !== "string") {
      state = emptyJournal(header.generation, header.size, highWaterOf(abs, header.size));
    } else if (state.generation !== header.generation || header.size < state.histOffset || header.size < state.liveOffset) {
      state = restartJournal(state, header.generation, header.size);
    }
    const from = region === "hist" ? state.histOffset : Math.max(state.liveOffset, state.highWater);
    const endCap = region === "hist" ? Math.min(header.size, state.highWater) : header.size;
    if (from >= endCap) return;
    const remaining = endCap - from;
    const skip = region === "hist" ? state.histSkip : state.liveSkip;
    const bounded = endCap < header.size;
    const need = remaining >= NOTICE_BYTES ? NOTICE_BYTES : remaining;
    if (!skip && tick.bytesLeft < need) return;
    const maxBytes = bounded ? Math.min(NOTICE_BYTES, remaining) : NOTICE_BYTES;
    const readBytes = skip ? Math.min(maxBytes, tick.bytesLeft) : maxBytes;
    let chunk;
    try {
      chunk = readAppended(abs, from, { maxBytes: readBytes, skipPartial: skip });
    } catch {
      return;
    }
    const again = readHeader(abs);
    if (again === "missing" || again === "invalid" || again.generation !== header.generation || again.size < chunk.consumed) {
      return;
    }
    if (chunk.reset) {
      state = restartJournal(state, header.generation, chunk.size);
      saveJournal(rel, state, chunk.size, chunk.mtimeMs, tick.now);
      continue;
    }
    const advanced = chunk.consumed - from;
    if (advanced > 0) {
      tick.bytesRead += advanced;
      tick.bytesLeft -= advanced;
    }
    if (chunk.skipped || !chunk.text) {
      if (chunk.consumed === from) return;
      const clip = region === "hist" && chunk.consumed >= state.highWater && chunk.size > state.highWater;
      if (region === "hist") {
        state.histOffset = chunk.consumed;
        state.histSkip = clip ? false : chunk.skipped;
        state.histLine += chunk.skipped ? 0 : 1;
      } else {
        state.liveOffset = chunk.consumed;
        state.liveSkip = chunk.skipped;
      }
      state.discardAt = chunk.skipped && !clip ? (state.discardAt ?? from) : null;
      saveJournal(rel, state, chunk.size, chunk.mtimeMs, tick.now);
      if (!chunk.skipped) return;
      continue;
    }
    const textStart = chunk.consumed - Buffer.byteLength(chunk.text);
    let cursor = textStart;
    let committed = textStart;
    let stalled = false;
    let line = region === "hist" ? state.histLine : state.liveLine;
    for (const part of chunk.text.split("\n")) {
      if (cursor >= chunk.consumed) break;
      const raw = part + "\n";
      const bytes = Buffer.byteLength(raw);
      const start = cursor;
      cursor += bytes;
      if (cursor > chunk.consumed) break;
      const notice = NOTICE.exec(part);
      if (!part || part.startsWith("gen ") || !notice) {
        committed = cursor;
        line++;
        continue;
      }
      if (tick.entriesLeft <= 0 || tick.bytesLeft <= 0) {
        stalled = true;
        break;
      }
      const outcome = takeNotice(tick, notice[1], notice[2], start, state.highWater, liveJournal);
      if (outcome === "stall") {
        stalled = true;
        break;
      }
      committed = cursor;
      line++;
      state.lastFingerprint = notice[2];
    }
    if (region === "hist") {
      state.histOffset = committed;
      state.histLine = line;
      state.histSkip = false;
    } else {
      state.liveOffset = committed;
      state.liveLine = line;
      state.liveSkip = false;
    }
    if (!stalled && committed === chunk.consumed) state.discardAt = null;
    saveJournal(rel, state, chunk.size, chunk.mtimeMs, tick.now);
    if (stalled || committed === textStart) return;
  }
}

function takeNotice(
  tick: Tick, rel: string, fingerprint: string, noticeStart: number, highWater: number, liveJournal: boolean,
): Take {
  const outcome = readRecord(tick, rel);
  if (outcome === "stall") return "stall";
  if (outcome === "bad") {
    rememberSkip(tick, rel, fingerprint);
    return "advance";
  }
  if (sha256(outcome.bytes) !== fingerprint) return "advance";
  const stored = loadJson<RecordState>(rel);
  if (stored?.fingerprint === fingerprint) return "advance";
  const origin = classify(outcome.bytes, noticeStart, highWater, liveJournal, rel);
  const extra = applyRecord(tick, rel, outcome.bytes, origin);
  if (!extra) {
    rememberSkip(tick, rel, fingerprint);
    return "advance";
  }
  rememberApplied(rel, fingerprint, tick.now, outcome.bytes.length, extra);
  tick.entriesLeft--;
  return "advance";
}

function classify(bytes: Buffer, noticeStart: number, highWater: number, liveJournal: boolean, rel: string): RowOrigin {
  const value = parseRecord(bytes);
  const envelope = plain(value)?.origin === "live" ? "live" : "backfill";
  const computed: RowOrigin = envelope === "live" && liveJournal && noticeStart >= highWater ? "live" : "backfill";
  return storedOrigin(rel, value) === "live" ? "live" : computed;
}

function storedOrigin(rel: string, value: unknown): RowOrigin | null {
  const body = plain(value);
  if (!body) return null;
  if (body.t === "planner" && typeof body.s === "string" && typeof body.step === "number") {
    return columnOrigin("model_calls", "call_id", `agy:${body.s}:step:${body.step}`);
  }
  if (body.t === "hook" && typeof body.s === "string" && typeof body.id === "string") {
    return columnOrigin("turns", "turn_id", `agy:${body.s}:inv:${body.id}`);
  }
  return rel ? null : null;
}

function columnOrigin(table: "model_calls" | "turns" | "tool_steps", column: string, id: string): RowOrigin | null {
  const row = getDb().prepare(
    `SELECT origin FROM ${table} WHERE machine_id = ? AND provider = 'google' AND ${column} = ?`,
  ).get(LOCAL_MACHINE_ID, id) as { origin: RowOrigin } | undefined;
  return row?.origin ?? null;
}

function readRecord(tick: Tick, rel: string): { bytes: Buffer } | "stall" | "bad" {
  if (tick.entriesLeft <= 0 || tick.bytesLeft <= 0) return "stall";
  const abs = contained(tick.root, rel);
  if (!abs) return "bad";
  const keyed = readKeyed(abs, tick.bytesLeft);
  tick.bytesRead += keyed.read;
  tick.bytesLeft -= keyed.read;
  if (keyed.status === "missing" || keyed.status === "partial") return "stall";
  if (keyed.status !== "ok" || !keyed.bytes) return "bad";
  return { bytes: keyed.bytes };
}

function readKeyed(abs: string, budget: number): { status: "ok" | "partial" | "missing" | "bad" | "oversize"; bytes: Buffer | null; read: number } {
  let fd: number;
  try {
    fd = openSync(abs, OPEN_READ);
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "bad", bytes: null, read: 0 };
  }
  try {
    const first = fstatSync(fd);
    if (!first.isFile()) return { status: "bad", bytes: null, read: 0 };
    if (first.size > RECORD_MAX_BYTES) return { status: "oversize", bytes: null, read: 0 };
    const want = Math.min(first.size, budget);
    const buffer = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const count = readSync(fd, buffer, got, Math.min(KEY_CHUNK, want - got), got);
      if (count === 0) break;
      got += count;
    }
    if (want < first.size) return { status: "partial", bytes: null, read: got };
    const again = fstatSync(fd);
    if (again.ino !== first.ino || again.size !== first.size || got !== first.size) {
      return { status: "partial", bytes: null, read: got };
    }
    if (got === 0 || buffer[got - 1] !== 0x0a) return { status: "partial", bytes: null, read: got };
    return { status: "ok", bytes: buffer.subarray(0, got), read: got };
  } catch {
    return { status: "bad", bytes: null, read: 0 };
  } finally {
    closeSync(fd);
  }
}

function parseRecord(bytes: Buffer): unknown {
  if (bytes.length < 2 || bytes[bytes.length - 1] !== 0x0a) return null;
  const body = bytes.subarray(0, bytes.length - 1);
  if (body.includes(0x0a)) return null;
  try {
    return JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

function rememberSkip(tick: Tick, rel: string, fingerprint: string): void {
  const stored = loadJson<RecordState>(rel);
  if (stored?.fingerprint === fingerprint && stored.skipped) return;
  upsertFileIngest({
    provider: "google", file_path: rel, byte_offset: 0, file_size: 0, mtime_ms: 0,
    state: JSON.stringify({ fingerprint, skipped: true } satisfies RecordState),
    last_seen_at: tick.now, status: "active",
  });
  noteHookState(rel);
  tick.skipped++;
  tick.entriesLeft--;
}

function rememberApplied(rel: string, fingerprint: string, now: number, size: number, extra: RecordExtra = {}): void {
  upsertFileIngest({
    provider: "google", file_path: rel, byte_offset: size, file_size: size, mtime_ms: 0,
    state: JSON.stringify({ fingerprint, ...extra }), last_seen_at: now, status: "done",
  });
  noteHookState(rel);
}

/** Returns the cursor fields to persist with the fingerprint, or false for a record to skip. */
function applyRecord(tick: Tick, rel: string, bytes: Buffer, origin: RowOrigin): RecordExtra | false {
  const value = parseRecord(bytes);
  const body = plain(value);
  if (!body || body.v !== 1) return false;
  if (body.t === "planner") return applyPlanner(tick, rel, body, origin) ? {} : false;
  if (body.t === "hook") return applyHook(tick, rel, body, origin);
  if (body.t === "context") return applyContext(tick, rel, body);
  return false;
}

function applyPlanner(tick: Tick, rel: string, body: Record<string, unknown>, origin: RowOrigin): boolean {
  const match = /^calls\/planner\/([0-9a-f]{16})\/([0-9]+)\.jsonl$/.exec(rel);
  const step = whole(body.step);
  const at = whole(body.at);
  if (!match || typeof body.s !== "string" || body.s !== match[1] || step === null || String(step) !== match[2] || at === null) {
    return false;
  }
  const tokens = tokenFields(body);
  if (!tokens) return false;
  const tools = toolsOf(body.tools);
  if (!tools) return false;
  if (nullTextReplay(body, tools, tokens, at, match[1], step)) return true;
  const sessionId = `agy:${body.s}`;
  const callId = `${sessionId}:step:${step}`;
  const kept = new Set(tools.map(tool => `${callId}:tool:${tool.i}`));
  const existing = getDb().prepare(
    "SELECT step_id FROM tool_steps WHERE machine_id = ? AND provider = 'google' AND call_id = ?",
  ).all(LOCAL_MACHINE_ID, callId) as { step_id: string }[];
  const surplus = existing.filter(row => !kept.has(row.step_id)).map(row => ["google", row.step_id]);
  if (surplus.length) {
    deleteSyncedRows("tool_steps", surplus);
    touchSession(tick, sessionId);
  }
  const preview = aged(tick.now, at) ? null : textPreview(body.reply);
  // Keep the reconciled timing and context on the rebuilt row, so an identical record changes nothing.
  // Reconciliation at the end of the tick corrects them when this revision moved or retimed the call.
  const prior = loadCall(callId);
  const work = workOf(tick, body.s);
  if (prior?.ended_at != null) work.times.push(prior.ended_at);
  work.times.push(at);
  const call: ModelCallRow = {
    provider: "google", call_id: callId, session_id: sessionId, agent_id: sessionId, turn_id: prior?.turn_id ?? null,
    granularity: "call", request_count: null, model_usage: null, model: modelOf(body.model),
    started_at: prior?.started_at ?? null, ended_at: at, latency_ms: prior?.latency_ms ?? null,
    latency_source: prior?.latency_source ?? null,
    input_tokens: tokens.input, output_tokens: tokens.output, cache_read_tokens: tokens.cache,
    cache_write_tokens: 0, cache_write_1h_tokens: null, reasoning_tokens: 0, usage_quality: tokens.quality,
    stop_reason: stopOf(body.status), skill: null, attribution_plugin: null, service_tier: null, speed: null,
    context_tokens: null, context_window: prior?.context_window ?? null, preview,
    source_ref: JSON.stringify({ path: rel, offset: 0, line: 1 }),
    origin: columnOrigin("model_calls", "call_id", callId) === "live" ? "live" : origin,
    updated_at: stamped(tick.now, "model_calls", JSON.stringify(["google", callId])),
  };
  if (upsertModelCall(call)) {
    tick.calls++;
    touchSession(tick, sessionId);
  } else if (origin === "live" && promote("model_calls", "call_id", callId, tick.now)) {
    touchSession(tick, sessionId);
  }
  const ref = call.source_ref;
  for (const tool of tools) {
    const stepId = `${callId}:tool:${tool.i}`;
    const child = verifiedAntigravityChild(body.s, tool.name, tool.raw, tick.allow);
    const row: ToolStepRow = {
      provider: "google", step_id: stepId, session_id: sessionId, agent_id: sessionId, call_id: callId,
      turn_id: call.turn_id, tool_name: tool.name, mcp_server: mcpOf(tool.name), skill: null, child_agent_id: child,
      started_at: at, ended_at: null, duration_ms: null, duration_source: null, outcome: "unknown",
      exit_code: null, input_preview: aged(tick.now, at) ? null : inputPreview(tool.input), result_preview: null,
      input_bytes: tool.inputBytes, result_bytes: null, files_affected: null, source_ref: ref,
      origin: columnOrigin("tool_steps", "step_id", stepId) === "live" ? "live" : origin,
      updated_at: stamped(tick.now, "tool_steps", JSON.stringify(["google", stepId])),
    };
    if (upsertToolStep(row)) {
      tick.steps++;
      touchSession(tick, sessionId);
    } else if (origin === "live" && promote("tool_steps", "step_id", stepId, tick.now)) {
      touchSession(tick, sessionId);
    }
    if (child) linkNativeChild(child, sessionId);
  }
  return true;
}

/** Persist the exact native edge once the child agent row exists. A later tick retries. */
function linkNativeChild(childId: string, parentId: string): void {
  if (childId === parentId) return;
  setAgentLink(childId, {
    launch_method: "native_subagent", link_quality: "exact",
    link_parent_session_id: parentId, link_parent_agent_id: parentId,
  });
}

interface PendingChild {
  child: string;
  parent: string;
  agent_id: string | null;
  launch_method: string | null;
  link_quality: string | null;
  link_parent_session_id: string | null;
  link_parent_agent_id: string | null;
}

/**
 * Steps record a verified child before that agent row exists. A later tick retries
 * only for sessions it touched: the parent step's session, or the child session
 * when that side arrives. Children that already have this exact native edge are
 * skipped in SQL. Disagreeing parents, or an exact native link to a different
 * parent, are left alone.
 */
function retryNativeEdges(touched: ReadonlySet<string>): void {
  if (touched.size === 0) return;
  const ids = [...touched];
  const marks = ids.map(() => "?").join(", ");
  antigravityNativeRetry.queries++;
  const db = getDb();
  const pending = db.prepare(`
    SELECT step.child_agent_id AS child, step.session_id AS parent,
      agent.id AS agent_id,
      agent.launch_method AS launch_method, agent.link_quality AS link_quality,
      agent.link_parent_session_id AS link_parent_session_id,
      agent.link_parent_agent_id AS link_parent_agent_id
    FROM tool_steps AS step
    LEFT JOIN agents AS agent
      ON agent.machine_id = step.machine_id AND agent.id = step.child_agent_id
    WHERE step.machine_id = ?
      AND step.provider = 'google'
      AND step.child_agent_id IS NOT NULL
      AND (step.session_id IN (${marks}) OR step.child_agent_id IN (${marks}))
      AND (
        agent.id IS NULL
        OR agent.launch_method IS NOT 'native_subagent'
        OR agent.link_quality IS NOT 'exact'
        OR agent.link_parent_session_id IS NOT step.session_id
        OR agent.link_parent_agent_id IS NOT step.session_id
      )
  `).all(LOCAL_MACHINE_ID, ...ids, ...ids) as PendingChild[];
  const children = [...new Set(pending.map(row => row.child))].filter(id => id.startsWith("agy:"));
  if (children.length === 0) return;
  const childMarks = children.map(() => "?").join(", ");
  const claimed = db.prepare(`
    SELECT child_agent_id AS child, session_id AS parent
    FROM tool_steps
    WHERE machine_id = ? AND provider = 'google' AND child_agent_id IN (${childMarks})
  `).all(LOCAL_MACHINE_ID, ...children) as { child: string; parent: string }[];
  const parents = new Map<string, string | null>();
  for (const row of claimed) {
    if (row.child === row.parent) continue;
    const previous = parents.get(row.child);
    if (previous === undefined) parents.set(row.child, row.parent);
    else if (previous !== row.parent) parents.set(row.child, null);
  }
  const byChild = new Map(pending.map(row => [row.child, row]));
  for (const [child, parent] of parents) {
    if (!parent) continue;
    const row = byChild.get(child);
    if (!row?.agent_id) continue;
    const otherExact = row.link_quality === "exact" && row.launch_method === "native_subagent"
      && (row.link_parent_session_id !== parent || row.link_parent_agent_id !== parent);
    if (otherExact) continue;
    antigravityNativeRetry.links++;
    linkNativeChild(child, parent);
  }
}

function applyHook(tick: Tick, rel: string, body: Record<string, unknown>, origin: RowOrigin): Partial<HookState> | false {
  const match = /^calls\/hook\/([0-9a-f]{16})\/([0-9a-f]{16})\.jsonl$/.exec(rel);
  const started = whole(body.b);
  if (!match || body.s !== match[1] || body.id !== match[2] || started === null) return false;
  const open = body.c == null && body.d == null;
  const ended = whole(body.c);
  const duration = whole(body.d);
  if (!open && (ended === null || duration === null)) return false;
  const sessionId = `agy:${body.s}`;
  const turnId = `${sessionId}:inv:${body.id}`;
  const row: TurnRow = {
    provider: "google", turn_id: turnId, session_id: sessionId, agent_id: sessionId, started_at: started,
    ended_at: open ? null : ended, duration_ms: open ? null : duration, ttft_ms: null,
    outcome: open ? "running" : "completed", compact_pre_tokens: null, compact_post_tokens: null,
    hook_ms: null, tracker_hook_ms: null,
    origin: columnOrigin("turns", "turn_id", turnId) === "live" ? "live" : origin,
    updated_at: stamped(tick.now, "turns", JSON.stringify(["google", turnId])),
  };
  if (upsertTurn(row)) {
    tick.turns++;
    touchSession(tick, sessionId);
  } else if (origin === "live" && promote("turns", "turn_id", turnId, tick.now)) {
    touchSession(tick, sessionId);
  }
  const prior = loadJson<Partial<HookState>>(rel);
  const work = workOf(tick, match[1]);
  work.hooks.add(match[2]);
  if (typeof prior?.b === "number") work.spans.push([prior.b, typeof prior.c === "number" ? prior.c : prior.b]);
  work.spans.push([started, open || ended === null ? started : ended]);
  return {
    id: match[2], s: match[1], model: hookModelOf(body.model), b: started,
    c: open ? null : ended, d: open ? null : duration, disposition: prior?.disposition ?? "pending",
    step: prior?.step ?? null,
  };
}

function applyContext(tick: Tick, rel: string, body: Record<string, unknown>): Partial<ContextState> | false {
  const match = /^calls\/context\/([0-9a-f]{16})\/([0-9]+)\.jsonl$/.exec(rel);
  const at = whole(body.at);
  const prev = body.prev == null ? null : whole(body.prev);
  const input = whole(body.inputTokens);
  const output = whole(body.outputTokens);
  const cache = whole(body.cacheReadTokens);
  const window = whole(body.windowSize);
  if (!match || body.s !== match[1] || at === null || String(at) !== match[2]) return false;
  if ((body.prev != null && (prev === null || prev >= at)) || input === null || output === null || cache === null) return false;
  if (window === null || window <= 0) return false;
  const prior = loadJson<Partial<ContextState>>(rel);
  const work = workOf(tick, match[1]);
  work.contexts.add(rel);
  return {
    s: match[1], at, prev, input, output, cache, window,
    disposition: prior?.disposition ?? "pending", step: prior?.step ?? null,
  };
}

function hookModelOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;
}

function workOf(tick: Tick, s16: string): SessionWork {
  let work = tick.work.get(s16);
  if (!work) {
    work = { hooks: new Set(), spans: [], times: [], contexts: new Set() };
    tick.work.set(s16, work);
  }
  return work;
}

// ---------------------------------------------------------------------------
// Reconciliation: hook bounds and statusline context, in either arrival order
// ---------------------------------------------------------------------------

interface CallLite {
  call_id: string;
  model: string;
  at: number;
  turn_id: string | null;
}

interface ContextCandidate extends CallLite {
  latency_source: string | null;
  turn_end: number | null;
}

interface Timing {
  turnId: string;
  started: number;
  latency: number | null;
}

function loadCall(callId: string): ModelCallRow | null {
  const row = getDb().prepare(
    `SELECT ${recordProjections.model_calls} FROM model_calls WHERE machine_id = ? AND provider = 'google' AND call_id = ?`,
  ).get(LOCAL_MACHINE_ID, callId) as ModelCallRow | undefined;
  return row ?? null;
}

function loadSteps(callId: string): ToolStepRow[] {
  return getDb().prepare(
    `SELECT ${recordProjections.tool_steps} FROM tool_steps WHERE machine_id = ? AND provider = 'google' AND call_id = ? ORDER BY step_id`,
  ).all(LOCAL_MACHINE_ID, callId) as ToolStepRow[];
}

function stepOf(callId: string): number {
  return Number(callId.slice(callId.lastIndexOf(":") + 1));
}

function parseState<T>(text: string | null | undefined): T | null {
  if (!text) return null;
  try {
    return plain(JSON.parse(text)) as T | null;
  } catch {
    return null;
  }
}

/** Planner calls of one local session whose provider timestamp lies in [lo, hi]. */
function callsWithin(sessionId: string, lo: number, hi: number): CallLite[] {
  return getDb().prepare(
    `SELECT call_id, model, ended_at AS at, turn_id FROM model_calls
     WHERE machine_id = ? AND provider = 'google' AND session_id = ? AND granularity = 'call'
       AND ended_at BETWEEN ? AND ? ORDER BY ended_at, call_id`,
  ).all(LOCAL_MACHINE_ID, sessionId, lo, hi) as CallLite[];
}

/** Cursor states under one session folder, filtered in SQL on their JSON fields. */
function statesUnder<T>(kind: "hook" | "context", s16: string, where: string, params: unknown[]): { path: string; state: T }[] {
  const prefix = `calls/${kind}/${s16}/`;
  const rows = getDb().prepare(
    `SELECT file_path, state FROM file_ingest
     WHERE provider = 'google' AND file_path >= ? AND file_path < ? AND json_valid(state) AND (${where})
     ORDER BY file_path`,
  ).all(prefix, `${prefix}~`, ...params) as { file_path: string; state: string }[];
  const out: { path: string; state: T }[] = [];
  for (const row of rows) {
    const state = parseState<T>(row.state);
    if (state) out.push({ path: row.file_path, state });
  }
  return out;
}

/** Completed hook observations of one session whose interval contains `t`. */
function hooksContaining(s16: string, t: number): HookState[] {
  return statesUnder<HookState>("hook", s16,
    "json_extract(state, '$.b') <= ? AND json_extract(state, '$.c') >= ?", [t, t])
    .map(item => item.state)
    .filter(state => typeof state.id === "string" && typeof state.b === "number" && typeof state.c === "number");
}

/** Context observations of one session whose interval (prev, at] contains `t`. A first observation has no lower bound. */
function contextsContaining(s16: string, t: number): { path: string; state: ContextState }[] {
  return statesUnder<ContextState>("context", s16,
    "json_extract(state, '$.at') >= ? AND (json_extract(state, '$.prev') IS NULL OR json_extract(state, '$.prev') < ?) AND json_extract(state, '$.window') IS NOT NULL",
    [t, t]);
}

function hookRel(s16: string, hookId: string): string {
  return `calls/hook/${s16}/${hookId}.jsonl`;
}

function saveState(rel: string, state: object, now: number): void {
  const row = getFileIngest("google", rel);
  if (!row) return;
  upsertFileIngest({ ...row, state: JSON.stringify(state), last_seen_at: now });
  noteHookState(rel);
}

/** Re-evaluates every overlap a tick touched. Hooks go first: a first context observation depends on them. */
function reconcileTick(tick: Tick): void {
  const sessions = [...tick.work.keys()].sort();
  for (const s16 of sessions) {
    const work = tick.work.get(s16)!;
    const sessionId = `agy:${s16}`;
    const times = new Set(work.times);
    for (const [lo, hi] of work.spans) {
      for (const call of callsWithin(sessionId, lo, hi)) times.add(call.at);
    }
    const hookIds = new Set(work.hooks);
    for (const t of times) {
      for (const hook of hooksContaining(s16, t)) hookIds.add(hook.id);
    }
    const contextTimes = new Set(times);
    let changed = false;
    for (const hookId of [...hookIds].sort()) {
      const state = loadJson<Partial<HookState>>(hookRel(s16, hookId));
      if (typeof state?.b === "number" && typeof state.c === "number") {
        for (const call of callsWithin(sessionId, state.b, state.c)) contextTimes.add(call.at);
      }
      if (reconcileAntigravityInvocation(sessionId, hookId, tick.now)) changed = true;
    }
    const contexts = new Set(work.contexts);
    for (const rel of work.contexts) {
      const state = loadJson<ContextState>(rel);
      if (state) for (const call of contextCandidates(sessionId, state)) contextTimes.add(call.at);
    }
    for (const t of contextTimes) {
      for (const item of contextsContaining(s16, t)) contexts.add(item.path);
    }
    for (const rel of [...contexts].sort()) {
      if (reconcileAntigravityContext(sessionId, rel, tick.now)) changed = true;
    }
    if (changed) touchSession(tick, sessionId);
  }
}

/**
 * Binds one completed, known-model invocation to the single planner call of the same local
 * session and model whose timestamp lies in [b, c], when that call has no other such invocation.
 * Otherwise any timing it held is withdrawn. Cursor, call and step patches share the ingest transaction.
 */
function reconcileAntigravityInvocation(sessionId: string, hookId: string, now: number): boolean {
  const s16 = sessionId.slice("agy:".length);
  const rel = hookRel(s16, hookId);
  const state = loadJson<HookState>(rel);
  if (!state || state.id !== hookId || typeof state.b !== "number") return false;
  const turnId = `${sessionId}:inv:${hookId}`;
  let disposition: Disposition = "unmatched";
  let target: CallLite | null = null;
  if (typeof state.c !== "number") {
    disposition = "pending";
  } else if (state.model !== null) {
    const candidates = callsWithin(sessionId, state.b, state.c)
      .filter(call => call.model === state.model && call.model !== "unknown");
    if (candidates.length > 0) disposition = "ambiguous";
    if (candidates.length === 1) {
      const rivals = hooksContaining(s16, candidates[0].at).filter(hook => hook.model === state.model);
      if (rivals.length === 1 && rivals[0].id === hookId) {
        target = candidates[0];
        disposition = "matched";
      }
    }
  }
  let changed = false;
  const bound = getDb().prepare(
    "SELECT call_id FROM model_calls WHERE machine_id = ? AND provider = 'google' AND session_id = ? AND turn_id = ?",
  ).all(LOCAL_MACHINE_ID, sessionId, turnId) as { call_id: string }[];
  for (const row of bound) {
    if (row.call_id !== target?.call_id && setTiming(row.call_id, null, now)) changed = true;
  }
  if (target && setTiming(target.call_id, { turnId, started: state.b, latency: state.d }, now)) changed = true;
  const step = target ? stepOf(target.call_id) : null;
  if (state.disposition !== disposition || state.step !== step) saveState(rel, { ...state, disposition, step }, now);
  return changed;
}

/** The planner keeps its own timestamp in ended_at. The measured hook end stays on the turn. */
function setTiming(callId: string, timing: Timing | null, now: number): boolean {
  const call = loadCall(callId);
  if (!call) return false;
  const next = {
    turn_id: timing?.turnId ?? null,
    started_at: timing?.started ?? null,
    latency_ms: timing?.latency ?? null,
    latency_source: timing ? "hook" as const : null,
  };
  let changed = false;
  if (call.turn_id !== next.turn_id || call.started_at !== next.started_at
    || call.latency_ms !== next.latency_ms || call.latency_source !== next.latency_source) {
    changed = upsertModelCall({
      ...call, ...next, updated_at: stamped(now, "model_calls", JSON.stringify(["google", callId])),
    });
  }
  for (const step of loadSteps(callId)) {
    if (step.turn_id === next.turn_id) continue;
    const row = { ...step, turn_id: next.turn_id, updated_at: stamped(now, "tool_steps", JSON.stringify(["google", step.step_id])) };
    if (upsertToolStep(row)) changed = true;
  }
  return changed;
}

/**
 * Same-session calls with the observation's exact fresh/output/cache-read tuple in (prev, at].
 * Model equality is not required: the statusline reports a display label, not the transcript id.
 * A first observation (no prev) only admits a call bound to an invocation that ended by the observation.
 */
function contextCandidates(sessionId: string, state: ContextState): ContextCandidate[] {
  if (typeof state.at !== "number" || typeof state.input !== "number" || typeof state.output !== "number"
    || typeof state.cache !== "number") return [];
  const rows = getDb().prepare(
    `SELECT c.call_id, c.model, c.ended_at AS at, c.turn_id, c.latency_source, t.ended_at AS turn_end
     FROM model_calls c
     LEFT JOIN turns t ON t.machine_id = c.machine_id AND t.provider = c.provider AND t.turn_id = c.turn_id
     WHERE c.machine_id = ? AND c.provider = 'google' AND c.session_id = ? AND c.granularity = 'call'
       AND c.usage_quality = 'exact' AND c.input_tokens = ? AND c.output_tokens = ? AND c.cache_read_tokens = ?
       AND c.ended_at <= ? AND c.ended_at > ?
     ORDER BY c.ended_at, c.call_id`,
  ).all(LOCAL_MACHINE_ID, sessionId, state.input, state.output, state.cache, state.at, state.prev ?? -1) as ContextCandidate[];
  return state.prev == null ? rows.filter(row => firstObservable(row, state.at)) : rows;
}

function firstObservable(call: ContextCandidate, at: number): boolean {
  return call.turn_id !== null && call.latency_source === "hook" && call.turn_end !== null && call.turn_end <= at;
}

function sameTuple(a: ContextState, b: ContextState): boolean {
  return a.input === b.input && a.output === b.output && a.cache === b.cache;
}

/**
 * Attributes one statusline observation's window to the single candidate call, when no other
 * observation of the session also claims that call. A tie found later withdraws the window.
 */
function reconcileAntigravityContext(sessionId: string, rel: string, now: number): boolean {
  const s16 = sessionId.slice("agy:".length);
  const state = loadJson<ContextState>(rel);
  if (!state || state.s !== s16 || typeof state.window !== "number") return false;
  const candidates = contextCandidates(sessionId, state);
  let disposition: Disposition = candidates.length > 0 ? "ambiguous" : "unmatched";
  let target: ContextCandidate | null = null;
  if (candidates.length === 1) {
    const call = candidates[0];
    const claims = contextsContaining(s16, call.at)
      .filter(item => sameTuple(item.state, state) && (item.state.prev != null || firstObservable(call, item.state.at)));
    if (claims.length === 1 && claims[0].path === rel) {
      target = call;
      disposition = "matched";
    }
  }
  const release = new Set(candidates.map(call => call.call_id));
  if (typeof state.step === "number") release.add(`${sessionId}:step:${state.step}`);
  if (target) release.delete(target.call_id);
  let changed = false;
  for (const callId of release) {
    if (!heldByOther(s16, rel, stepOf(callId)) && setWindow(callId, null, now)) changed = true;
  }
  if (target && setWindow(target.call_id, state.window, now)) changed = true;
  const step = target ? stepOf(target.call_id) : null;
  if (state.disposition !== disposition || state.step !== step) saveState(rel, { ...state, disposition, step }, now);
  return changed;
}

function heldByOther(s16: string, rel: string, step: number): boolean {
  return statesUnder<ContextState>("context", s16,
    "json_extract(state, '$.disposition') = 'matched' AND json_extract(state, '$.step') = ? AND file_path != ?", [step, rel])
    .length > 0;
}

function setWindow(callId: string, window: number | null, now: number): boolean {
  const call = loadCall(callId);
  if (!call || call.context_window === window) return false;
  return upsertModelCall({
    ...call, context_window: window, updated_at: stamped(now, "model_calls", JSON.stringify(["google", callId])),
  });
}

function tokenFields(body: Record<string, unknown>): { input: number; output: number; cache: number; quality: "exact" | "none" } | null {
  const input = counter(body.inputTokens);
  const output = counter(body.outputTokens);
  const cache = counter(body.cacheReadTokens);
  if (input === "bad" || output === "bad" || cache === "bad") return null;
  const incomplete = input == null || output == null || cache == null;
  return { input: input ?? 0, output: output ?? 0, cache: cache ?? 0, quality: incomplete ? "none" : "exact" };
}

interface ParsedTool {
  i: number;
  name: string;
  input: unknown;
  inputBytes: number | null;
  raw: Record<string, unknown>;
}

function toolsOf(value: unknown): ParsedTool[] | null {
  if (!Array.isArray(value)) return null;
  const tools: ParsedTool[] = [];
  const seen = new Set<number>();
  for (const item of value) {
    const tool = plain(item);
    const index = tool ? whole(tool.i) : null;
    if (!tool || index === null || seen.has(index) || typeof tool.name !== "string" || tool.name.length === 0) return null;
    if (tool.inputBytes != null && whole(tool.inputBytes) === null) return null;
    seen.add(index);
    tools.push({
      i: index, name: tool.name, input: tool.input, inputBytes: tool.inputBytes == null ? null : whole(tool.inputBytes),
      raw: tool,
    });
  }
  return tools;
}

function nullTextReplay(
  body: Record<string, unknown>, tools: ParsedTool[], tokens: { input: number; output: number; cache: number; quality: "exact" | "none" },
  at: number, session: string, step: number,
): boolean {
  if (body.reply != null || tools.some(tool => tool.input != null || tool.raw.result != null)) return false;
  const callId = `agy:${session}:step:${step}`;
  const call = getDb().prepare(
    "SELECT model, ended_at, stop_reason, input_tokens, output_tokens, cache_read_tokens, usage_quality FROM model_calls WHERE machine_id = ? AND provider = 'google' AND call_id = ?",
  ).get(LOCAL_MACHINE_ID, callId) as Pick<ModelCallRow, "model" | "ended_at" | "stop_reason" | "input_tokens" | "output_tokens" | "cache_read_tokens" | "usage_quality"> | undefined;
  if (!call) return false;
  const steps = getDb().prepare(
    "SELECT step_id, tool_name, input_bytes FROM tool_steps WHERE machine_id = ? AND provider = 'google' AND call_id = ? ORDER BY step_id",
  ).all(LOCAL_MACHINE_ID, callId) as { step_id: string; tool_name: string; input_bytes: number | null }[];
  const sameTools = steps.length === tools.length && tools.every(tool => {
    const row = steps.find(item => item.step_id === `${callId}:tool:${tool.i}`);
    return row?.tool_name === tool.name && row.input_bytes === tool.inputBytes;
  });
  return sameTools && call.model === modelOf(body.model) && call.ended_at === at && call.stop_reason === stopOf(body.status)
    && call.input_tokens === tokens.input && call.output_tokens === tokens.output
    && call.cache_read_tokens === tokens.cache && call.usage_quality === tokens.quality;
}

function modelOf(value: unknown): string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : "unknown";
}

function stopOf(value: unknown): string | null {
  return typeof value === "string" && STATUS.test(value) ? value.toLowerCase() : null;
}

function aged(now: number, at: number): boolean {
  return now - at > PREVIEW_MAX_AGE_MS;
}

function textPreview(value: unknown): string | null {
  return typeof value === "string" ? toPreview(value).preview : null;
}

function inputPreview(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") {
    try {
      const structured = toPreview(JSON.parse(value)).preview;
      if (structured != null) {
        try {
          JSON.parse(structured);
          return structured;
        } catch {
          return toPreview(value).preview;
        }
      }
    } catch {
      // The host left a non-JSON input string. Mask it as text.
    }
    return toPreview(value).preview;
  }
  return toPreview(value).preview;
}

function mcpOf(name: string): string | null {
  const parts = name.split("__");
  if (parts.length === 3 && parts[0] === "mcp" && parts[1] && parts[2]) return parts[1];
  return null;
}

function stamped(now: number, table: "model_calls" | "tool_steps" | "turns", rowKey: string): number {
  const tomb = getDb().prepare(
    "SELECT deleted_at FROM sync_deletions WHERE machine_id = ? AND table_name = ? AND row_key = ?",
  ).get(LOCAL_MACHINE_ID, table, rowKey) as { deleted_at: number } | undefined;
  return tomb ? Math.max(now, tomb.deleted_at + 1) : now;
}

function promote(table: "model_calls" | "tool_steps" | "turns", column: string, id: string, now: number): boolean {
  const result = getDb().prepare(
    `UPDATE ${table} SET origin = 'live', updated_at = ? WHERE machine_id = ? AND provider = 'google' AND ${column} = ? AND origin != 'live'`,
  ).run(now, LOCAL_MACHINE_ID, id);
  return result.changes > 0;
}

function pendingNoticePaths(root: string): Set<string> {
  const pending = new Set<string>();
  const pathInTail = new RegExp(RECORD_NAME, "g");
  for (const journal of JOURNALS) {
    const abs = join(root, journal.path);
    const header = readHeader(abs);
    const state = loadJson<JournalState>(journal.path);
    if (header === "missing" || header === "invalid" || !state || typeof state.highWater !== "number") continue;
    const histFrom = state.histOffset < Math.min(header.size, state.highWater) ? state.histOffset : header.size;
    const liveFrom = Math.max(state.liveOffset, state.highWater);
    const from = Math.min(histFrom, liveFrom < header.size ? liveFrom : header.size);
    if (from >= header.size) continue;
    pathInTail.lastIndex = 0;
    for (const match of readSuffix(abs, from, header.size - from).matchAll(pathInTail)) pending.add(match[0]);
  }
  return pending;
}

function readSuffix(abs: string, from: number, max: number): string {
  let fd: number;
  try {
    fd = openSync(abs, OPEN_READ);
  } catch {
    return "";
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, Math.min(from, size));
    const want = Math.min(Math.max(0, max), size - start);
    if (want <= 0) return "";
    const buffer = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const count = readSync(fd, buffer, got, want - got, start + got);
      if (count === 0) break;
      got += count;
    }
    return buffer.subarray(0, got).toString("utf8");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

function walkRecords(tick: Tick): void {
  const pages = { left: ANTIGRAVITY_DIRECTORY_PAGE };
  const pending = pendingNoticePaths(tick.root);
  for (const kind of ["planner", "hook", "context"] as const) {
    if (pages.left <= 0 || tick.bytesLeft <= 0 || tick.entriesLeft <= 0) return;
    const cursorPath = `calls/${kind}`;
    let state = loadJson<WalkState>(cursorPath) ?? { after: null, done: false };
    if (state.done) state = { after: null, done: false };
    const sessions = listNames(join(tick.root, cursorPath), true)
      .filter(name => state.after === null || name > state.after);
    let visited = 0;
    let finished = true;
    for (const session of sessions) {
      if (visited >= pages.left || tick.bytesLeft <= 0 || tick.entriesLeft <= 0) {
        finished = false;
        break;
      }
      let stalled = false;
      for (const name of listNames(join(tick.root, cursorPath, session), false)) {
        if (tick.bytesLeft <= 0 || tick.entriesLeft <= 0) {
          stalled = true;
          break;
        }
        const rel = `${cursorPath}/${session}/${name}`;
        if (pending.has(rel)) continue;
        const stored = loadJson<RecordState>(rel);
        const outcome = readRecord(tick, rel);
        if (outcome === "stall") {
          stalled = true;
          break;
        }
        if (outcome === "bad") {
          rememberSkip(tick, rel, stored?.fingerprint ?? "unreadable");
          continue;
        }
        const fingerprint = sha256(outcome.bytes);
        if (stored?.fingerprint === fingerprint) continue;
        if (stored && nullTextFile(outcome.bytes)) {
          rememberApplied(rel, fingerprint, tick.now, outcome.bytes.length);
          continue;
        }
        const origin: RowOrigin = storedOrigin(rel, parseRecord(outcome.bytes)) === "live" ? "live" : "backfill";
        const extra = applyRecord(tick, rel, outcome.bytes, origin);
        if (!extra) {
          rememberSkip(tick, rel, fingerprint);
          continue;
        }
        rememberApplied(rel, fingerprint, tick.now, outcome.bytes.length, extra);
        tick.entriesLeft--;
      }
      if (stalled) {
        finished = false;
        break;
      }
      visited++;
      state.after = session;
    }
    pages.left -= visited;
    upsertFileIngest({
      provider: "google", file_path: cursorPath, byte_offset: 0, file_size: 0, mtime_ms: 0,
      state: JSON.stringify(finished ? { after: null, done: true } : state), last_seen_at: tick.now,
      status: finished ? "done" : "active",
    });
  }
}

function nullTextFile(bytes: Buffer): boolean {
  const body = plain(parseRecord(bytes));
  if (!body || body.t !== "planner") return false;
  const tokens = tokenFields(body);
  const tools = toolsOf(body.tools);
  const at = whole(body.at);
  const step = whole(body.step);
  if (!tokens || !tools || at === null || step === null || typeof body.s !== "string") return false;
  return nullTextReplay(body, tools, tokens, at, body.s, step);
}

function listNames(path: string, sessions: boolean): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return [];
  }
  const pattern = sessions ? HEX16 : /^[0-9a-f]{16}\.jsonl$|^[0-9]+\.jsonl$/;
  return entries
    .filter(entry => (sessions ? entry.isDirectory() : entry.isFile()) && pattern.test(entry.name))
    .map(entry => entry.name)
    .sort();
}
