import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FrontierCall, FrontierSource } from "./frontier-types";

const WINDOW_MS = 5 * 60_000;
const TURN_TTL_MS = 30 * 60_000;
const MAX_TAIL = 512 * 1024;
const MAX_LOGS = 8;
const MAX_DIRECTORIES = 1024;

// Grok Build stores structured lifecycle events under <project>/<session>/events.jsonl.
// Read these markers without opening transcripts, ACP messages or tool output.
function directories(path: string, limit: number): string[] {
  const dir = opendirSync(path);
  const names: string[] = [];
  try {
    for (let i = 0; i < limit; i++) {
      const entry = dir.readSync();
      if (!entry) break;
      if (entry.isDirectory()) names.push(entry.name);
    }
  } finally { dir.closeSync(); }
  return names;
}

function tail(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Unsupported Grok source");
    const start = Math.max(0, stat.size - MAX_TAIL);
    const buffer = Buffer.allocUnsafe(stat.size - start);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, start + length);
      if (!count) break;
      length += count;
    }
    const text = buffer.toString("utf8", 0, length);
    // A truncated prefix may start in the middle of a record.
    if (!start) return text;
    const newline = text.indexOf("\n");
    return newline < 0 ? "" : text.slice(newline + 1);
  } finally { closeSync(fd); }
}

type Marker = { type?: unknown; ts?: unknown; model_id?: unknown; tool_name?: unknown; outcome?: unknown };
const safeName = (value: unknown) => typeof value === "string" && /^[a-z\d][a-z\d_.:-]{0,95}$/i.test(value) ? value : null;
const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

function sessionCalls(path: string, sessionId: string, now: number): FrontierCall[] {
  const recent: FrontierCall[] = [];
  let active: FrontierCall | undefined;
  let model: string | null = null;
  const duplicates = new Map<string, number>();
  for (const line of tail(path).split("\n")) {
    if (line.length > 8_192 || !line.includes('"type"')) continue;
    let event: Marker;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || typeof event.ts !== "string" || typeof event.type !== "string") continue;
    const at = Date.parse(event.ts);
    if (!Number.isFinite(at) || at > now + 60_000 || at < now - TURN_TTL_MS) continue;
    let kind: FrontierCall["kind"];
    let tool: string | undefined;
    switch (event.type) {
      case "turn_started":
        model = safeName(event.model_id);
        kind = "started";
        break;
      case "turn_ended":
        kind = event.outcome === "cancelled" || event.outcome === "canceled" ? "cancelled"
          : event.outcome === "error" || event.outcome === "failed" ? "failed" : "completed";
        break;
      case "tool_started":
      case "tool_completed":
        tool = safeName(event.tool_name) ?? undefined;
        kind = event.type === "tool_started" ? "tool_call" : event.outcome === "error" ? "failed" : "tool_result";
        break;
      default: continue;
    }
    const key = [sessionId, kind, at, tool ?? ""].join(":");
    const index = duplicates.get(key) ?? 0;
    duplicates.set(key, index + 1);
    const call: FrontierCall = { id: digest(key + ":" + index), sessionId, model, kind, at };
    if (tool) call.tool = tool;
    if (kind === "started") {
      active = call;
    } else {
      if (event.type === "turn_ended") {
        if (active && active.at <= at) call.startedAt = active.at;
        active = undefined;
        model = null;
      }
      if (at >= now - WINDOW_MS) recent.push(call);
    }
  }
  if (active) recent.push(active);
  return recent;
}

type Log = { path: string; key: string; session: string; modified: number };
export const sessionRoot = () => process.env.GROK_SESSIONS_DIR || join(homedir(), ".grok", "sessions");

function discover(root: string): { state: FrontierSource["state"]; logs: Log[] } {
  const logs: Log[] = [];
  let failed = false;
  let remaining = MAX_DIRECTORIES;
  try {
    if (!lstatSync(root).isDirectory()) return { state: "error", logs };
    for (const project of directories(root, MAX_DIRECTORIES)) {
      if (remaining <= 0) break;
      const projectDir = join(root, project);
      let sessions: string[];
      try { sessions = directories(projectDir, remaining); }
      catch (e) { if (!missing(e)) failed = true; continue; }
      remaining -= Math.max(1, sessions.length);
      for (const session of sessions) {
        const path = join(projectDir, session, "events.jsonl");
        try {
          const file = lstatSync(path);
          if (!file.isFile()) { failed = true; continue; }
          logs.push({ path, key: digest(project + "\0" + session), session, modified: file.mtimeMs });
        } catch (e) { if (!missing(e)) failed = true; }
      }
    }
  } catch (e) { return { state: missing(e) ? "missing" : "error", logs }; }
  return { state: failed ? "error" : logs.length ? "ready" : "missing", logs };
}

let roster: { root: string; expires: number; ids: string[] } | undefined;

// Grok can invoke the Claude-compatible hook with its original Grok session ID.
// Keep those IDs on the server for exact attribution of the local rows.
export function grokHookSessionIds(): string[] {
  const root = sessionRoot();
  if (roster?.root === root && Date.now() < roster.expires) return roster.ids;
  const ids = discover(root).logs.map(log => log.session);
  roster = { root, expires: Date.now() + 2000, ids };
  return ids;
}

export function readGrokLive(now = Date.now()): FrontierSource {
  const found = discover(sessionRoot());
  let state = found.state;
  const logs = found.logs.filter(log => log.modified >= now - TURN_TTL_MS);
  const calls: FrontierCall[] = [];
  for (const log of logs.sort((a, b) => b.modified - a.modified).slice(0, MAX_LOGS)) {
    try { calls.push(...sessionCalls(log.path, log.key, now)); }
    catch (e) { if (!missing(e)) state = "error"; }
  }
  // Keep the active turn even if hundreds of tool events arrived more recently.
  const active = calls.filter(call => call.kind === "started");
  const recent = calls.filter(call => call.kind !== "started").sort((a, b) => b.at - a.at).slice(0, 200);
  return { state, calls: [...active, ...recent] };
}
