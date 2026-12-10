// Full masked reply text, read on demand from the source file a call's `source_ref` names.
//
// Only the machine that wrote a call can read its source, and only through the opt-in
// private-ingress overlay (docker-compose.full-text.yml): its loopback proxy listener sets
// X-Tracker-Local-View, and TELEMETRY_PRIVATE_INGRESS=1 tells this server to trust it. Every
// other request, a synced call from another machine, and every Antigravity call get the
// unavailable envelope before any file is touched. The text is re-associated with the call
// by each provider's own writer rules (exported from its module) and masked before it leaves.

import { constants } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";
import { listMachines } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { sessionRoot } from "@/lib/monitor/grok-live";
import { CompleteLines, frameEnds } from "@/lib/providers/codex-ingest";
import { ownsCodexRecord, readCodexLines } from "@/lib/providers/codex-rollout";
import { codexHome } from "@/lib/providers/codex-watcher";
import type { DbProvider, ModelCallRow, SourceRef } from "@/types";
import {
  CLAUDE_REPLY_SEPARATOR, claudeProjectsRoot, claudeReplyText, isCopiedClaudeRow, isForeignClaudeRow, opensClaudeTurn,
} from "./claude-calls";
import { resolveClaudeAgent } from "./claude-ingest";
import { codexReplyCandidate, codexReplyText, resetReplyTurn, selectCodexReply, type ReplyCandidate } from "./codex-calls";
import { grokReplyChunk, grokUpdateLine, tokenCounts, tokenKey } from "./grok-calls";
import { maskSecrets } from "./redact";
import type { CallDetail } from "./tree";

export type FullText = { available: true; text: string } | { available: false; machine_label: string };

/** Set only by the overlay's loopback proxy listener; stripped from every request on the shared one. */
export const LOCAL_VIEW_HEADER = "x-tracker-local-view";

/**
 * Whether a request came through the overlay's loopback listener. Without the server-only
 * switch TELEMETRY_PRIVATE_INGRESS=1 (set by the overlay alone) the header is ignored, so the
 * default deployment, whose port is published on every interface, never serves full text.
 */
export function isTrustedLocalIngress(headers: Headers): boolean {
  return process.env.TELEMETRY_PRIVATE_INGRESS === "1" && headers.get(LOCAL_VIEW_HEADER) === "1";
}

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const READ_SIZE = 64 * 1024;
/** Bytes a single read may scan (decompressed for archives) before it gives up. */
const MAX_SCAN_BYTES = 256 * 1024 * 1024;

class ScanLimitError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);

function parseObj(text: string): Obj | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObj(value) ? value : null;
  } catch {
    return null;
  }
}

function machineLabel(machineId: string): string {
  return listMachines().find(machine => machine.id === machineId)?.label || machineId;
}

function parseRef(raw: string | null): SourceRef | null {
  const ref = raw === null ? null : parseObj(raw);
  if (!ref || typeof ref.path !== "string" || ref.path === "") return null;
  const { offset, line } = ref;
  if (!Number.isSafeInteger(offset) || (offset as number) < 0 || !Number.isSafeInteger(line) || (line as number) < 1) return null;
  return { path: ref.path, offset: offset as number, line: line as number };
}

const sameRef = (a: SourceRef, b: SourceRef) => a.path === b.path && a.offset === b.offset && a.line === b.line;

/**
 * Opens `rel` under `root` only when it matches `shape`, has no `.`/`..`/empty segment, its
 * canonical path is exactly root's canonical path plus `rel` (no symlink anywhere below the
 * root), and the opened handle is the regular file that path names.
 */
