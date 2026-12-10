// Pure parser for Claude Code transcript lines (~/.claude/projects/**.jsonl).
//
// Input: a chunk of whole lines read from one transcript file, plus the small
// state carried from the previous chunk (stored in file_ingest.state by
// claude-ingest.ts). Output: one merged model_calls row per message.id touched
// in the chunk, the tool steps and turns the chunk changed, and the next state.
// No DB access, no file reads, no wall clock: the caller passes `ctx.now`.
//
// One API call is written as 1..N assistant rows sharing message.id (one row
// per content block), each repeating the call's usage, so rows are merged per
// message.id and the last row's usage wins. A call's rows can span two chunks:
// its numbers and ids stay in `state.calls`, never its reply text.

import type { ModelCallRow, SourceRef, ToolStepRow, TurnRow } from "@/types";
import { toPreview } from "@/lib/telemetry/redact";

// ── Transcript nudge (Task 10) ──────────────────────────────────────────────
// A Claude hook event carries `transcript_path` (a host path). The events route
// registers it here so the watcher tails that file on its next 2 s tick instead
// of waiting for the 60 s discovery scan. Only a main transcript inside the
// projects dir is accepted; in Docker the host path is mapped onto the mount.
import { homedir } from "os";
import { join, relative, resolve } from "path";

const MAX_NUDGE_PATH = 1024;
const MAX_NUDGES = 256;
const HOST_PROJECTS_MARK = "/.claude/projects/";
const MAIN_TRANSCRIPT_RE = /^[^/]+\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

// One registry per server process: a route bundle and instrumentation can load separate copies of this module.
const nudgeKey = Symbol.for("llm-usage-tracker.claude-nudges");
const nudgeGlobals = globalThis as typeof globalThis & Record<symbol, Set<string> | undefined>;
const nudges = nudgeGlobals[nudgeKey] ??= new Set<string>();

/** Claude Code's transcript root: CLAUDE_PROJECTS_DIR, else ~/.claude/projects (no existence check). */
export function claudeProjectsRoot(): string {
  return process.env.CLAUDE_PROJECTS_DIR || join(homedir(), ".claude", "projects");
}

/** The main transcript `hostPath` names, as a path under `projectsDir`; null for anything else. */
export function resolveTranscriptPath(hostPath: unknown, projectsDir: string): string | null {
  if (typeof hostPath !== "string" || hostPath === "" || hostPath.length > MAX_NUDGE_PATH || hostPath.includes("\0")) return null;
  const root = resolve(projectsDir);
  let rel: string;
  if (hostPath.startsWith(root + "/")) rel = hostPath.slice(root.length + 1);
  else {
    const at = hostPath.lastIndexOf(HOST_PROJECTS_MARK);
    if (at < 0) return null;
    rel = hostPath.slice(at + HOST_PROJECTS_MARK.length);
  }
  const full = resolve(root, rel);
  if (!full.startsWith(root + "/") || !MAIN_TRANSCRIPT_RE.test(relative(root, full))) return null;
  return full;
}

/** The lower-cased session id of a main transcript path under claudeProjectsRoot(); null otherwise. */
export function claudeTranscriptSession(hostPath: unknown): string | null {
  const root = claudeProjectsRoot();
  const full = resolveTranscriptPath(hostPath, root);
  if (full === null) return null;
  return MAIN_TRANSCRIPT_RE.exec(relative(resolve(root), full))?.[1].toLowerCase() ?? null;
}

/** Registers a hook's transcript path for the next watcher tick. Ignores anything that is not a main transcript; never throws. */
export function nudgeClaudeTranscript(path: string): void {
  try {
    const full = resolveTranscriptPath(path, claudeProjectsRoot());
    if (full === null) return;
    nudges.delete(full);                    // a repeat moves to the newest end
    nudges.add(full);
    if (nudges.size > MAX_NUDGES) nudges.delete(nudges.values().next().value as string);
  } catch { /* a nudge is only a hint: the discovery scan still finds the file */ }
}

/** Returns the registered transcript paths, oldest first, and clears the registry. */
export function drainNudgedTranscripts(): string[] {
  const out = [...nudges];
  nudges.clear();
  return out;
}
// ── end transcript nudge ────────────────────────────────────────────────────

