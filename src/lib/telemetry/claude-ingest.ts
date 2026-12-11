import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type Database from "better-sqlite3";
import { createAgent, createSession, getAgent, getDb, getSession } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import {
  applyStepResult, mcpServerOf, newClaudeState, parseClaudeLines,
  type ClaudeFileCtx, type ClaudeFileState, type ParseOutput, type RawLine,
} from "@/lib/telemetry/claude-calls";
import { encodeDeletionKey } from "@/lib/telemetry/deletion-key";
import { maskSecrets, toPreview } from "@/lib/telemetry/redact";
import {
  deriveTokenUsage, getFileIngest, setAgentFields, setAgentLink, upsertFileIngest, upsertModelCall, upsertToolStep, upsertTurn,
} from "@/lib/telemetry/store";
import type { FileIngestRow, ToolStepRow } from "@/types";

// Same shapes as the session-file patterns in src/lib/providers/claude-watcher.ts.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SESSION_FILE_RE = new RegExp(`^(${UUID})\\.jsonl$`, "i");
const UUID_DIR_RE = new RegExp(`^${UUID}$`, "i");
const AGENT_FILE_RE = /^agent-(.+)\.jsonl$/;
// A meta's parentAgentId names a sibling file, so it must stay one path segment.
const FILE_ID_RE = /^[^/\\]+$/;
// Subagent ancestors a parent chain may have before it falls back to the session.
const MAX_PARENT_DEPTH = 4;
const DESCRIPTION_MAX = 200;

export interface ClaudeAgentRef {
  sessionId: string;
  agentId: string;
  sidechain: boolean;
  mainFile: string; // <projectsDir>/<slug>/<sessionId>.jsonl, whether or not it exists
  parentAgentId: string | null; // agents.parent_agent_id (same-session FK): null only for the main agent
  parentFile: string | null; // transcript path of the parent when the parent is itself a subagent
  linked: boolean; // the meta names the launching Agent/Task tool_use: the parent edge is exact
  hasMeta: boolean;
  transcriptAgentId: string | null; // the <id> of agent-<id>.jsonl; null for the main agent
  agentType: string | null;
  description: string;
}

type Meta = Record<string, unknown>;

/** The sibling `agent-<id>.meta.json`, or null when it is missing, unreadable or not a JSON object. */
function readMeta(dir: string, fileId: string): Meta | null {
  try {
    const meta: unknown = JSON.parse(readFileSync(join(dir, `agent-${fileId}.meta.json`), "utf8"));
    return meta !== null && typeof meta === "object" && !Array.isArray(meta) ? (meta as Meta) : null;
  } catch {
    return null;
  }
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parentFileId(meta: Meta): string | null {
  const id = nonEmpty(meta.parentAgentId);
  return id !== null && FILE_ID_RE.test(id) ? id : null;
}

/** Contract id: the launching tool_use id when the meta names it, else one derived from the file. */
function subagentId(sessionId: string, fileId: string, meta: Meta): string {
  return `${sessionId}:sub:${nonEmpty(meta.toolUseId) ?? `agent-${fileId}`}`;
}

/**
 * The parent a meta's `parentAgentId` names: the sibling `agent-<parentAgentId>` transcript,
 * identified by its own meta. Its ancestors are walked through their sibling metas, at most
 * MAX_PARENT_DEPTH levels, so following `parentFile` from any file always reaches the main
 * agent. A parent without a meta, or a chain that does not end within the bound (every cycle,
 * a self-reference included), yields null: the session is the parent.
 */
function resolveParent(dir: string, sessionId: string, parentId: string): { parentAgentId: string; parentFile: string } | null {
  const parentMeta = readMeta(dir, parentId);
  if (parentMeta === null) return null;
  let next = parentFileId(parentMeta);
  for (let depth = 2; next !== null; depth++) {
    if (depth > MAX_PARENT_DEPTH) return null;
    const meta = readMeta(dir, next);
    if (meta === null) break; // that ancestor's parent is the session: the chain ends here
    next = parentFileId(meta);
  }
  return { parentAgentId: subagentId(sessionId, parentId, parentMeta), parentFile: join(dir, `agent-${parentId}.jsonl`) };
}

/**
 * Who wrote a transcript, from its path under `projectsDir` and its subagent meta file:
 * `<slug>/<uuid>.jsonl` is the session's main agent, an `agent-<id>.jsonl` at any depth under
 * `<slug>/<uuid>/` a subagent, anything else null. Works whether or not the .jsonl exists.
 */
export function resolveClaudeAgent(filePath: string, projectsDir: string): ClaudeAgentRef | null {
  const rel = relative(projectsDir, filePath);
  if (rel === "" || isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  if (parts[0] === ".." || parts.length < 2) return null;
  const [slug, second] = parts;

  if (parts.length === 2) {
    const uuid = SESSION_FILE_RE.exec(second)?.[1];
    if (uuid === undefined) return null;
    const sessionId = uuid.toLowerCase();
    return {
      sessionId, agentId: sessionId, sidechain: false, mainFile: join(projectsDir, slug, second),
      parentAgentId: null, parentFile: null, linked: false, hasMeta: false,
      transcriptAgentId: null, agentType: null, description: "",
    };
  }

  const fileId = AGENT_FILE_RE.exec(parts[parts.length - 1])?.[1];
  if (!UUID_DIR_RE.test(second) || fileId === undefined) return null;
  const sessionId = second.toLowerCase();
  const dir = dirname(filePath);
  const read = readMeta(dir, fileId);
  const meta = read ?? {};
  const toolUseId = nonEmpty(meta.toolUseId);
  const parentId = parentFileId(meta);
  const parent = parentId === null ? null : resolveParent(dir, sessionId, parentId);
  const description = typeof meta.description === "string" ? meta.description : "";
  return {
    sessionId,
    agentId: subagentId(sessionId, fileId, meta),
    sidechain: true,
    mainFile: join(projectsDir, slug, `${second}.jsonl`),
    parentAgentId: parent?.parentAgentId ?? sessionId,
    parentFile: parent?.parentFile ?? null,
    // A parent the meta names but this reader cannot resolve is not an exact edge.
    linked: toolUseId !== null && (parentId === null || parent !== null),
    hasMeta: read !== null,
    transcriptAgentId: fileId,
    agentType: nonEmpty(meta.agentType),
    description: maskSecrets(description).slice(0, DESCRIPTION_MAX),
  };
}

function agentFiles(dir: string, out: string[]): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // no session folder, or unreadable: no subagent files
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) agentFiles(full, out);
    else if (e.isFile() && AGENT_FILE_RE.test(e.name)) out.push(full);
  }
  return out;
}