async function openUnder(root: string, rel: string, shape: RegExp): Promise<FileHandle | null> {
  if (rel.includes("\0") || isAbsolute(rel) || rel.split("/").some(part => part === "" || part === "." || part === "..")
    || !shape.test(rel)) return null;
  let full: string;
  try {
    full = join(await realpath(root), rel);
    if (await realpath(full) !== full) return null;
  } catch {
    return null;
  }
  let handle: FileHandle;
  try {
    handle = await open(full, READ_FLAGS);
  } catch {
    return null;
  }
  try {
    const [opened, named] = await Promise.all([handle.stat(), stat(full)]);
    if (opened.isFile() && opened.dev === named.dev && opened.ino === named.ino) return handle;
  } catch { /* closed below */ }
  await handle.close();
  return null;
}

async function atLineStart(handle: FileHandle, offset: number): Promise<boolean> {
  if (offset === 0) return true;
  const byte = Buffer.alloc(1);
  const { bytesRead } = await handle.read(byte, 0, 1, offset - 1);
  return bytesRead === 1 && byte[0] === 0x0a;
}

/** Complete lines from `start`, in bounded reads. A trailing line without a newline is an incomplete record. */
async function* linesFrom(handle: FileHandle, start: number): AsyncGenerator<string> {
  const lines = new CompleteLines();
  const buffer = Buffer.allocUnsafe(READ_SIZE);
  for (let position = start; ;) {
    if (position - start > MAX_SCAN_BYTES) throw new ScanLimitError();
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) return;
    position += bytesRead;
    const batch = lines.push(Buffer.from(buffer.subarray(0, bytesRead)));
    if (!batch) continue;
    for (let from = 0; from < batch.length;) {
      const newline = batch.indexOf(0x0a, from);
      yield batch.toString("utf8", from, newline);
      from = newline + 1;
    }
  }
}

// ── Claude ──────────────────────────────────────────────────────────────────
// The transcript must belong to the call's session and agent stream, and the row at the offset
// must be the call's own message. Its public text blocks are then gathered in transcript order
// until the next prompt, skipping tools, thinking and every other message id.

async function claudeText(call: ModelCallRow, ref: SourceRef): Promise<string | null> {
  const root = claudeProjectsRoot();
  const handle = await openUnder(root, ref.path, /\.jsonl$/);
  if (!handle) return null;
  try {
    const agent = resolveClaudeAgent(join(root, ref.path), root);
    if (!agent || agent.sessionId !== call.session_id || agent.agentId !== call.agent_id) return null;
    if (!await atLineStart(handle, ref.offset)) return null;
    const ownRow = (row: Obj | null): row is Obj & { message: Obj } => row !== null && row.type === "assistant"
      && !isForeignClaudeRow(row, call.session_id) && !isCopiedClaudeRow(row, call.session_id)
      && isObj(row.message) && row.message.id === call.call_id;
    const texts: string[] = [];
    let first = true;
    for await (const line of linesFrom(handle, ref.offset)) {
      const row = parseObj(line);
      if (first) {
        first = false;
        if (!ownRow(row)) return null;
      }
      if (!row || isForeignClaudeRow(row, call.session_id)) continue;
      if (row.type === "user" && row.isMeta !== true && opensClaudeTurn(row)) break;
      if (ownRow(row)) texts.push(...claudeReplyText(row.message));
    }
    return texts.length ? texts.join(CLAUDE_REPLY_SEPARATOR) : null;
  } finally {
    await handle.close();
  }
}

// ── Codex ───────────────────────────────────────────────────────────────────
// Re-runs the writer's association over the rollout: reply candidates of the owner thread,
// reset on a new turn and consumed by each accounting record; the call's first usage record
// picks its explicit or unique same-turn AgentMessage (a later duplicate only an explicit one).
// The stored reference must be that reply or that usage record.

const CODEX_PLAIN = /^sessions\/(?:[^/]+\/)*rollout-[^/]+\.jsonl$/;
const CODEX_ARCHIVE = /^archived_sessions\/(?:[^/]+\/)*rollout-[^/]+\.jsonl\.zst$/;
type CodexEntry = { record: unknown; ref: SourceRef };

