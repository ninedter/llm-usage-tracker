import { getDb } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { agentIdFor, ownsCodexRecord, sessionIdFor, turnIdFor } from "@/lib/providers/codex-rollout";
import { validateSyncRow } from "@/lib/sync/types";
import type { ModelCallRow, RowOrigin, SourceRef, ToolStepRow, TurnRow } from "@/types";
import { encodeDeletionKey } from "./deletion-key";
import { maskSecrets, toPreview } from "./redact";
import { PREVIEW_MAX_AGE_MS, recordProjections } from "./store";

// Ingest owns the source: it can read a plain file at the offset or supply a
// checked record from the decompressed archive. Neither travels in the cursor.
export type CodexRecordLookup = (ref: SourceRef) => { ref: SourceRef; record: unknown } | null | undefined;

export interface ReplyCandidate {
  ref: SourceRef;
  turn: string;
  responseId: string | null;
  itemId: string | null;
}

export interface CodexState {
  ownerThreadId: string;
  activeTurn: string | null;
  activeModel: string;
  modelByTurn: Record<string, string>;
  turnStarts: Record<string, number>;
  highWater: number;
  exactMode: boolean;
  lastResponse: ModelCallRow | null;
  lastResponseOffset: number;
  pendingResponseId: string | null;
  skippedUsageRecords: number;
  replyCandidates?: ReplyCandidate[];
  lastReply?: ReplyCandidate;
  skippedStepRecords?: number;
}