/** The main transcript if it exists, then every agent-*.jsonl under its `<sessionId>/` folder, sorted. */
export function sessionGroupFiles(mainFile: string): string[] {
  let hasMain = false;
  try {
    hasMain = statSync(mainFile).isFile();
  } catch {
    // deleted before its subagents: the folder still names the session
  }
  const subagents = agentFiles(mainFile.replace(/\.jsonl$/, ""), []).sort();
  return hasMain ? [mainFile, ...subagents] : subagents;
}

// ── Incremental transcript read (Task 5) ─────────────────────────────────────
// One call reads one transcript from its file_ingest cursor: a bounded sequential
// slice of whole lines, plus (optionally) a provisional pass over the newest bytes of
// a long unread file. Every row write is an upsert by id, so a replay from byte 0 is safe.

export const MAX_LINE_BYTES = 8 * 1024 * 1024;      // longest line parsed; a longer one is skipped and counted
export const LIVE_WINDOW_MS = 5 * 60_000;
export const PREVIEW_WINDOW_MS = 30 * 86_400_000;
export const META_GRACE_MS = 10_000;                // a new subagent file waits this long for its meta file

export interface IngestOptions {
  projectsDir: string;
  cutoverAt: number;
  now?: number;
  maxBytes?: number;                // scheduling slice for the sequential read; default MAX_LINE_BYTES; 0 = no sequential read. A line that starts inside the slice is always finished.
  tailBytes?: number;               // default 0. > 0: when unread bytes remain after the sequential read, also read up to this many of the newest bytes provisionally
  retentionFloor?: number | null;   // Task 9
  maxLineBytes?: number;            // tests only
}

export interface IngestResult {
  status: "ok" | "unchanged" | "waiting" | "missing" | "error";
  bytesRead: number;                // every transcript byte read in this call, sequential and provisional
  remaining: number;                // bytes after the sequential cursor when the read stopped at its slice; 0 once it reached the end (a half-written line is not counted)
  progressed: boolean;              // a cursor offset moved or a stored row changed
  calls: number; steps: number; turns: number;   // rows handed to the store
  sessionId: string | null;
}

const NEWLINE = 0x0a;
const FINGERPRINT_BYTES = 256;
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

/** Positional reads from one open transcript, counting every byte read. */
class TranscriptReader {
  bytesRead = 0;
  constructor(private readonly fd: number, readonly size: number) {}

  /** Up to `length` bytes at `at`; fewer when the file ended early. */
  read(at: number, length: number): Buffer {
    const buffer = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
      const count = readSync(this.fd, buffer, got, length - got, at + got);
      if (count === 0) break;
      got += count;
    }
    this.bytesRead += got;
    return got < length ? buffer.subarray(0, got) : buffer;
  }

  /** "<length>:<sha1>" of the bytes at [at, at + length). */
  fingerprint(at: number, length: number): string {
    const bytes = this.read(at, length);
    return `${bytes.length}:${createHash("sha1").update(bytes).digest("hex")}`;
  }

  /** Whether a stored fingerprint still describes the file; `at` places it from its length. */
  holds(print: string | null, at: (length: number) => number): boolean {
    const length = print === null ? NaN : Number(print.slice(0, print.indexOf(":")));
    if (!Number.isSafeInteger(length) || length < 0) return false;
    const start = at(length);
    return start >= 0 && start + length <= this.size && this.fingerprint(start, length) === print;
  }
}

interface LineRead {
  lines: RawLine[];
  end: number;                      // the next unread byte
  atEnd: boolean;                   // the read reached the end of the file
  skipLine: boolean;                // `end` is inside an oversize line
  oversize: number;                 // lines skipped for passing the limit
}

/** The whole lines in [from, to) of `buffer` (which starts at file offset `at`); `to` follows a newline. */
function splitLines(buffer: Buffer, at: number, from: number, to: number, maxLine: number): Pick<LineRead, "lines" | "oversize"> {
  const lines: RawLine[] = [];
  let oversize = 0;
  for (let start = from; start < to;) {
    const end = buffer.indexOf(NEWLINE, start);
    if (end - start > maxLine) oversize++;
    else lines.push({ text: buffer.toString("utf8", start, end), offset: at + start });
    start = end + 1;
  }
  return { lines, oversize };
}

/**
 * Whole lines from `from`, reading `slice` bytes. A line that starts inside the slice is
 * finished by doubling the read, unless it passes `maxLine`: then what was read is
 * stepped over and the rest of that line is dropped by later reads (`skipLine`).
 * A half-written last line stays unread.
 */
function readLines(reader: TranscriptReader, from: number, slice: number, maxLine: number, skipLine: boolean): LineRead {
  let size = reader.size;
  if (from >= size) return { lines: [], end: from, atEnd: true, skipLine, oversize: 0 };
  const first = Math.min(size - from, slice);
  let buffer = reader.read(from, first);
  if (buffer.length < first) size = from + buffer.length;   // the file shrank under us
  let start = 0;
  if (skipLine) {
    const newline = buffer.indexOf(NEWLINE);
    const end = from + buffer.length;
    if (newline < 0) return { lines: [], end, atEnd: end >= size, skipLine: true, oversize: 0 };
    start = newline + 1;
  }
  let last = buffer.lastIndexOf(NEWLINE);
  while (last < start) {
    const end = from + buffer.length;
    if (buffer.length - start > maxLine) return { lines: [], end, atEnd: end >= size, skipLine: true, oversize: 1 };
    if (end >= size) return { lines: [], end: from + start, atEnd: true, skipLine: false, oversize: 0 };
    const want = Math.min(size - from, Math.max(buffer.length * 2, start + 1), start + maxLine + 1) - buffer.length;
    const more = reader.read(end, want);
    if (more.length < want) size = end + more.length;
    const newline = more.lastIndexOf(NEWLINE);
    if (newline >= 0) last = buffer.length + newline;
    buffer = Buffer.concat([buffer, more]);
  }
  return { ...splitLines(buffer, from, start, last + 1, maxLine), end: from + last + 1, atEnd: from + buffer.length >= size, skipLine: false };
}

/**
 * The first provisional window: the newest `bytes`, widened backwards (doubling, up to
 * `maxLine`, never before `from`) until it holds one complete line; it starts at the
 * first line start inside it. Null when no complete line fits.
 */