const nonBlank = (value: unknown): string | null => (typeof value === "string" && value.trim().length > 0 ? value : null);

class CodexReplyMatch {
  done = false;
  private interval: ReplyCandidate[] = [];
  private records = new Map<number, CodexEntry>();
  private usageRef: SourceRef | null = null;
  private chosen: ReplyCandidate | null = null;
  private offset = 0;
  private line = 1;

  constructor(private readonly call: ModelCallRow, private readonly owner: string, private readonly path: string) {}

  /** Feeds a batch of complete lines (or a sealed archive's final record) at the running position. */
  feed(bytes: Buffer): void {
    if (!this.done) for (const entry of readCodexLines(bytes, this.path, this.offset, this.line)) this.add(entry);
    this.offset += bytes.length;
    for (let at = bytes.indexOf(0x0a); at !== -1; at = bytes.indexOf(0x0a, at + 1)) this.line++;
  }

  private keepInterval(): void {
    for (const offset of this.records.keys()) {
      if (!this.interval.some(candidate => candidate.ref.offset === offset)) this.records.delete(offset);
    }
  }

  private add(entry: CodexEntry): void {
    if (this.done || !ownsCodexRecord(entry.record, this.owner, null)) return;
    const record = isObj(entry.record) ? entry.record : null;
    const payload = isObj(record?.payload) ? record.payload : null;
    resetReplyTurn(this.interval, nonBlank(payload?.turn_id), record?.type === "turn_context");
    if (record?.type === "token_usage_record") {
      // Every owned accounting record consumes the interval.
      const interval = this.interval.splice(0);
      if (nonBlank(payload?.response_id) === this.call.call_id) {
        const original = this.usageRef === null;
        this.usageRef ??= entry.ref;
        const reply = selectCodexReply(interval, entry.ref, this.call);
        if (reply && (original || reply.responseId)) {
          this.chosen = reply;
          this.done = true;
          return;
        }
      }
    }
    this.keepInterval();
    const candidate = codexReplyCandidate(entry.record, entry.ref);
    if (candidate) {
      this.interval.push(candidate);
      this.records.set(entry.ref.offset, entry);
    }
  }

  text(stored: SourceRef): string | null {
    if (!this.chosen || !this.usageRef || (!sameRef(stored, this.chosen.ref) && !sameRef(stored, this.usageRef))) return null;
    return codexReplyText(this.records.get(this.chosen.ref.offset), this.chosen, this.owner);
  }
}

async function scanPlainRollout(handle: FileHandle, match: CodexReplyMatch): Promise<void> {
  const lines = new CompleteLines();
  const buffer = Buffer.allocUnsafe(READ_SIZE);
  for (let position = 0; !match.done;) {
    if (position > MAX_SCAN_BYTES) throw new ScanLimitError();
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) return; // A trailing line without a newline is still being written.
    position += bytesRead;
    const batch = lines.push(Buffer.from(buffer.subarray(0, bytesRead)));
    if (batch) match.feed(batch);
  }
}

/** Decompresses frame by frame, as the archive writer does, counting decompressed bytes. */
async function scanArchivedRollout(handle: FileHandle, match: CodexReplyMatch): Promise<void> {
  const { size } = await handle.stat();
  const lines = new CompleteLines();
  let decompressed = 0;
  let frameStart = 0;
  for await (const end of frameEnds(handle.fd, size)) {
    if (match.done) return;
    const source = handle.createReadStream({ start: frameStart, end: end - 1, autoClose: false });
    await pipeline(source, createZstdDecompress(), async chunks => {
      for await (const chunk of chunks) {
        decompressed += (chunk as Buffer).length;
        if (decompressed > MAX_SCAN_BYTES) throw new ScanLimitError();
        const batch = lines.push(chunk as Buffer);
        if (batch) match.feed(batch);
      }
    });
    frameStart = end;
  }
  const tail = lines.remainder();
  if (tail.length) match.feed(tail); // A sealed archive can end with a record without a newline.
}