export function newCodexState(threadId: string): CodexState {
  return {
    ownerThreadId: threadId, activeTurn: null, activeModel: "codex", modelByTurn: {}, turnStarts: {},
    highWater: 0, exactMode: false, lastResponse: null, lastResponseOffset: -1,
    pendingResponseId: null, skippedUsageRecords: 0, replyCandidates: [], skippedStepRecords: 0,
  };
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function skip(state: CodexState): null {
  state.skippedUsageRecords++;
  return null;
}

function readUsage(value: unknown) {
  const usage = object(value);
  if (!usage || !integer(usage.input_tokens) || !integer(usage.output_tokens)) return null;
  const { cached_input_tokens: cached = 0, cache_write_input_tokens: writes = 0, reasoning_output_tokens: reasoning = 0 } = usage;
  if (!integer(cached) || !integer(writes) || !integer(reasoning) || reasoning > usage.output_tokens) return null;
  return {
    input_tokens: Math.max(0, usage.input_tokens - cached), output_tokens: usage.output_tokens,
    cache_read_tokens: cached, cache_write_tokens: writes, reasoning_tokens: reasoning,
  };
}

// Only the latest response needs to travel in the cursor. Older duplicate IDs,
// including IDs seen in a different rollout, resolve against the local store.
function storedCall(id: string): ModelCallRow | undefined {
  return getDb().prepare(`SELECT ${recordProjections.model_calls} FROM model_calls
    WHERE machine_id = ? AND provider = 'openai' AND call_id = ?`).get(LOCAL_MACHINE_ID, id) as ModelCallRow | undefined;
}

function deletedVersion(id: string, table: "model_calls" | "turns" | "tool_steps" = "model_calls"): number {
  const deletedAt = getDb().prepare(`SELECT deleted_at FROM sync_deletions
    WHERE machine_id = ? AND table_name = ? AND row_key = ?`)
    .pluck().get(LOCAL_MACHINE_ID, table, encodeDeletionKey(table, ["openai", id])) as number | undefined;
  return deletedAt ?? -1;
}

/**
 * The reply an exact usage record at `ref` owns: the candidate naming its response, else the
 * interval's only implicit candidate. Same thread, same turn, earlier in the same file.
 */
export function selectCodexReply(
  interval: ReplyCandidate[], ref: SourceRef, row: Pick<ModelCallRow, "call_id" | "session_id" | "turn_id">,
): ReplyCandidate | undefined {
  const matching = interval.filter(c => turnIdFor(row.session_id, c.turn) === row.turn_id &&
    c.ref.path === ref.path && integer(c.ref.offset) && c.ref.offset < ref.offset &&
    integer(c.ref.line) && c.ref.line > 0 && c.ref.line < ref.line);
  const explicit = matching.filter(c => c.responseId === row.call_id);
  if (explicit.length) return explicit.length === 1 ? explicit[0] : undefined;
  if (matching.length === 1 && matching[0].responseId === null) return matching[0];
}

/** A new turn (or a record of another turn) drops the reply candidates collected so far. */
export function resetReplyTurn(candidates: ReplyCandidate[], nativeTurn: string | null, startsTurn: boolean): void {
  if ((nativeTurn || startsTurn) && candidates[0]?.turn !== nativeTurn) candidates.length = 0;
}

/** The reply candidate a completed AgentMessage of a known turn adds; null for any other record. */
export function codexReplyCandidate(record: unknown, ref: SourceRef): ReplyCandidate | null {
  const r = object(record);
  const p = object(r?.payload);
  const item = object(p?.item);
  if (r?.type !== "event_msg" || p?.type !== "item_completed" || item?.type !== "AgentMessage") return null;
  const turn = text(p.turn_id);
  return turn ? { ref, turn, responseId: text(item.response_id) ?? text(p.response_id), itemId: text(item.id) } : null;
}

/**
 * The unmasked reply text of `candidate`, read from the record found at its position. Null unless
 * that record is the owner's completed AgentMessage the candidate describes.
 */
export function codexReplyText(
  entry: { ref: SourceRef; record: unknown } | null | undefined, candidate: ReplyCandidate, ownerThreadId: string,
): string | null {
  if (!entry || entry.ref.path !== candidate.ref.path || entry.ref.line !== candidate.ref.line ||
      entry.ref.offset !== candidate.ref.offset || !ownsCodexRecord(entry.record, ownerThreadId, null)) return null;
  const record = object(entry.record);
  const p = object(record?.payload);
  const item = object(p?.item);
  if (record?.type !== "event_msg" || p?.type !== "item_completed" || item?.type !== "AgentMessage" ||
      p.turn_id !== candidate.turn || text(item.id) !== candidate.itemId ||
      (text(item.response_id) ?? text(p.response_id)) !== candidate.responseId) return null;

  let value = text(item.text) ?? text(item.content);
  if (!value && Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const block of item.content) {
      const part = object(block);
      if (part && (part.type === "Text" || part.type === "text" || part.type === "output_text") && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    value = text(parts.join(""));
  }
  return value;
}

function replyPreview(candidate: ReplyCandidate, state: CodexState, lookup?: CodexRecordLookup): string | null {
  let entry;
  try {
    entry = lookup?.(candidate.ref);
  } catch {
    return null; // The source can disappear between collection and accounting.
  }
  return toPreview(codexReplyText(entry, candidate, state.ownerThreadId)).preview;
}

function enrichWindow(state: CodexState, window: number | null, nowMs: number, lookup?: CodexRecordLookup): ModelCallRow | null {
  const pending = state.lastResponse;
  if (!pending || pending.call_id !== state.pendingResponseId || window === null) return null;
  state.pendingResponseId = null;
  const stored = storedCall(pending.call_id);
  if (stored && stored.session_id !== pending.session_id) return skip(state);
  const base = stored ?? pending;
  const row = base.context_window !== null ? base : {
    ...base, context_window: window, updated_at: Math.max(nowMs, (stored?.updated_at ?? -1) + 1, deletedVersion(pending.call_id) + 1),
  };
  if (row.ended_at < nowMs - PREVIEW_MAX_AGE_MS) row.preview = null;
  else if (!stored && state.lastReply) {
    row.preview = replyPreview(state.lastReply, state, lookup);
  }
  state.lastResponse = { ...row, preview: null };
  return row;
}

export function decodeCodexUsage(
  record: unknown, ref: SourceRef, state: CodexState, origin: RowOrigin, nowMs = Date.now(), lookup?: CodexRecordLookup,
): ModelCallRow | null {
  if (!ownsCodexRecord(record, state.ownerThreadId, null)) return null;
  const r = object(record);
  const p = object(r?.payload);
  const sessionId = sessionIdFor(state.ownerThreadId);
  const nativeTurn = text(p?.turn_id);
  const turn = nativeTurn ? turnIdFor(sessionId, nativeTurn) : null;
  const explicitModel = text(p?.model);

  const candidates = state.replyCandidates ??= [];
  resetReplyTurn(candidates, nativeTurn, r?.type === "turn_context");
  if (r?.type === "turn_context") {
    state.activeTurn = turn;
    state.activeModel = explicitModel ?? (turn && state.modelByTurn[turn]) ?? "codex";
    if (turn && explicitModel) state.modelByTurn[turn] = explicitModel;
    return null;
  }

  const exact = r?.type === "token_usage_record";
  // Every owned accounting boundary consumes the interval, even a malformed one.
  const interval = exact ? candidates.splice(0) : [];
  let usageValue: unknown;
  let id: string | null;
  let window: number | null = null;
  if (exact) {
    id = text(p?.response_id);
    usageValue = p?.usage;
  } else if (r?.type === "event_msg" && p?.type === "token_count") {
    if (p.info == null) return null; // A quota-only notification.
    const info = object(p.info);
    if (!info) return skip(state);
    const limit = info.model_context_window;
    if (integer(limit) && limit > 0) window = limit;
    if (state.exactMode) return enrichWindow(state, window, nowMs, lookup);
    const total = object(info.total_token_usage)?.total_tokens;
    if (!integer(total)) return skip(state);
    if (total <= state.highWater) return null;
    state.highWater = total;
    candidates.length = 0;
    if (info.last_token_usage == null) return null; // Cumulative-only history.
    usageValue = info.last_token_usage;
    id = `${sessionId}:delta:${ref.offset}`;
  } else {
    return null;
  }

  const usage = readUsage(usageValue);
  const endedAt = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
  if (!id || !usage || !integer(endedAt)) return skip(state);
  const turnId = turn ?? state.activeTurn;
  const model = explicitModel ?? (turn ? state.modelByTurn[turn] : state.activeModel) ?? "codex";
  const stored = storedCall(id);
  const deletedAt = deletedVersion(id);
  const nextVersion = Math.max(nowMs, (stored?.updated_at ?? -1) + 1, deletedAt + 1);
  const cached = state.lastResponse;
  const previous = stored ?? (cached?.call_id === id && cached.updated_at > deletedAt ? cached : null);
  let row: ModelCallRow;
  if (previous) {
    if (previous.session_id !== sessionId || previous.usage_quality !== (exact ? "exact" : "delta")) return skip(state);
    // A repeated observation can supply a previously missing turn or model.
    // Its new line position and timestamp do not describe a new call.
    row = { ...previous };
    if (!row.turn_id && turn) row.turn_id = turn;
    if (row.model === "codex" && (turnId === row.turn_id || explicitModel)) row.model = model;
    if (row.model !== previous.model || row.turn_id !== previous.turn_id) row.updated_at = nextVersion;
  } else {
    row = {
      provider: "openai", call_id: id, session_id: sessionId, agent_id: agentIdFor(state.ownerThreadId),
      turn_id: turnId, model, granularity: "call", usage_quality: exact ? "exact" : "delta", ...usage,
      started_at: null, ended_at: endedAt, latency_ms: null, latency_source: null,
      request_count: null, model_usage: null, stop_reason: null, skill: null, attribution_plugin: null,
      service_tier: null, speed: null, cache_write_1h_tokens: null, context_tokens: null, context_window: window,
      preview: null, source_ref: JSON.stringify(ref), origin, updated_at: nextVersion,
    };
  }
  const usageSource = JSON.stringify(ref);
  let reply = exact ? selectCodexReply(interval, ref, row) : undefined;
  // Only the original accounting line can supply an implicit reply on replay.
  // A later duplicate may add a reply only with an explicit response ID.
  const originalLine = row.source_ref === usageSource || (!!reply && row.source_ref === JSON.stringify(reply.ref));
  if (!originalLine && !reply?.responseId) reply = undefined;
  if (!reply && previous && !stored) reply = state.lastReply;
  if (row.ended_at < nowMs - PREVIEW_MAX_AGE_MS) row.preview = null;
  else if (reply && row.preview === null) {
    row.preview = replyPreview(reply, state, lookup);
    if (row.preview !== null) {
      row.source_ref = JSON.stringify(reply.ref);
      if (previous && (stored || previous.source_ref !== row.source_ref)) row.updated_at = nextVersion;
    }
  }
  if (validateSyncRow("model_calls", row)) return skip(state);
  if (exact) {
    state.exactMode = true;
    // An old duplicate must not claim the next count from a newer response.
    const originalAfterLast = ref.offset > state.lastResponseOffset && originalLine;
    if (!previous || id === state.lastResponse?.call_id || originalAfterLast) {
      if (state.lastResponse?.call_id !== id) state.lastResponseOffset = ref.offset;
      if (id !== state.lastResponse?.call_id) state.lastReply = undefined;
      if (reply && row.preview !== null && row.source_ref === JSON.stringify(reply.ref)) state.lastReply = reply;
      state.lastResponse = { ...row, preview: null };
      state.pendingResponseId = row.context_window === null ? id : null;
    }
  }
  return row;
}

function epochMs(seconds: unknown): number | null {
  if (typeof seconds !== "number") return null;
  const ms = seconds * 1000;
  return integer(ms) ? ms : null;
}

export function decodeCodexTurn(
  record: unknown, state: CodexState, origin: RowOrigin, nowMs = Date.now(),
): TurnRow | null {
  const r = object(record);
  const p = object(r?.payload);
  if (r?.type !== "event_msg" || !p || !ownsCodexRecord(record, state.ownerThreadId, null)) return null;
  const starting = p.type === "task_started";
  if (!starting && p.type !== "task_complete" && p.type !== "turn_aborted") return null;
  const nativeTurn = text(p.turn_id);
  if (!nativeTurn) return null;

  const sessionId = sessionIdFor(state.ownerThreadId);
  const id = turnIdFor(sessionId, nativeTurn);
  const stored = getDb().prepare(`SELECT ${recordProjections.turns} FROM turns
    WHERE machine_id = ? AND provider = 'openai' AND turn_id = ?`).get(LOCAL_MACHINE_ID, id) as TurnRow | undefined;
  // Older checkpoints predate turn tracking. Only open starts travel in the cursor.
  const starts = state.turnStarts ??= {};
  const parsed = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
  const timestamp = integer(parsed) ? parsed : null;
  const startedAt = stored?.started_at ?? starts[id] ?? epochMs(p.started_at) ?? (starting ? timestamp : null);
  if (startedAt === null) return null;

  const row: TurnRow = stored ? { ...stored } : {
    provider: "openai", turn_id: id, session_id: sessionId, agent_id: agentIdFor(state.ownerThreadId),
    started_at: startedAt, ended_at: null, duration_ms: null, ttft_ms: null, outcome: "running",
    compact_pre_tokens: null, compact_post_tokens: null, hook_ms: null, tracker_hook_ms: null,
    origin, updated_at: nowMs,
  };
  if (starting) {
    if (row.outcome === "running") starts[id] = startedAt;
    if (stored) return stored; // Replaying a start must not reopen a completed turn.
  } else {
    delete starts[id];
    const nativeEnd = p.type === "turn_aborted" ? p.aborted_at ?? p.completed_at : p.completed_at;
    row.ended_at = epochMs(nativeEnd) ?? timestamp ?? row.ended_at;
    if (integer(p.duration_ms)) row.duration_ms = p.duration_ms;
    if (integer(p.time_to_first_token_ms)) row.ttft_ms = p.time_to_first_token_ms;
    row.outcome = p.type === "turn_aborted" ? "aborted" : "completed";
    if (p.type === "task_complete" && p.error) row.outcome = "error";
    if (stored && stored.ended_at === row.ended_at && stored.duration_ms === row.duration_ms &&
        stored.ttft_ms === row.ttft_ms && stored.outcome === row.outcome) return stored;
  }
  row.origin = stored?.origin === "live" ? "live" : origin;
  row.updated_at = Math.max(nowMs, (stored?.updated_at ?? -1) + 1, deletedVersion(id, "turns") + 1);
  return row;
}

function stepOutcome(status: string | null, exit: number | null, isError: unknown): ToolStepRow["outcome"] {
  switch (status?.toLowerCase()) {
    case "cancelled":
    case "canceled": return "cancelled";
    case "failed": return "error";
  }
  if (isError === true || (exit !== null && exit !== 0)) return "error";
  if (exit === 0 || isError === false || status?.toLowerCase() === "completed") return "ok";
  return "unknown";
}

function skipStep(state: CodexState): null {
  state.skippedStepRecords = (state.skippedStepRecords ?? 0) + 1;
  return null;
}

export function decodeCodexStep(
  record: unknown, ref: SourceRef, state: CodexState, origin: RowOrigin, nowMs = Date.now(),
): ToolStepRow | null {
  const r = object(record);
  const p = object(r?.payload);
  if (r?.type !== "event_msg" || p?.type !== "item_completed" || !ownsCodexRecord(record, state.ownerThreadId, null)) return null;
  const item = object(p.item);
  if (!item) return skipStep(state);
  const turn = text(p.turn_id);
  const responseId = text(item.response_id) ?? text(p.response_id);
  const candidates = state.replyCandidates ??= [];
  if (turn) resetReplyTurn(candidates, turn, false);
  if (item.type === "AgentMessage") {
    const candidate = codexReplyCandidate(record, ref);
    if (candidate) candidates.push(candidate);
    return null;
  }

  let name: string | null;
  let input: unknown;
  let result: unknown;
  let files: string | null = null;
  let server: string | null = null;
  let exit: number | null = null;
  let isError: unknown;
  switch (item.type) {
    case "CommandExecution":
      name = "exec";
      if (typeof item.command === "string" || (Array.isArray(item.command) && item.command.every(v => typeof v === "string"))) {
        input = item.command;
      }
      if (typeof item.aggregated_output === "string") result = item.aggregated_output;
      if (typeof item.exit_code === "number" && Number.isSafeInteger(item.exit_code)) exit = item.exit_code;
      break;
    case "McpToolCall": {
      name = text(item.tool);
      server = text(item.server);
      input = item.arguments;
      const response = object(item.result);
      result = response?.content;
      isError = response?.isError;
      break;
    }
    case "FileChange": {
      name = "apply_patch";
      const changes = object(item.changes);
      if (changes) {
        const paths = Object.keys(changes);
        input = paths;
        files = JSON.stringify(paths.map(maskSecrets));
      }
      const output: { stdout?: string; stderr?: string } = {};
      if (typeof item.stdout === "string") output.stdout = item.stdout;
      if (typeof item.stderr === "string") output.stderr = item.stderr;
      if (Object.keys(output).length) result = output;
      break;
    }
    case "Extension":
      if (item.kind !== "web.search") return skipStep(state);
      name = "web_search";
      if (typeof item.query === "string") input = item.query;
      result = item.results;
      break;
    case "UserMessage":
    case "Reasoning":
    case "SubAgentActivity":
      return null;
    default:
      return skipStep(state);
  }

  const id = text(item.id) ?? text(item.call_id) ?? text(p.call_id);
  if (!id || !name) return skipStep(state);
  const sessionId = sessionIdFor(state.ownerThreadId);
  const start = integer(p.started_at_ms) ? p.started_at_ms : null;
  const end = integer(p.completed_at_ms) ? p.completed_at_ms : null;
  const timestamp = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
  const endedAt = end ?? (integer(timestamp) ? timestamp : null);
  const native = object(item.duration);
  const nativeMs = integer(native?.secs) && integer(native?.nanos) && native.nanos < 1e9
    ? native.secs * 1000 + Math.round(native.nanos / 1e6) : null;
  const elapsed = end !== null && start !== null && end >= start ? end - start : null;
  const fresh = (endedAt ?? start ?? -Infinity) >= nowMs - PREVIEW_MAX_AGE_MS;
  const inputDetail = toPreview(input);
  const resultDetail = toPreview(result);
  const row: ToolStepRow = {
    provider: "openai", session_id: sessionId, agent_id: agentIdFor(state.ownerThreadId),
    step_id: id, turn_id: turn ? turnIdFor(sessionId, turn) : null, call_id: responseId,
    tool_name: name, mcp_server: server, skill: null, child_agent_id: null,
    started_at: start, ended_at: endedAt, duration_ms: integer(nativeMs) ? nativeMs : elapsed,
    duration_source: integer(nativeMs) ? "native" : elapsed !== null ? "timestamps" : null,
    outcome: stepOutcome(text(item.status), exit, isError), exit_code: exit,
    input_preview: fresh ? inputDetail.preview : null, result_preview: fresh ? resultDetail.preview : null,
    input_bytes: inputDetail.bytes, result_bytes: resultDetail.bytes, files_affected: files,
    source_ref: JSON.stringify(ref), origin, updated_at: nowMs,
  };
  if (validateSyncRow("tool_steps", row)) return skipStep(state);
  const stored = getDb().prepare(`SELECT ${recordProjections.tool_steps} FROM tool_steps
    WHERE machine_id = ? AND provider = 'openai' AND step_id = ?`).get(LOCAL_MACHINE_ID, id) as ToolStepRow | undefined;
  if (stored) {
    if (stored.session_id !== sessionId || stored.tool_name !== name) return skipStep(state);
    // Re-observations can add measurements, but keep the original completed item.
    const merged = { ...stored };
    let changed = false;
    for (const key of Object.keys(row) as (keyof ToolStepRow)[]) {
      if (stored[key] === null && row[key] !== null) {
        Object.assign(merged, { [key]: row[key] });
        changed = true;
      }
    }
    if (stored.outcome === "unknown" && row.outcome !== "unknown") {
      merged.outcome = row.outcome;
      changed = true;
    }
    const expired = (merged.ended_at ?? merged.started_at ?? -Infinity) < nowMs - PREVIEW_MAX_AGE_MS;
    if (expired) {
      merged.input_preview = null;
      merged.result_preview = null;
    }
    if (!changed) return merged;
    Object.assign(row, merged);
  }
  row.updated_at = Math.max(nowMs, (stored?.updated_at ?? -1) + 1, deletedVersion(id, "tool_steps") + 1);
  return row;
}