function tailWindow(reader: TranscriptReader, from: number, bytes: number, maxLine: number, midLine: boolean): LineRead | null {
  const { size } = reader;
  let start = Math.max(size - bytes, from);
  let buffer = reader.read(start, size - start);
  for (;;) {
    const atLineStart = start === from && !midLine;
    const lineStart = atLineStart ? 0 : buffer.indexOf(NEWLINE) + 1;   // 0 without a newline: no line starts here
    const last = buffer.lastIndexOf(NEWLINE);
    if ((atLineStart || lineStart > 0) && last >= lineStart) {
      return { ...splitLines(buffer, start, lineStart, last + 1, maxLine), end: start + last + 1, atEnd: true, skipLine: false };
    }
    if (start === from || size - start >= maxLine) return null;
    const next = Math.max(size - Math.min((size - start) * 2, maxLine), from);
    buffer = Buffer.concat([reader.read(next, start - next), buffer]);
    start = next;
  }
}

interface IngestState extends ClaudeFileState {
  agentId?: string | null;       // pinned at first read (ruling T5-c2); a late meta file never renames the agent
  hasMeta?: boolean;             // whether a subagent's meta file was present on the last read
  cwd?: string | null;           // first seen cwd, carried across chunks for session creation
  entrypoint?: string | null;    // first seen entrypoint, carried across chunks for session creation
  tail: { offset: number; state: IngestState } | null;
}

function parseState(text: string | null): IngestState | null {
  if (text === null) return null;
  try {
    const state: unknown = JSON.parse(text);
    return state !== null && typeof state === "object" && (state as IngestState).v === 1 ? (state as IngestState) : null;
  } catch {
    return null;
  }
}

function countSkip(state: ClaudeFileState, reason: string, n = 1): void {
  if (n > 0) state.skipped[reason] = (state.skipped[reason] ?? 0) + n;
}

// Step result fields only move forward: running never replaces anything, and unknown
// (a provisional close) never replaces a real outcome (rulings T2-c4 and T3-c6).
const RESULT_FIELDS = ["outcome", "ended_at", "duration_ms", "duration_source", "exit_code", "result_preview", "result_bytes"] as const;

function keepResult(stored: ToolStepRow | undefined, next: ToolStepRow): ToolStepRow {
  if (!stored) return next;
  const held = next.outcome === "running" ? stored.outcome !== "running"
    : next.outcome === "unknown" ? stored.outcome !== "running" && stored.outcome !== "unknown"
    : false;
  if (!held) return next;
  const kept = { ...next };
  for (const field of RESULT_FIELDS) (kept as Record<string, unknown>)[field] = stored[field];
  return kept;
}

const BACKFILL_META = JSON.stringify({ transcript_backfill: true });
const BACKFILL_GUARD = "CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.transcript_backfill') END = 'true'";

interface Lookups {
  call: Database.Statement;
  callOwner: Database.Statement;
  step: Database.Statement;
  turn: Database.Statement;
  turnUpdated: Database.Statement;
  deleted: Database.Statement;
  setParent: Database.Statement;
  widenSession: Database.Statement;
  widenAgent: Database.Statement;
  callBounds: Database.Statement;
  groupEof: Database.Statement;
}

const lookupStatements = new WeakMap<Database.Database, Lookups>();

function lookups(db: Database.Database): Lookups {
  let found = lookupStatements.get(db);
  if (!found) {
    found = {
      call: db.prepare("SELECT turn_id, preview, updated_at FROM model_calls WHERE machine_id = ? AND provider = 'anthropic' AND call_id = ?"),
      callOwner: db.prepare("SELECT session_id FROM model_calls WHERE machine_id = ? AND provider = 'anthropic' AND call_id = ?"),
      step: db.prepare("SELECT * FROM tool_steps WHERE machine_id = ? AND provider = 'anthropic' AND step_id = ?"),
      turn: db.prepare("SELECT 1 FROM turns WHERE machine_id = ? AND provider = 'anthropic' AND turn_id = ? AND session_id = ?"),
      turnUpdated: db.prepare("SELECT updated_at FROM turns WHERE machine_id = ? AND provider = 'anthropic' AND turn_id = ?"),
      deleted: db.prepare("SELECT deleted_at FROM sync_deletions WHERE machine_id = ? AND table_name = ? AND row_key = ?"),
      setParent: db.prepare("UPDATE agents SET parent_agent_id = @parent WHERE machine_id = @machineId AND id = @id AND parent_agent_id IS NOT @parent"),
      widenSession: db.prepare(`
        UPDATE sessions SET
          started_at = MIN(started_at, @first),
          ended_at = CASE WHEN ended_at IS NULL OR ended_at < @last THEN @last ELSE ended_at END,
          updated_at = @now
        WHERE machine_id = @machineId AND id = @id AND ${BACKFILL_GUARD}
          AND (started_at > @first OR ended_at IS NULL OR ended_at < @last)
      `),
      widenAgent: db.prepare(`
        UPDATE agents SET
          started_at = MIN(started_at, @first),
          ended_at = CASE WHEN ended_at IS NULL OR ended_at < @last THEN @last ELSE ended_at END
        WHERE machine_id = @machineId AND id = @id AND ${BACKFILL_GUARD}
          AND (started_at > @first OR ended_at IS NULL OR ended_at < @last)
      `),
      callBounds: db.prepare(`
        SELECT MIN(COALESCE(started_at, ended_at)) AS first_ts, MAX(ended_at) AS last_ts
        FROM model_calls WHERE machine_id = ? AND provider = 'anthropic' AND session_id = ?
      `),
      groupEof: db.prepare(`
        SELECT file_path, json_extract(state, '$.eof') AS eof
        FROM file_ingest
        WHERE provider = 'anthropic' AND (file_path = ? OR (file_path > ? AND file_path < ?))
      `),
    };
    lookupStatements.set(db, found);
  }
  return found;
}

interface Written {
  calls: number; steps: number; turns: number; changed: boolean;
  stepChildren: Array<{ agentId: string; childAgentId: string }>;
}

function ownsStep(stored: ToolStepRow | undefined, sessionId: string, agentId: string): stored is ToolStepRow {
  return stored !== undefined && stored.session_id === sessionId && stored.agent_id === agentId;
}

// A backwards clock (an NTP step) must not publish a version the hub already passed.
// Codex uses the same floor: max(now, stored + 1, tombstone + 1).
function tombstoneAt(look: Lookups, machineId: string, table: "model_calls" | "tool_steps" | "turns", id: string): number {
  const row = look.deleted.get(machineId, table, encodeDeletionKey(table, ["anthropic", id])) as { deleted_at: number } | undefined;
  return row?.deleted_at ?? -1;
}

function versionFloor(now: number, storedUpdatedAt: number | undefined, tombstoneDeletedAt: number): number {
  return Math.max(now, (storedUpdatedAt ?? -1) + 1, tombstoneDeletedAt + 1);
}

/**
 * Hands one parse's rows to the store, returning the model of the last call written (or null).
 * A provisional row is written only while the sequential read has not stored that id (no row,
 * or one with turn_id NULL).
 */