export interface ClaudeFileCtx {
  sessionId: string; agentId: string; relPath: string; sidechain: boolean;
  cutoverAt: number; previewSince: number; now: number;
  owns?: (callId: string) => boolean;     // false = another session already stored this call (Task 8 supplies it)
  provisional?: boolean;                  // true = no turn tracking: calls and steps get turn_id NULL, turns stay [] (Task 3)
}

/** Usage of a call's last row, already reduced to numbers. */
interface CallUsage {
  input: number; output: number; cacheRead: number; cacheWrite: number;
  cacheWrite1h: number | null; reasoning: number; tier: string | null; speed: string | null;
}

/** An open call carried between chunks: numbers, times, ids and source position only, never reply text. */
interface OpenCall {
  model: string;
  first: number;                          // first row time
  last: number;                           // last row time
  usage: CallUsage;
  stop: string | null;                    // last non-null stop_reason
  skill: string | null;
  plugin: string | null;
  ref: string | null;                     // requestRef → api-request id
  started: number | null;                 // api-request time, captured on first match
  src: SourceRef;                         // the call's first row
  turn: string | null;                    // the turn its first row was bound to; NULL in a provisional pass
}

/** The current turn, or the last closed one: numbers, times and ids only. */
interface OpenTurn {
  id: string;                             // `${sessionId}:turn:${uuid of the row that opened it}`
  started: number;
  last: number;                           // newest user/assistant row time
  ended: number | null;
  duration: number | null;                // turn_duration.durationMs
  outcome: TurnRow["outcome"];
  call: boolean;                          // a call is bound to it (a turn is stored only with a call or an error)
  pre: number | null; post: number | null;           // compact_boundary figures, last wins
  hook: number | null; tracker: number | null;       // stop_hook_summary sums: all hooks, our own hook
}

export interface ClaudeFileState {
  v: 1; line: number; firstTs: number | null; lastTs: number | null; model: string | null;
  calls: Record<string, OpenCall>;        // message.id → numbers, times, ids and source position; never reply text; newest 16 kept
  dropped: string[];                      // message ids skipped because another session owns them; newest 64 kept
  requests: Record<string, number>;       // api-request id → timestamp ms; newest 64 kept
  turn: OpenTurn | null; pendingCompact: { pre: number | null; post: number | null } | null;
  openSteps: string[];                    // tool_use ids with no result yet; newest 64 kept
  skipped: Record<string, number>;        // malformed, other_type, synthetic, no_usage, foreign_session, copied_history, duplicate_other_session,
                                          // orphan_marker, orphan_result, oversize_line, retention_skipped
  // Owned by claude-ingest.ts (Tasks 5 and 9); the parser copies them through unchanged.
  ino: string | null; head: string | null; mark: string | null; skipLine: boolean; eof: boolean; seen: number | null;
  tail: { offset: number; state: ClaudeFileState } | null;
}

export interface RawLine { text: string; offset: number }          // offset = byte offset of the line start in the file

export interface StepResult {
  step_id: string; ended_at: number | null; outcome: "ok" | "error" | "cancelled" | "unknown";
  native_duration_ms: number | null; result_preview: string | null; result_bytes: number | null;
}

export interface ParseOutput {
  calls: ModelCallRow[];
  continued: string[];                    // call ids whose first row was in an earlier chunk: `preview` holds only this chunk's text
  steps: ToolStepRow[];                   // each tool_use in this chunk, already closed by its result when that is in this chunk too
  late: StepResult[];                     // results whose tool_use is not in this chunk: the caller applies them to the stored step
  turns: TurnRow[];                       // each turn changed in this chunk that has a call or an error, last version
  state: ClaudeFileState;
  info: { cwd: string | null; entrypoint: string | null };
}