async function codexText(call: ModelCallRow, ref: SourceRef): Promise<string | null> {
  const prefix = "codex:";
  if (call.usage_quality !== "exact" || !call.session_id.startsWith(prefix) || call.turn_id === null) return null;
  const home = codexHome();
  if (home === null) return null;
  const archive = CODEX_ARCHIVE.test(ref.path);
  const handle = await openUnder(home, ref.path, archive ? CODEX_ARCHIVE : CODEX_PLAIN);
  if (!handle) return null;
  try {
    const match = new CodexReplyMatch(call, call.session_id.slice(prefix.length), ref.path);
    await (archive ? scanArchivedRollout(handle, match) : scanPlainRollout(handle, match));
    return match.text(ref);
  } finally {
    await handle.close();
  }
}

// ── Grok ────────────────────────────────────────────────────────────────────
// The reference is the turn's first text chunk in its own session's updates.jsonl. Public
// chunks are concatenated in file order up to the turn's turn_completed, whose counters must
// be the call's own; masking runs after assembly, so a credential split across chunks is caught.

const GROK_UPDATES = /^[^/]+\/([^/]+)\/updates\.jsonl$/;

async function grokText(call: ModelCallRow, ref: SourceRef): Promise<string | null> {
  const prefix = "grok:";
  if (!call.session_id.startsWith(prefix) || GROK_UPDATES.exec(ref.path)?.[1] !== call.session_id.slice(prefix.length)) return null;
  const handle = await openUnder(sessionRoot(), ref.path, GROK_UPDATES);
  if (!handle) return null;
  try {
    if (!await atLineStart(handle, ref.offset)) return null;
    const expected = tokenKey({
      input: call.input_tokens + call.cache_read_tokens, output: call.output_tokens, cached: call.cache_read_tokens,
      created: call.cache_write_tokens, reasoning: call.reasoning_tokens,
    });
    let text = "";
    let first = true;
    for await (const line of linesFrom(handle, ref.offset)) {
      const parsed = grokUpdateLine(line);
      const chunk = parsed ? grokReplyChunk(parsed.update) : null;
      if (first) {
        first = false;
        if (chunk === null) return null;
      }
      if (chunk !== null) text += chunk;
      else if (parsed?.update.sessionUpdate === "turn_completed") {
        const usage = parsed.update.usage;
        const tokens = tokenCounts(isObj(usage) ? usage : null);
        return tokens && tokenKey(tokens) === expected ? text : null;
      }
    }
    return null; // The turn has not completed in this file.
  } finally {
    await handle.close();
  }
}

// Antigravity has no entry: its mounted export holds only the masked, capped preview.
const READERS: Partial<Record<DbProvider, (call: ModelCallRow, ref: SourceRef) => Promise<string | null>>> = {
  anthropic: claudeText,
  openai: codexText,
  xai: grokText,
};

/**
 * The call's complete masked reply, or the unavailable envelope with the machine's label.
 * `localAccess` must come from isTrustedLocalIngress. Remote calls, untrusted requests and
 * Antigravity calls return before the reference is parsed or any file is touched; a missing,
 * rotated, unsafe, incomplete or ambiguous source returns the envelope too.
 */
export async function readFullText(detail: CallDetail, localAccess: boolean): Promise<FullText> {
  const unavailable = (): FullText => ({ available: false, machine_label: machineLabel(detail.machine_id) });
  const read = READERS[detail.call.provider];
  if (detail.machine_id !== LOCAL_MACHINE_ID || !localAccess || !read) return unavailable();
  const ref = parseRef(detail.call.source_ref);
  if (!ref) return unavailable();
  let text: string | null;
  try {
    text = await read(detail.call, ref);
  } catch {
    text = null; // Unreadable, corrupt or over the scan bound.
  }
  return text === null ? unavailable() : { available: true, text: maskSecrets(text) };
}