function writeParsed(
  out: ParseOutput, provisional: boolean, sessionId: string, agentId: string, target: ClaudeFileState, now: number,
  look: Lookups, written: Written,
): string | null {
  let lastModel: string | null = null;
  for (const call of out.calls) {
    const continued = out.continued.includes(call.call_id);
    const stored = look.call.get(LOCAL_MACHINE_ID, call.call_id) as { turn_id: string | null; preview: string | null; updated_at: number } | undefined;
    if (provisional && stored && stored.turn_id !== null) continue;
    let row = call;
    if (continued) {
      // This chunk's text follows what earlier chunks stored; an empty merge is NULL (ruling F3).
      const merged = [stored?.preview, call.preview].filter(Boolean).join("\n");
      row = { ...call, preview: merged ? toPreview(merged).preview : null };
    }
    row = { ...row, updated_at: versionFloor(now, stored?.updated_at, tombstoneAt(look, LOCAL_MACHINE_ID, "model_calls", call.call_id)) };
    written.calls++;
    lastModel = row.model;
    if (upsertModelCall(row)) written.changed = true;
  }
  const storedStep = (stepId: string) => look.step.get(LOCAL_MACHINE_ID, stepId) as ToolStepRow | undefined;
  for (const step of out.steps) {
    // Only an open or provisionally closed step can lose to what is stored.
    const stored = storedStep(step.step_id);
    if (provisional && stored && stored.turn_id !== null) continue;
    written.steps++;
    if (step.child_agent_id) written.stepChildren.push({ agentId: step.agent_id, childAgentId: step.child_agent_id });
    const kept = keepResult(provisional || step.outcome === "running" || step.outcome === "unknown" ? stored : undefined, step);
    const row = { ...kept, updated_at: versionFloor(now, stored?.updated_at, tombstoneAt(look, LOCAL_MACHINE_ID, "tool_steps", step.step_id)) };
    if (upsertToolStep(row)) written.changed = true;
  }
  for (const late of out.late) {
    const stored = storedStep(late.step_id);
    if (!ownsStep(stored, sessionId, agentId)) { countSkip(target, "orphan_result"); continue; }
    if (provisional && stored.turn_id !== null) continue;
    written.steps++;
    if (stored.child_agent_id) written.stepChildren.push({ agentId: stored.agent_id, childAgentId: stored.child_agent_id });
    const kept = keepResult(stored, applyStepResult(stored, late, now));
    const row = { ...kept, updated_at: versionFloor(now, stored.updated_at, tombstoneAt(look, LOCAL_MACHINE_ID, "tool_steps", late.step_id)) };
    if (upsertToolStep(row)) written.changed = true;
  }
  for (const turn of out.turns) {
    written.turns++;
    const stored = look.turnUpdated.get(LOCAL_MACHINE_ID, turn.turn_id) as { updated_at: number } | undefined;
    const row = { ...turn, updated_at: versionFloor(now, stored?.updated_at, tombstoneAt(look, LOCAL_MACHINE_ID, "turns", turn.turn_id)) };
    if (upsertTurn(row)) written.changed = true;
  }
  return lastModel;
}

// ── Sessions, agents and links (Task 6) ──────────────────────────────────────

function mainAgentDescription(project: string, entrypoint: string): string {
  const projectName = project || "unknown-project";
  const source = entrypoint === "claude-desktop" ? "Desktop" : entrypoint === "cli" ? "Terminal" : entrypoint || "Agent";
  return `${projectName} (${source})`;
}

/** Outermost-first subagent ancestors of `ref`, read from sibling meta files before the write transaction. */
function resolveAncestors(filePath: string, ref: ClaudeAgentRef, projectsDir: string): Array<{ file: string; ref: ClaudeAgentRef }> {
  const ancestors: Array<{ file: string; ref: ClaudeAgentRef }> = [];
  const seen = new Set<string>([filePath]);
  let next = ref.parentFile;
  while (next !== null && ancestors.length < MAX_PARENT_DEPTH && !seen.has(next)) {
    seen.add(next);
    const ancestor = resolveClaudeAgent(next, projectsDir);
    if (!ancestor || !ancestor.sidechain) break;
    ancestors.push({ file: next, ref: ancestor });
    next = ancestor.parentFile;
  }
  return ancestors.reverse();
}

function pinnedAgentId(filePath: string): string | null {
  const cursor = getFileIngest("anthropic", filePath);
  const id = cursor ? parseState(cursor.state)?.agentId : null;
  return typeof id === "string" && id.length > 0 ? id : null;
}

interface SubagentNode {
  id: string;
  parentId: string;
  linked: boolean;
  ref: ClaudeAgentRef;
  isSelf: boolean;
}

function buildSubagentNodes(ref: ClaudeAgentRef, pinnedId: string, rawAncestors: Array<{ file: string; ref: ClaudeAgentRef }>): SubagentNode[] {
  if (!ref.sidechain) return [];
  const nodes: SubagentNode[] = [];
  for (const item of rawAncestors) {
    const id = pinnedAgentId(item.file) ?? item.ref.agentId;
    const parentId = nodes.length === 0 ? ref.sessionId : nodes[nodes.length - 1].id;
    // If a meta file changed mid-read and left the outermost ancestor dangling, fall back to the session.
    const intact = nodes.length > 0 || item.ref.parentFile === null;
    nodes.push({ id, parentId, linked: intact && item.ref.linked, ref: item.ref, isSelf: false });
  }
  const parentId = nodes.length > 0 ? nodes[nodes.length - 1].id : ref.sessionId;
  const intact = ref.parentFile === null || nodes.length > 0;
  nodes.push({ id: pinnedId, parentId, linked: intact && ref.linked, ref, isSelf: true });
  return nodes;
}

function hasWritableRows(
  out: ParseOutput | null, provisional: boolean, sessionId: string, agentId: string, look: Lookups, shadowed?: ParseOutput | null,
): boolean {
  if (!out) return false;
  if (!provisional) {
    return out.calls.length > 0 || out.steps.length > 0 || out.turns.length > 0 ||
      out.late.some((l) => ownsStep(look.step.get(LOCAL_MACHINE_ID, l.step_id) as ToolStepRow | undefined, sessionId, agentId));
  }
  const seqCalls = shadowed?.calls.length ? new Set(shadowed.calls.map((c) => c.call_id)) : null;
  const seqSteps = shadowed?.steps.length ? new Set(shadowed.steps.map((s) => s.step_id)) : null;
  for (const call of out.calls) {
    if (seqCalls?.has(call.call_id)) continue;
    const stored = look.call.get(LOCAL_MACHINE_ID, call.call_id) as { turn_id: string | null } | undefined;
    if (!stored || stored.turn_id === null) return true;
  }
  for (const step of out.steps) {
    if (seqSteps?.has(step.step_id)) continue;
    const stored = look.step.get(LOCAL_MACHINE_ID, step.step_id) as ToolStepRow | undefined;
    if (!stored || stored.turn_id === null) return true;
  }
  for (const late of out.late) {
    if (seqSteps?.has(late.step_id)) continue;
    const stored = look.step.get(LOCAL_MACHINE_ID, late.step_id) as ToolStepRow | undefined;
    if (ownsStep(stored, sessionId, agentId) && stored.turn_id === null) return true;
  }
  return false;
}