const KEEP_CALLS = 16;
const KEEP_DROPPED = 64;
const KEEP_REQUESTS = 64;
const KEEP_OPEN_STEPS = 64;
// Claude Code writes API errors and aborts as assistant rows under this pseudo-model.
const SYNTHETIC_MODEL = "<synthetic>";
const LINE_TYPES = new Set(["assistant", "user", "system", "api-request"]);
// Subagent files have no turn_duration: their turn ends with one of these tools.
const HANDBACK_TOOLS = new Set(["SubagentHandback", "StructuredOutput"]);
const TRACKER_HOOK = "agent-monitor-hook";

type Obj = Record<string, unknown>;

export function newClaudeState(): ClaudeFileState {
  return {
    v: 1, line: 0, firstTs: null, lastTs: null, model: null, calls: {}, dropped: [], requests: {},
    turn: null, pendingCompact: null, openSteps: [], skipped: {},
    ino: null, head: null, mark: null, skipLine: false, eof: false, seen: null, tail: null,
  };
}

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
// A non-negative safe integer, else null (validateSyncRow accepts nothing else).
const whole = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null);
// A counter that is not a non-negative safe integer reads as 0.
const count = (v: unknown): number => whole(v) ?? 0;
const sameSession = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function parseObj(text: string): Obj | null {
  try {
    const v: unknown = JSON.parse(text);
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

// A time before 1970 is unparsable here: the sync wire accepts only non-negative times.
function rowTime(row: Obj): number | null {
  const ms = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

// Subsets are clamped to their totals so every row passes the sync wire check.
function readUsage(u: Obj): CallUsage {
  const details = isObj(u.output_tokens_details) ? u.output_tokens_details : {};
  const output = count(u.output_tokens);
  const cacheWrite = count(u.cache_creation_input_tokens);
  return {
    input: count(u.input_tokens),
    output,
    cacheRead: count(u.cache_read_input_tokens),
    cacheWrite,
    cacheWrite1h: isObj(u.cache_creation) ? Math.min(count(u.cache_creation.ephemeral_1h_input_tokens), cacheWrite) : null,
    reasoning: Math.min(count(details.thinking_tokens), output),
    tier: str(u.service_tier),
    speed: str(u.speed),
  };
}

/** Joins one call's text blocks, from all of its rows, into its reply. */
export const CLAUDE_REPLY_SEPARATOR = "\n";

/** A row whose session id names another session (the line gate). */
export function isForeignClaudeRow(row: Obj, sessionId: string): boolean {
  const sid = row.sessionId ?? row.session_id;
  return sid != null && (typeof sid !== "string" || !sameSession(sid, sessionId));
}

/** An assistant row copied from another session's history (the assistant gate). */
export function isCopiedClaudeRow(row: Obj, sessionId: string): boolean {
  const copiedFrom = row.requestSessionId;
  return typeof copiedFrom === "string" && !sameSession(copiedFrom, sessionId);
}

/** A user row that starts a turn: a prompt, not tool results or the compaction summary (meta rows start one only when none is open). */
export function opensClaudeTurn(row: Obj): boolean {
  return toolResults(row).length === 0 && row.isCompactSummary !== true;
}

/** Text blocks of one assistant row, in order; thinking and tool blocks are not reply text. */
export function claudeReplyText(message: Obj): string[] {
  const { content } = message;
  if (typeof content === "string") return content ? [content] : [];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (isObj(block) && block.type === "text" && typeof block.text === "string" && block.text) out.push(block.text);
  }
  return out;
}

/** Keep only the `keep` most recently inserted keys. */
function keepNewest<T>(record: Record<string, T>, keep: number): void {
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length - keep; i++) delete record[keys[i]];
}

/** Re-insert so insertion order tracks recency for keepNewest. */
function touch<T>(record: Record<string, T>, key: string, value: T): void {
  delete record[key];
  record[key] = value;
}

export function parseClaudeLines(lines: RawLine[], input: ClaudeFileState, ctx: ClaudeFileCtx): ParseOutput {
  const state = structuredClone(input);
  const info: ParseOutput["info"] = { cwd: null, entrypoint: null };
  const touched: string[] = [];                 // call ids in order of first appearance in this chunk
  const texts = new Map<string, string[]>();    // this chunk's reply text per call id
  const continued: string[] = [];
  const steps = new Map<string, ToolStepRow>(); // tool_use id → step opened in this chunk
  const late: StepResult[] = [];
  const skip = (reason: string) => { state.skipped[reason] = (state.skipped[reason] ?? 0) + 1; };
  const unlistOpen = (stepId: string) => {
    const i = state.openSteps.indexOf(stepId);
    if (i >= 0) state.openSteps.splice(i, 1);
  };
  // A result closes its step: merged here when the tool_use is in this chunk, else returned for the caller.
  const closeStep = (r: StepResult) => {
    unlistOpen(r.step_id);
    const step = steps.get(r.step_id);
    if (step) steps.set(r.step_id, applyStepResult(step, r, ctx.now));
    else late.push(r);
  };

  // Turns, in file order (never in a provisional pass). A replaced turn object keeps its last version here.
  const changed = new Map<string, OpenTurn>();
  const mark = (t: OpenTurn) => { changed.set(t.id, t); };
  const openTurn = (): OpenTurn | null => (state.turn?.outcome === "running" ? state.turn : null);
  const touchLast = (t: OpenTurn, at: number) => {
    if (at > t.last) { t.last = at; mark(t); }
  };
  const startTurn = (uuid: string, at: number): OpenTurn => {
    // A turn with no call and no error is never stored: its compaction figures wait for the next one.
    const prev = state.turn;
    if (prev && !stored(prev) && (prev.pre !== null || prev.post !== null)) {
      state.pendingCompact ??= { pre: prev.pre, post: prev.post };
    }
    const pending = state.pendingCompact;
    state.pendingCompact = null;
    const t: OpenTurn = { id: `${ctx.sessionId}:turn:${uuid}`, started: at, last: at, ended: null, duration: null, outcome: "running",
      call: false, pre: pending?.pre ?? null, post: pending?.post ?? null, hook: null, tracker: null };
    state.turn = t;
    mark(t);
    return t;
  };
  // Closing a turn leaves none of its steps running: each one still open ends with an unknown outcome.
  const closeTurn = (t: OpenTurn, outcome: "completed" | "aborted" | "error", at: number) => {
    if (t.outcome !== "running") return;
    t.outcome = outcome;
    t.ended = at;
    mark(t);
    for (const stepId of [...state.openSteps]) {
      closeStep({ step_id: stepId, ended_at: null, outcome: "unknown", native_duration_ms: null, result_preview: null, result_bytes: null });
    }
  };
  const systemRow = (row: Obj, at: number) => {
    const t = state.turn;
    switch (row.subtype) {
      case "turn_duration": {
        const ms = whole(row.durationMs);
        if (ms === null) skip("malformed");
        else if (!t || t.duration !== null) skip("orphan_marker");
        else {
          closeTurn(t, "completed", at);          // an error outcome stays
          t.duration = ms;
          t.ended = at;
          mark(t);
        }
        return;
      }
      case "stop_hook_summary": {
        if (!t) { skip("orphan_marker"); return; }
        for (const hook of Array.isArray(row.hookInfos) ? row.hookInfos : []) {
          if (!isObj(hook)) continue;
          const ms = whole(hook.durationMs);
          if (ms === null) continue;
          t.hook = addMs(t.hook, ms);
          if (typeof hook.command === "string" && hook.command.includes(TRACKER_HOOK)) t.tracker = addMs(t.tracker, ms);
          mark(t);
        }
        return;
      }
      case "compact_boundary": {
        const meta = row.compactMetadata;
        if (!isObj(meta)) { skip("malformed"); return; }
        const figures = { pre: whole(meta.preTokens), post: whole(meta.postTokens) };
        const open = openTurn();
        if (open) { open.pre = figures.pre; open.post = figures.post; mark(open); }
        else state.pendingCompact = figures;
        return;
      }
    }
  };

  for (const raw of lines) {
    const line = ++state.line;
    const row = parseObj(raw.text);
    if (!row) { skip("malformed"); continue; }

    // Line gate.
    const type = row.type;
    if (typeof type !== "string" || !LINE_TYPES.has(type)) { skip("other_type"); continue; }
    if (isForeignClaudeRow(row, ctx.sessionId)) { skip("foreign_session"); continue; }

    if (type === "api-request") {
      const requestId = str(row.id);
      const at = rowTime(row);
      if (!requestId || at === null) { skip("malformed"); continue; }
      touch(state.requests, requestId, at);
      continue;
    }

    const at = rowTime(row);
    const uuid = str(row.uuid);
    if (at === null || !uuid) { skip("malformed"); continue; }
    if (state.firstTs === null || at < state.firstTs) state.firstTs = at;
    if (state.lastTs === null || at > state.lastTs) state.lastTs = at;
    info.cwd ??= str(row.cwd);
    info.entrypoint ??= str(row.entrypoint);
    if (type === "system") {
      if (!ctx.provisional) systemRow(row, at);
      continue;
    }
    const current = ctx.provisional ? null : openTurn();
    if (type === "user") {
      const results = toolResults(row);
      // Turn bounds: tool results and the compaction summary never start a turn; a meta row starts one only when none is open.
      const opener = !ctx.provisional && opensClaudeTurn(row);
      if (current && opener && row.isMeta !== true) {
        // A new prompt: the open turn was abandoned if it had a call, else it is replaced.
        if (current.call) closeTurn(current, "aborted", current.last);
        startTurn(uuid, at);
      } else if (current) touchLast(current, at);
      else if (opener) startTurn(uuid, at);

      // Tool results. Only timestamped event rows count: api-request-blob copies never reach here.
      const tur = isObj(row.toolUseResult) ? row.toolUseResult : null;
      for (const block of results) {
        const stepId = str(block.tool_use_id);
        if (!stepId) { skip("malformed"); continue; }
        const detail = toPreview(block.content);
        closeStep({
          step_id: stepId, ended_at: at,
          outcome: tur?.interrupted === true ? "cancelled" : block.is_error === true ? "error" : "ok",
          // toolUseResult describes the row, so it times a block only when the row holds one.
          native_duration_ms: results.length === 1 ? nativeDuration(tur) : null,
          result_preview: (steps.get(stepId)?.started_at ?? at) >= ctx.previewSince ? detail.preview : null,
          result_bytes: detail.bytes,
        });
      }
      continue;
    }
    if (current) touchLast(current, at);

    // Assistant gate.
    if (isCopiedClaudeRow(row, ctx.sessionId)) { skip("copied_history"); continue; }
    const message = row.message;
    if (!isObj(message)) { skip("malformed"); continue; }
    const id = str(message.id);
    const model = str(message.model);
    const usage = message.usage;
    if (!id || !model || (usage != null && !isObj(usage))) { skip("malformed"); continue; }
    if (model === SYNTHETIC_MODEL) {
      if (current && row.isApiErrorMessage === true) closeTurn(current, "error", at);   // the final API error ends the turn
      skip("synthetic");
      continue;
    }
    if (!isObj(usage)) { skip("no_usage"); continue; }
    if (state.dropped.includes(id)) continue;
    let call = state.calls[id];
    if (!call && ctx.owns?.(id) === false) {
      skip("duplicate_other_session");
      state.dropped.push(id);
      if (state.dropped.length > KEEP_DROPPED) state.dropped.splice(0, state.dropped.length - KEEP_DROPPED);
      continue;
    }

    // A call row.
    if (!texts.has(id)) {
      touched.push(id);
      texts.set(id, []);
      if (call) continued.push(id);
    }
    const firstRow = !call;
    if (!call) {
      call = { model, first: at, last: at, usage: readUsage(usage), stop: null, skill: null, plugin: null,
        ref: null, started: null, src: { path: ctx.relPath, offset: raw.offset, line }, turn: null };
    }
    call.model = model;
    call.last = at;
    call.usage = readUsage(usage);
    call.stop = str(message.stop_reason) ?? call.stop;
    call.skill = str(row.attributionSkill) ?? call.skill;
    call.plugin = str(row.attributionPlugin) ?? call.plugin;
    call.ref = str(row.requestRef) ?? call.ref;
    if (call.started === null && call.ref !== null && call.ref in state.requests) call.started = state.requests[call.ref];
    touch(state.calls, id, call);
    texts.get(id)!.push(...claudeReplyText(message));

    if (!ctx.provisional) {
      if (firstRow) {
        // The first row binds the call to the open turn for good, opening one if none is.
        const t = current ?? startTurn(uuid, at);
        call.turn = t.id;
        if (!t.call) { t.call = true; mark(t); }
      }
      const own = state.turn?.id === call.turn ? state.turn : null;
      if (own) {
        // A later row moves its own turn's last row time, and its end while no turn_duration has fixed it.
        touchLast(own, at);
        if (own.outcome !== "running" && own.duration === null && own.ended !== null && at > own.ended) { own.ended = at; mark(own); }
        // Before this row's steps open, so the tool that hands a subagent back keeps its own step.
        if (message.stop_reason === "end_turn" || (ctx.sidechain && handsBack(message.content))) closeTurn(own, "completed", at);
      }
    }

    // Each tool_use block opens a step.
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (!isObj(block) || block.type !== "tool_use") continue;
      const stepId = str(block.id);
      const name = str(block.name);
      if (!stepId || !name) { skip("malformed"); continue; }
      if (steps.has(stepId)) continue;          // a repeated row: the first one opened it
      steps.set(stepId, toStep(stepId, name, block.input, id, call.turn, at, { path: ctx.relPath, offset: raw.offset, line }, ctx));
      unlistOpen(stepId);
      state.openSteps.push(stepId);
    }
  }

  const calls = touched.map((id) => toRow(id, state.calls[id], texts.get(id)!, ctx));
  keepNewest(state.calls, KEEP_CALLS);
  keepNewest(state.requests, KEEP_REQUESTS);
  if (state.openSteps.length > KEEP_OPEN_STEPS) state.openSteps.splice(0, state.openSteps.length - KEEP_OPEN_STEPS);
  const turns = [...changed.values()].filter(stored).map((t) => toTurn(t, ctx));
  return { calls, continued, steps: [...steps.values()], late, turns, state, info };
}

