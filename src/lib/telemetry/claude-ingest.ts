import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type Database from "better-sqlite3";
import { getDb } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import {
  applyStepResult, newClaudeState, parseClaudeLines,
  type ClaudeFileCtx, type ClaudeFileState, type ParseOutput, type RawLine,
} from "@/lib/telemetry/claude-calls";
import { maskSecrets, toPreview } from "@/lib/telemetry/redact";
import { getFileIngest, upsertFileIngest, upsertModelCall, upsertToolStep, upsertTurn } from "@/lib/telemetry/store";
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

function parseState(text: string | null): ClaudeFileState | null {
  if (text === null) return null;
  try {
    const state: unknown = JSON.parse(text);
    return state !== null && typeof state === "object" && (state as ClaudeFileState).v === 1 ? (state as ClaudeFileState) : null;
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

const lookupStatements = new WeakMap<Database.Database, { call: Database.Statement; step: Database.Statement }>();

function lookups(db: Database.Database) {
  let found = lookupStatements.get(db);
  if (!found) {
    found = {
      call: db.prepare("SELECT turn_id, preview FROM model_calls WHERE machine_id = ? AND provider = 'anthropic' AND call_id = ?"),
      step: db.prepare("SELECT * FROM tool_steps WHERE machine_id = ? AND provider = 'anthropic' AND step_id = ?"),
    };
    lookupStatements.set(db, found);
  }
  return found;
}

interface Written { calls: number; steps: number; turns: number; changed: boolean }

/**
 * Hands one parse's rows to the store. A provisional row is written only while the
 * sequential read has not stored that id (no row, or one with turn_id NULL).
 */
function writeParsed(out: ParseOutput, provisional: boolean, target: ClaudeFileState, now: number, written: Written): void {
  const look = lookups(getDb());
  for (const call of out.calls) {
    const continued = out.continued.includes(call.call_id);
    const stored = provisional || continued
      ? look.call.get(LOCAL_MACHINE_ID, call.call_id) as { turn_id: string | null; preview: string | null } | undefined
      : undefined;
    if (provisional && stored && stored.turn_id !== null) continue;
    let row = call;
    if (continued) {
      // This chunk's text follows what earlier chunks stored; an empty merge is NULL (ruling F3).
      const merged = [stored?.preview, call.preview].filter(Boolean).join("\n");
      row = { ...call, preview: merged ? toPreview(merged).preview : null };
    }
    written.calls++;
    if (upsertModelCall(row)) written.changed = true;
  }
  const storedStep = (stepId: string) => look.step.get(LOCAL_MACHINE_ID, stepId) as ToolStepRow | undefined;
  for (const step of out.steps) {
    // Only an open or provisionally closed step can lose to what is stored.
    const stored = provisional || step.outcome === "running" || step.outcome === "unknown" ? storedStep(step.step_id) : undefined;
    if (provisional && stored && stored.turn_id !== null) continue;
    written.steps++;
    if (upsertToolStep(keepResult(stored, step))) written.changed = true;
  }
  for (const late of out.late) {
    const stored = storedStep(late.step_id);
    if (!stored) { countSkip(target, "orphan_result"); continue; }
    if (provisional && stored.turn_id !== null) continue;
    written.steps++;
    if (upsertToolStep(keepResult(stored, applyStepResult(stored, late, now)))) written.changed = true;
  }
  for (const turn of out.turns) {
    written.turns++;
    if (upsertTurn(turn)) written.changed = true;
  }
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
    const liveStatus = (remaining: number): FileIngestRow["status"] =>
      remaining > 0 || now - mtime < LIVE_WINDOW_MS ? "active" : "done";
    if (cursor && prev?.eof && cursor.file_size === size && cursor.mtime_ms === mtime) {
      const status = liveStatus(0);
      if (cursor.status !== status) upsertFileIngest({ ...cursor, status, last_seen_at: now });
      return { ...idle, status: "unchanged" };
    }

    // Replay or append. Claude Code only appends; anything else read here starts again at byte 0.
    const headLength = (n: number) => Math.min(n, FINGERPRINT_BYTES);
    const append = cursor !== null && prev !== null && size >= cursor.byte_offset && prev.ino === ino &&
      reader.holds(prev.head, () => 0) &&
      reader.holds(prev.mark, (n) => (n === headLength(cursor.byte_offset) ? cursor.byte_offset - n : -1));
    const startOffset = append ? cursor.byte_offset : 0;
    const maxLine = opts.maxLineBytes ?? MAX_LINE_BYTES;
    const slice = opts.maxBytes ?? MAX_LINE_BYTES;
    const ctx: ClaudeFileCtx = {
      sessionId: ref.sessionId, agentId: ref.agentId, sidechain: ref.sidechain,
      relPath: relative(opts.projectsDir, filePath), cutoverAt: opts.cutoverAt, previewSince: now - PREVIEW_WINDOW_MS, now,
    };

    // Sequential read. `state` is always a new object: the stored cursor is never changed in place.
    const begin = append ? prev : newClaudeState();
    let state: ClaudeFileState = { ...begin, skipped: { ...begin.skipped } };
    let offset = startOffset;
    let sequential: ParseOutput | null = null;
    let remaining = size - offset;
    if (slice > 0) {
      const read = readLines(reader, offset, slice, maxLine, state.skipLine);
      state.skipLine = read.skipLine;
      countSkip(state, "oversize_line", read.oversize);
      sequential = parseClaudeLines(read.lines, state, ctx);
      state = sequential.state;
      offset = read.end;
      remaining = read.atEnd ? 0 : size - offset;
      if (remaining === 0) state.seen = state.lastTs;     // ruling F1: every sequential read that reaches the end
    }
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
        const from = state.tail?.state ?? newClaudeState();
        const input: ClaudeFileState = { ...from, skipLine: read.skipLine, skipped: { ...from.skipped } };
        countSkip(input, "oversize_line", read.oversize);
        provisional = parseClaudeLines(read.lines, input, { ...ctx, provisional: true });
        state.tail = { offset: read.end, state: provisional.state };
      }
    }

    // Write: rows and cursor in one transaction.
    const written: Written = { calls: 0, steps: 0, turns: 0, changed: false };
    getDb().transaction(() => {
      if (sequential) writeParsed(sequential, false, state, now, written);
      if (provisional && state.tail) writeParsed(provisional, true, state.tail.state, now, written);
      const row: FileIngestRow = {
        provider: "anthropic", file_path: filePath, byte_offset: offset, file_size: size, mtime_ms: mtime,
        state: JSON.stringify(state), last_seen_at: now, status: liveStatus(remaining),
      };
      if (!cursor || cursor.byte_offset !== row.byte_offset || cursor.file_size !== row.file_size ||
          cursor.mtime_ms !== row.mtime_ms || cursor.state !== row.state || cursor.status !== row.status) {
        upsertFileIngest(row);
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