function resolveBounds(
  state: IngestState, provHasRows: boolean, sessionId: string,
  incomingCalls: readonly { started_at: number | null; ended_at: number }[],
  now: number, look: Lookups,
): { firstTs: number; lastTs: number } {
  let first: number | null = state.firstTs;
  let last: number | null = state.lastTs;
  const tail = state.tail?.state;
  if (tail && (provHasRows || first === null)) {
    if (tail.firstTs !== null) first = first === null ? tail.firstTs : Math.min(first, tail.firstTs);
    if (tail.lastTs !== null) last = last === null ? tail.lastTs : Math.max(last, tail.lastTs);
  }
  if (first === null || last === null) {
    // Ruling F4 fallback: first stored call time (or incoming call time), then now.
    const stored = look.callBounds.get(LOCAL_MACHINE_ID, sessionId) as { first_ts: number | null; last_ts: number | null } | undefined;
    let callFirst = stored?.first_ts ?? null;
    let callLast = stored?.last_ts ?? null;
    for (const c of incomingCalls) {
      const start = c.started_at ?? c.ended_at;
      callFirst = callFirst === null ? start : Math.min(callFirst, start);
      callLast = callLast === null ? c.ended_at : Math.max(callLast, c.ended_at);
    }
    first ??= callFirst ?? now;
    last ??= callLast ?? first;
  }
  return { firstTs: first, lastTs: Math.max(first, last) };
}

function linkSubagent(childId: string, sessionId: string, parentId: string, look: Lookups): boolean {
  if (childId === parentId) return false;
  let changed = setAgentLink(childId, {
    launch_method: "agent_tool",
    link_quality: "exact",
    link_parent_session_id: sessionId,
    link_parent_agent_id: parentId,
  }, LOCAL_MACHINE_ID);
  if (look.setParent.run({ parent: parentId, machineId: LOCAL_MACHINE_ID, id: childId }).changes > 0) changed = true;
  return changed;
}

function ensureSubagentNodes(
  nodes: readonly SubagentNode[], sessionId: string, firstTs: number, lastTs: number,
  look: Lookups, written: Written,
): boolean {
  let selfExisted = true;
  for (const node of nodes) {
    const existed = Boolean(getAgent(node.id, LOCAL_MACHINE_ID));
    if (node.isSelf) selfExisted = existed;
    if (!existed) {
      createAgent({
        id: node.id,
        session_id: sessionId,
        parent_agent_id: node.parentId,
        type: "subagent",
        subagent_type: node.ref.agentType,
        description: node.ref.description,
        status: "completed",
        current_tool: null,
        started_at: firstTs,
        ended_at: lastTs,
        metadata: BACKFILL_META,
      }, LOCAL_MACHINE_ID);
      written.changed = true;
    }
    if (node.ref.transcriptAgentId !== null) {
      if (setAgentFields(node.id, { transcript_agent_id: node.ref.transcriptAgentId }, LOCAL_MACHINE_ID)) {
        written.changed = true;
      }
    }
    if (node.linked && linkSubagent(node.id, sessionId, node.parentId, look)) written.changed = true;
  }
  return selfExisted;
}

// ── Session totals checkpoint (Task 7) ───────────────────────────────────────

function sessionComplete(mainFile: string, files: readonly string[], look: Lookups): boolean {
  if (files.length === 0) return false;
  const folder = mainFile.replace(/\.jsonl$/, "");
  const rows = look.groupEof.all(mainFile, `${folder}/`, `${folder}0`) as Array<{ file_path: string; eof: number | null }>;
  const eofByPath = new Map(rows.map((r) => [r.file_path, r.eof]));
  return files.every((path) => eofByPath.get(path) === 1);
}

// ── Retention gate (Task 9) ──────────────────────────────────────────────────

const FIRST_TIMESTAMP_BYTES = 65_536;
const TIMESTAMP_RE = /"timestamp"\s*:\s*"([^"]+)"/;