/** A turn is stored only once it has a call or an error. */
function stored(t: OpenTurn): boolean {
  return t.call || t.outcome === "error";
}

function toTurn(t: OpenTurn, ctx: ClaudeFileCtx): TurnRow {
  return {
    provider: "anthropic", turn_id: t.id, session_id: ctx.sessionId, agent_id: ctx.agentId,
    started_at: t.started, ended_at: t.ended, duration_ms: t.duration, ttft_ms: null, outcome: t.outcome,
    compact_pre_tokens: t.pre, compact_post_tokens: t.post, hook_ms: t.hook, tracker_hook_ms: t.tracker,
    origin: (t.ended ?? t.last) < ctx.cutoverAt ? "backfill" : "live",
    updated_at: ctx.now,
  };
}

/** A sum of milliseconds that stays a safe integer; an overflowing addend is dropped. */
function addMs(sum: number | null, ms: number): number {
  const next = (sum ?? 0) + ms;
  return Number.isSafeInteger(next) ? next : (sum ?? 0);
}

/** Whether an assistant row holds a tool_use that hands a subagent's turn back. */
function handsBack(content: unknown): boolean {
  return Array.isArray(content) && content.some((b) => isObj(b) && b.type === "tool_use" && typeof b.name === "string" && HANDBACK_TOOLS.has(b.name));
}

function toRow(id: string, call: OpenCall, text: string[], ctx: ClaudeFileCtx): ModelCallRow {
  const u = call.usage;
  const ended = call.last;
  const latency = call.started !== null && ended >= call.started ? ended - call.started : null;
  const context = u.input + u.cacheRead + u.cacheWrite;
  return {
    provider: "anthropic", call_id: id, session_id: ctx.sessionId, agent_id: ctx.agentId, turn_id: call.turn,
    granularity: "call", request_count: null, model_usage: null, model: call.model,
    started_at: call.started, ended_at: ended,
    latency_ms: latency, latency_source: latency === null ? null : "api_request",
    input_tokens: u.input, output_tokens: u.output, cache_read_tokens: u.cacheRead, cache_write_tokens: u.cacheWrite,
    cache_write_1h_tokens: u.cacheWrite1h, reasoning_tokens: u.reasoning, usage_quality: "exact",
    stop_reason: call.stop, skill: call.skill, attribution_plugin: call.plugin, service_tier: u.tier, speed: u.speed,
    context_tokens: Number.isSafeInteger(context) ? context : null, context_window: null,
    preview: ended >= ctx.previewSince && text.length ? toPreview(text.join(CLAUDE_REPLY_SEPARATOR)).preview : null,
    source_ref: JSON.stringify(call.src),
    origin: ended < ctx.cutoverAt ? "backfill" : "live",
    updated_at: ctx.now,
  };
}