function parseFirstTimestamp(bytes: Buffer): number | null {
  const match = TIMESTAMP_RE.exec(bytes.toString("utf8"));
  if (!match) return null;
  const ms = Date.parse(match[1]);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** Date.parse of the first "timestamp" in the first 64 KiB of the main transcript, or this file if there is no main. */
function readSessionBegan(ref: ClaudeAgentRef, reader: TranscriptReader): number | null {
  const fromSelf = () => (reader.size > 0 ? parseFirstTimestamp(reader.read(0, Math.min(reader.size, FIRST_TIMESTAMP_BYTES))) : null);
  if (!ref.sidechain) return fromSelf();
  let mainFd: number | null = null;
  try {
    mainFd = openSync(ref.mainFile, OPEN_FLAGS);
    const stat = fstatSync(mainFd);
    if (!stat.isFile()) return fromSelf();
    if (stat.size <= 0) return null;
    const mainReader = new TranscriptReader(mainFd, stat.size);
    const bytes = mainReader.read(0, Math.min(stat.size, FIRST_TIMESTAMP_BYTES));
    reader.bytesRead += mainReader.bytesRead;
    return parseFirstTimestamp(bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fromSelf();
    return null;
  } finally {
    if (mainFd !== null) {
      try { closeSync(mainFd); } catch { /* already closed: nothing to release */ }
    }
  }
}

/** Drops history before `since` (or everything when `since === Infinity`), counting dropped calls. */
function filterRetention(
  out: ParseOutput, since: number, sessionId: string, agentId: string,
  target: ClaudeFileState, look: Lookups,
): ParseOutput {
  if (since === Infinity) {
    countSkip(target, "retention_skipped", out.calls.length);
    return { ...out, calls: [], continued: [], steps: [], late: [], turns: [] };
  }
  const calls = out.calls.filter((c) => c.ended_at >= since);
  countSkip(target, "retention_skipped", out.calls.length - calls.length);
  const keptCallIds = calls.length === out.calls.length ? null : new Set(calls.map((c) => c.call_id));
  const continued = keptCallIds ? out.continued.filter((id) => keptCallIds.has(id)) : out.continued;
  const steps = out.steps.filter((s) => (s.started_at ?? s.ended_at ?? -Infinity) >= since);
  const late = out.late.filter((l) => {
    if (l.ended_at !== null) return l.ended_at >= since;
    return ownsStep(look.step.get(LOCAL_MACHINE_ID, l.step_id) as ToolStepRow | undefined, sessionId, agentId);
  });
  const activeTurns = new Set<string>();
  for (const c of calls) if (c.turn_id !== null) activeTurns.add(c.turn_id);
  for (const s of steps) if (s.turn_id !== null) activeTurns.add(s.turn_id);
  for (const l of late) {
    const stored = look.step.get(LOCAL_MACHINE_ID, l.step_id) as ToolStepRow | undefined;
    if (ownsStep(stored, sessionId, agentId) && stored.turn_id !== null) activeTurns.add(stored.turn_id);
  }
  const turns = out.turns.filter((t) =>
    t.started_at >= since || activeTurns.has(t.turn_id) ||
    Boolean(look.turn.get(LOCAL_MACHINE_ID, t.turn_id, sessionId)),
  );
  return { ...out, calls, continued, steps, late, turns };
}

/** Session/agent bounds when retention applies: earliest remaining call/step time, never `state.firstTs`. */
function resolveRetainedBounds(
  sequential: ParseOutput | null, provisional: ParseOutput | null, provHasRows: boolean,
  since: number, existingSession: { started_at: number; ended_at: number | null } | null, now: number,
): { firstTs: number; lastTs: number } {
  const outputs: ParseOutput[] = [];
  if (sequential) outputs.push(sequential);
  if (provisional && provHasRows) outputs.push(provisional);

  let first: number | null = null;
  let last: number | null = null;
  for (const out of outputs) {
    for (const call of out.calls) {
      const start = call.started_at ?? call.ended_at;
      first = first === null ? start : Math.min(first, start);
      last = last === null ? call.ended_at : Math.max(last, call.ended_at);
    }
    for (const step of out.steps) {
      const start = step.started_at ?? step.ended_at;
      const end = step.ended_at ?? step.started_at;
      if (start !== null) first = first === null ? start : Math.min(first, start);
      if (end !== null) last = last === null ? end : Math.max(last, end);
    }
  }
  if (first === null) {
    for (const out of outputs) {
      for (const late of out.late) {
        if (late.ended_at !== null) {
          first = first === null ? late.ended_at : Math.min(first, late.ended_at);
          last = last === null ? late.ended_at : Math.max(last, late.ended_at);
        }
      }
      for (const turn of out.turns) {
        const start = Math.max(turn.started_at, since);
        const end = Math.max(turn.ended_at ?? turn.started_at, start);
        first = first === null ? start : Math.min(first, start);
        last = last === null ? end : Math.max(last, end);
      }
    }
  } else {
    for (const out of outputs) {
      for (const late of out.late) {
        if (late.ended_at !== null) last = last === null ? late.ended_at : Math.max(last, late.ended_at);
      }
      for (const turn of out.turns) {
        const end = turn.ended_at ?? turn.started_at;
        last = last === null ? end : Math.max(last, end);
      }
    }
  }
  first ??= existingSession?.started_at ?? now;
  last ??= existingSession?.ended_at ?? first;
  return { firstTs: first, lastTs: Math.max(first, last) };
}

/** Reads one transcript from its file_ingest cursor and stores what it finds. Never throws. */
export function ingestClaudeFile(filePath: string, opts: IngestOptions): IngestResult {
  const ref = resolveClaudeAgent(filePath, opts.projectsDir);
  const idle = { bytesRead: 0, remaining: 0, progressed: false, calls: 0, steps: 0, turns: 0, sessionId: ref?.sessionId ?? null };
  if (ref === null) return { ...idle, status: "missing" };
  const now = opts.now ?? Date.now();
  let fd: number | null = null;
  let reader: TranscriptReader | null = null;
  try {
    const cursor = getFileIngest("anthropic", filePath);
    try {
      fd = openSync(filePath, OPEN_FLAGS);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (cursor && cursor.status !== "missing") upsertFileIngest({ ...cursor, status: "missing", last_seen_at: now });
      return { ...idle, status: "missing" };
    }
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular transcript file");
    const size = stat.size;
    const mtime = Math.floor(stat.mtimeMs);
    const ino = String(stat.ino);
    reader = new TranscriptReader(fd, size);

    // Waiting: the agent id is decided at the first read, so a new subagent file waits briefly for its meta.
    const age = now - mtime;
    if (!cursor && ref.sidechain && !ref.hasMeta && age >= 0 && age < META_GRACE_MS) return { ...idle, status: "waiting" };

    // Unchanged (the inode is not compared, so a mount that renumbers inodes replays nothing).
    const prev = cursor ? parseState(cursor.state) : null;
    const metaArrived = ref.sidechain && ref.hasMeta && prev !== null && prev.hasMeta === false;
    const liveStatus = (remaining: number): FileIngestRow["status"] =>
      remaining > 0 || now - mtime < LIVE_WINDOW_MS ? "active" : "done";
    if (cursor && prev?.eof && cursor.file_size === size && cursor.mtime_ms === mtime && !metaArrived) {
      const status = liveStatus(0);
      if (cursor.status !== status) upsertFileIngest({ ...cursor, status, last_seen_at: now });
      return { ...idle, status: "unchanged" };
    }

    // Pin the agent id at first read so a late meta file never splits a subagent across two ids (ruling T5-c2).
    const pinnedId = typeof prev?.agentId === "string" && prev.agentId.length > 0 ? prev.agentId : ref.agentId;

    // Replay or append. Claude Code only appends; anything else read here starts again at byte 0.
    const headLength = (n: number) => Math.min(n, FINGERPRINT_BYTES);
    const append = cursor !== null && prev !== null && size >= cursor.byte_offset && prev.ino === ino &&
      reader.holds(prev.head, () => 0) &&
      reader.holds(prev.mark, (n) => (n === headLength(cursor.byte_offset) ? cursor.byte_offset - n : -1));
    const startOffset = append ? cursor.byte_offset : 0;
    const maxLine = opts.maxLineBytes ?? MAX_LINE_BYTES;
    const slice = opts.maxBytes ?? MAX_LINE_BYTES;
    const db = getDb();
    const look = lookups(db);
    const owns = (callId: string): boolean => {
      const owner = look.callOwner.get(LOCAL_MACHINE_ID, callId) as { session_id: string } | undefined;
      return !owner || owner.session_id === ref.sessionId;
    };
    const ctx: ClaudeFileCtx = {
      sessionId: ref.sessionId, agentId: pinnedId, sidechain: ref.sidechain,
      relPath: relative(opts.projectsDir, filePath), cutoverAt: opts.cutoverAt, previewSince: now - PREVIEW_WINDOW_MS, now,
      owns,
    };

    // Sequential read. `state` is always a new object: the stored cursor is never changed in place.
    // A replay keeps `seen` so re-reading from byte 0 (in any number of slices) still knows what was history.
    const begin: IngestState = append ? prev : (newClaudeState() as IngestState);
    let state: IngestState = { ...begin, skipped: { ...begin.skipped } };
    if (!append && prev && typeof prev.seen === "number" && Number.isFinite(prev.seen)) state.seen = prev.seen;
    let offset = startOffset;
    let sequential: ParseOutput | null = null;
    let remaining = size - offset;
    if (slice > 0) {
      const read = readLines(reader, offset, slice, maxLine, state.skipLine);
      state.skipLine = read.skipLine;
      countSkip(state, "oversize_line", read.oversize);
      sequential = parseClaudeLines(read.lines, state, ctx);
      state = sequential.state as IngestState;
      state.cwd ??= sequential.info.cwd;
      state.entrypoint ??= sequential.info.entrypoint;
      offset = read.end;
      remaining = read.atEnd ? 0 : size - offset;
    }
    state.agentId = pinnedId;
    state.hasMeta = ref.hasMeta;
    state.eof = remaining === 0;
    state.ino = ino;
    if (!(append && prev.head?.startsWith(`${headLength(size)}:`))) state.head = reader.fingerprint(0, headLength(size));
    if (!(append && offset === startOffset)) state.mark = reader.fingerprint(offset - headLength(offset), headLength(offset));

    // Provisional tail: the newest rows of a long unread file, rewritten later by the sequential read.
    if (state.tail && (remaining === 0 || offset >= state.tail.offset)) state.tail = null;
    let provisional: ParseOutput | null = null;
    const tailBytes = opts.tailBytes ?? 0;
    if (tailBytes > 0 && remaining > 0) {
      const read = state.tail
        ? readLines(reader, state.tail.offset, tailBytes, maxLine, state.tail.state.skipLine)
        : tailWindow(reader, offset, tailBytes, maxLine, state.skipLine);
      if (read) {
        const from: IngestState = state.tail?.state ?? (newClaudeState() as IngestState);
        const input: IngestState = { ...from, skipLine: read.skipLine, skipped: { ...from.skipped } };
        countSkip(input, "oversize_line", read.oversize);
        provisional = parseClaudeLines(read.lines, input, { ...ctx, provisional: true });
        const tailState = provisional.state as IngestState;
        tailState.cwd ??= provisional.info.cwd;
        tailState.entrypoint ??= provisional.info.entrypoint;
        state.tail = { offset: read.end, state: tailState };
      }
    }

    // Read ancestor meta files, session start timestamp (for retention) and group listing before opening the write transaction.
    const rawAncestors = ref.sidechain ? resolveAncestors(filePath, ref, opts.projectsDir) : [];
    const retentionFloor = typeof opts.retentionFloor === "number" && Number.isFinite(opts.retentionFloor) ? opts.retentionFloor : null;
    const began = retentionFloor !== null ? readSessionBegan(ref, reader) : null;
    const seqFinished = sequential !== null && state.eof && (!append || offset !== startOffset || !prev?.eof);
    const groupFiles = seqFinished ? sessionGroupFiles(ref.mainFile) : null;

    // Write: retention gate, session/agents, rows, links and cursor in one transaction.
    const written: Written = { calls: 0, steps: 0, turns: 0, changed: false, stepChildren: [] };
    db.transaction(() => {
      const existingSession = getSession(ref.sessionId, LOCAL_MACHINE_ID) ?? null;
      const since = retentionFloor !== null && began !== null && began < retentionFloor
        ? (existingSession ? existingSession.started_at
          : typeof state.seen === "number" && Number.isFinite(state.seen) ? state.seen + 1
          : Infinity)
        : null;
      // Ruling F1: every sequential read that reaches EOF updates `seen`, after `since` is computed.
      if (state.eof) state.seen = state.lastTs;

      const seqOut = sequential && since !== null
        ? filterRetention(sequential, since, ref.sessionId, pinnedId, state, look)
        : sequential;
      const provOut = provisional && state.tail && since !== null
        ? filterRetention(provisional, since, ref.sessionId, pinnedId, state.tail.state, look)
        : provisional;

      const seqHasRows = hasWritableRows(seqOut, false, ref.sessionId, pinnedId, look);
      const provHasRows = hasWritableRows(provOut, true, ref.sessionId, pinnedId, look, seqOut);
      const hasRows = seqHasRows || provHasRows;
      const nodes = hasRows || metaArrived ? buildSubagentNodes(ref, pinnedId, rawAncestors) : [];
      let thisAgentExisted = true;

      if (hasRows) {
        const { firstTs, lastTs } = since !== null
          ? resolveRetainedBounds(seqOut, provOut, provHasRows, since, existingSession, now)
          : resolveBounds(state, provHasRows, ref.sessionId,
              [...(seqOut?.calls ?? []), ...(provHasRows ? (provOut?.calls ?? []) : [])], now, look);
        const cwd = state.cwd ?? state.tail?.state.cwd ?? null;
        const rawEntrypoint = state.entrypoint ?? state.tail?.state.entrypoint ?? null;
        const project = (cwd ? basename(cwd) : "") || "unknown-project";
        const entrypoint = rawEntrypoint ?? "cli";

        // Session.
        if (!existingSession) {
          createSession({
            id: ref.sessionId,
            status: "completed",
            project,
            cwd: cwd ?? "",
            entrypoint,
            started_at: firstTs,
            ended_at: lastTs,
            metadata: BACKFILL_META,
          }, "anthropic");
          written.changed = true;
        }

        // Main agent, then outermost ancestors first, then this file's agent.
        const mainExisted = Boolean(getAgent(ref.sessionId, LOCAL_MACHINE_ID));
        if (!ref.sidechain) thisAgentExisted = mainExisted;
        if (!mainExisted) {
          createAgent({
            id: ref.sessionId,
            session_id: ref.sessionId,
            parent_agent_id: null,
            type: "main",
            subagent_type: null,
            description: mainAgentDescription(
              cwd ? project : (existingSession?.project || project),
              rawEntrypoint ?? (existingSession?.entrypoint || entrypoint),
            ),
            status: "completed",
            current_tool: null,
            started_at: firstTs,
            ended_at: lastTs,
            metadata: BACKFILL_META,
          }, LOCAL_MACHINE_ID);
          written.changed = true;
        }
        if (ref.sidechain) thisAgentExisted = ensureSubagentNodes(nodes, ref.sessionId, firstTs, lastTs, look, written);

        // Dates: widen only rows this reader created (metadata holds "transcript_backfill":true).
        if (look.widenSession.run({ first: firstTs, last: lastTs, now, machineId: LOCAL_MACHINE_ID, id: ref.sessionId }).changes > 0) {
          written.changed = true;
        }
        if (look.widenAgent.run({ first: firstTs, last: lastTs, machineId: LOCAL_MACHINE_ID, id: pinnedId }).changes > 0) {
          written.changed = true;
        }
      } else if (metaArrived) {
        const existingSelf = getAgent(pinnedId, LOCAL_MACHINE_ID);
        if (existingSelf) {
          ensureSubagentNodes(nodes, ref.sessionId, existingSelf.started_at, existingSelf.ended_at ?? existingSelf.started_at, look, written);
        }
      }

      const seqLastModel = seqOut ? writeParsed(seqOut, false, ref.sessionId, pinnedId, state, now, look, written) : null;
      const provLastModel = provOut && state.tail ? writeParsed(provOut, true, ref.sessionId, pinnedId, state.tail.state, now, look, written) : null;

      // Parent's step as evidence: move any existing child agent under the step's agent.
      if (written.stepChildren.length > 0) {
        const forbidden = new Set<string>([ref.sessionId, pinnedId, ...nodes.map((n) => n.id)]);
        for (const { agentId: stepAgentId, childAgentId } of written.stepChildren) {
          if (forbidden.has(childAgentId)) continue;
          const child = getAgent(childAgentId, LOCAL_MACHINE_ID);
          if (child && child.session_id === ref.sessionId && getAgent(stepAgentId, LOCAL_MACHINE_ID)) {
            if (linkSubagent(childAgentId, ref.sessionId, stepAgentId, look)) written.changed = true;
          }
        }
      }

      // Model: update agents.model when the last call's model differs from the cursor's.
      if (hasRows) {
        const prevSeqModel = state.model;
        if (seqLastModel !== null) state.model = seqLastModel;
        const prevTailModel = state.tail?.state.model ?? null;
        if (provLastModel !== null && state.tail) state.tail.state.model = provLastModel;
        const nextModel = provLastModel ?? seqLastModel ?? (!thisAgentExisted ? state.model : null);
        const modelChanged = provLastModel !== null ? (provLastModel !== prevTailModel || !thisAgentExisted)
          : seqLastModel !== null ? (seqLastModel !== prevSeqModel || !thisAgentExisted)
          : (!thisAgentExisted && state.model !== null);
        if (nextModel !== null && modelChanged && setAgentFields(pinnedId, { model: nextModel }, LOCAL_MACHINE_ID)) {
          written.changed = true;
        }
      }

      const row: FileIngestRow = {
        provider: "anthropic", file_path: filePath, byte_offset: offset, file_size: size, mtime_ms: mtime,
        state: JSON.stringify(state), last_seen_at: now, status: liveStatus(remaining),
      };
      if (!cursor || cursor.byte_offset !== row.byte_offset || cursor.file_size !== row.file_size ||
          cursor.mtime_ms !== row.mtime_ms || cursor.state !== row.state || cursor.status !== row.status) {
        upsertFileIngest(row);
      }

      if (groupFiles && sessionComplete(ref.mainFile, groupFiles, look)) {
        deriveTokenUsage(ref.sessionId, "anthropic");
      }
    }).immediate();

    return {
      status: "ok", bytesRead: reader.bytesRead, remaining,
      progressed: written.changed || offset !== (cursor?.byte_offset ?? 0) || (state.tail?.offset ?? null) !== (prev?.tail?.offset ?? null),
      calls: written.calls, steps: written.steps, turns: written.turns, sessionId: ref.sessionId,
    };
  } catch {
    return { ...idle, status: "error", bytesRead: reader?.bytesRead ?? 0 };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* already closed: nothing to release */ }
    }
  }
}