/** "mcp__<server>__<tool>" → "<server>", split at the first "__" after the prefix. */
export function mcpServerOf(toolName: string): string | null {
  const prefix = "mcp__";
  if (!toolName.startsWith(prefix)) return null;
  const end = toolName.indexOf("__", prefix.length);
  return end > prefix.length ? toolName.slice(prefix.length, end) : null;
}

/**
 * Close a step with its result. A tool-reported duration wins over the timestamp difference; a result
 * with no time (Task 3's `unknown`) leaves the time fields alone.
 */
export function applyStepResult(step: ToolStepRow, r: StepResult, now: number): ToolStepRow {
  const next: ToolStepRow = { ...step, outcome: r.outcome, result_preview: r.result_preview, result_bytes: r.result_bytes, updated_at: now };
  if (r.ended_at === null) return next;
  const elapsed = step.started_at !== null && r.ended_at >= step.started_at ? r.ended_at - step.started_at : null;
  next.ended_at = r.ended_at;
  next.duration_ms = r.native_duration_ms ?? elapsed;
  next.duration_source = r.native_duration_ms !== null ? "native" : elapsed !== null ? "timestamps" : null;
  return next;
}

/** The tool_result blocks of a user row. */
function toolResults(row: Obj): Obj[] {
  const content = isObj(row.message) ? row.message.content : null;
  return Array.isArray(content) ? content.filter((b): b is Obj => isObj(b) && b.type === "tool_result") : [];
}