// ── Hook-first steps (Task 13) ───────────────────────────────────────────────
// A verified Claude hook writes the tool_steps row at the tool_use id before the
// transcript is read. keepResult then holds that finish when a later transcript
// step is still running, and a transcript result replaces it.

export interface HookStepEvent {
  kind: "start" | "end";
  stepId: string;
  sessionId: string;
  agentId: string;
  toolName: string;
  at: number;
  content: string | null;
  filesAffected: string | null;
  childAgentId: string | null;
  skill: string | null; // written by a start only
  outcome?: "ok" | "error" | "cancelled";
}

/** Preview text for a hook step. Empty text is NULL, never "". */
function hookPreview(content: string | null): { preview: string | null; bytes: number | null } {
  const got = toPreview(content);
  return got.preview ? got : { preview: null, bytes: null };
}

/**
 * Insert a running step, or finish one that is still running.
 * Returns false when nothing is written. `e.at` is the activity time; `updated_at` is the wall clock,
 * floored above the stored row and any tombstone so a backwards clock cannot look stale to the hub.
 */
export function recordHookStep(e: HookStepEvent, machineId = LOCAL_MACHINE_ID, nowMs = Date.now()): boolean {
  const look = lookups(getDb());
  const stored = look.step.get(machineId, e.stepId) as ToolStepRow | undefined;
  const updated_at = versionFloor(nowMs, stored?.updated_at, tombstoneAt(look, machineId, "tool_steps", e.stepId));
  if (e.kind === "start") {
    if (stored) return false;
    const input = hookPreview(e.content);
    return upsertToolStep({
      provider: "anthropic", step_id: e.stepId, session_id: e.sessionId, agent_id: e.agentId,
      call_id: null, turn_id: null, tool_name: e.toolName, mcp_server: mcpServerOf(e.toolName),
      skill: e.skill, child_agent_id: e.childAgentId, started_at: e.at, ended_at: null,
      duration_ms: null, duration_source: null, outcome: "running", exit_code: null,
      input_preview: input.preview, result_preview: null, input_bytes: input.bytes, result_bytes: null,
      files_affected: e.filesAffected, source_ref: null, origin: "live", updated_at,
    }, machineId);
  }
  if (!stored || stored.outcome !== "running") return false;
  const result = hookPreview(e.content);
  // NULL without a start. A negative or non-integer gap is also NULL: duration_ms must stay wire-valid.
  const span = stored.started_at === null ? null : e.at - stored.started_at;
  const duration_ms = span !== null && Number.isSafeInteger(span) && span >= 0 ? span : null;
  return upsertToolStep({
    ...stored,
    ended_at: e.at, duration_ms, duration_source: "hook", outcome: e.outcome ?? "ok",
    result_preview: result.preview, result_bytes: result.bytes, updated_at,
  }, machineId);
}