// Tool-reported duration: Agent `totalDurationMs`, WebSearch `durationSeconds`. Never `usage`/`totalTokens`.
// Anything that would not be a non-negative safe integer of milliseconds counts as not reported.
function nativeDuration(tur: Obj | null): number | null {
  const ms = (v: unknown) => {
    const rounded = typeof v === "number" && v >= 0 ? Math.round(v) : NaN;
    return Number.isSafeInteger(rounded) ? rounded : null;
  };
  if (!tur) return null;
  return ms(tur.totalDurationMs) ?? (typeof tur.durationSeconds === "number" ? ms(tur.durationSeconds * 1000) : null);
}

const FILE_KEYS = ["file_path", "notebook_path", "path"] as const;

function toStep(stepId: string, name: string, input: unknown, callId: string, turn: string | null, at: number,
  src: SourceRef, ctx: ClaudeFileCtx): ToolStepRow {
  const args = isObj(input) ? input : {};
  const detail = toPreview(input);
  // File paths get the same masking (and 2,000-char cap) as every preview.
  const files = FILE_KEYS.flatMap((k) => {
    const path = str(args[k]);
    const masked = path === null ? null : toPreview(path).preview;
    return masked === null ? [] : [masked];
  });
  return {
    provider: "anthropic", step_id: stepId, session_id: ctx.sessionId, agent_id: ctx.agentId, call_id: callId, turn_id: turn,
    tool_name: name, mcp_server: mcpServerOf(name), skill: name === "Skill" ? str(args.skill) : null,
    child_agent_id: name === "Agent" || name === "Task" ? `${ctx.sessionId}:sub:${stepId}` : null,
    started_at: at, ended_at: null, duration_ms: null, duration_source: null, outcome: "running", exit_code: null,
    input_preview: at >= ctx.previewSince ? detail.preview : null, result_preview: null,
    input_bytes: detail.bytes, result_bytes: null,
    files_affected: files.length ? JSON.stringify(files) : null,
    source_ref: JSON.stringify(src),
    origin: at < ctx.cutoverAt ? "backfill" : "live",
    updated_at: ctx.now,
  };
}
