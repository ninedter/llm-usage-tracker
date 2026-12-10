import { getDb } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { agentIdFor, ownsCodexRecord, sessionIdFor, turnIdFor } from "@/lib/providers/codex-rollout";
import { validateSyncRow } from "@/lib/sync/types";
import type { ModelCallRow, RowOrigin, SourceRef } from "@/types";
import { encodeDeletionKey } from "./deletion-key";
import { recordProjections } from "./store";

export interface CodexState {
  ownerThreadId: string;
  activeTurn: string | null;
  activeModel: string;
  modelByTurn: Record<string, string>;
  highWater: number;
  exactMode: boolean;
  lastResponse: ModelCallRow | null;
  lastResponseOffset: number;
  pendingResponseId: string | null;
  skippedUsageRecords: number;
}

export function newCodexState(threadId: string): CodexState {
  return {
    ownerThreadId: threadId, activeTurn: null, activeModel: "codex", modelByTurn: {},
    highWater: 0, exactMode: false, lastResponse: null, lastResponseOffset: -1,
    pendingResponseId: null, skippedUsageRecords: 0,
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

function deletedVersion(id: string): number {
  const deletedAt = getDb().prepare(`SELECT deleted_at FROM sync_deletions
    WHERE machine_id = ? AND table_name = 'model_calls' AND row_key = ?`)
    .pluck().get(LOCAL_MACHINE_ID, encodeDeletionKey("model_calls", ["openai", id])) as number | undefined;
  return deletedAt ?? -1;
}

function enrichWindow(state: CodexState, window: number | null, nowMs: number): ModelCallRow | null {
  const pending = state.lastResponse;
  if (!pending || pending.call_id !== state.pendingResponseId || window === null) return null;
  state.pendingResponseId = null;
  const stored = storedCall(pending.call_id);
  if (stored && stored.session_id !== pending.session_id) return skip(state);
  const base = stored ?? pending;
  state.lastResponse = base.context_window !== null ? base : {
    ...base, context_window: window, updated_at: Math.max(nowMs, (stored?.updated_at ?? -1) + 1, deletedVersion(pending.call_id) + 1),
  };
  return state.lastResponse;
}

export function decodeCodexUsage(
  record: unknown, ref: SourceRef, state: CodexState, origin: RowOrigin, nowMs = Date.now(),
): ModelCallRow | null {
  if (!ownsCodexRecord(record, state.ownerThreadId, null)) return null;
  const r = object(record);
  const p = object(r?.payload);
  const sessionId = sessionIdFor(state.ownerThreadId);
  const nativeTurn = text(p?.turn_id);
  const turn = nativeTurn ? turnIdFor(sessionId, nativeTurn) : null;
  const explicitModel = text(p?.model);

  if (r?.type === "turn_context") {
    state.activeTurn = turn;
    state.activeModel = explicitModel ?? (turn && state.modelByTurn[turn]) ?? "codex";
    if (turn && explicitModel) state.modelByTurn[turn] = explicitModel;
    return null;
  }

  const exact = r?.type === "token_usage_record";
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
    if (state.exactMode) return enrichWindow(state, window, nowMs);
    const total = object(info.total_token_usage)?.total_tokens;
    if (!integer(total)) return skip(state);
    if (total <= state.highWater) return null;
    state.highWater = total;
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
  if (validateSyncRow("model_calls", row)) return skip(state);
  if (exact) {
    state.exactMode = true;
    // An old duplicate must not claim the next count from a newer response.
    const originalAfterLast = ref.offset > state.lastResponseOffset && row.source_ref === JSON.stringify(ref);
    if (!previous || id === state.lastResponse?.call_id || originalAfterLast) {
      if (state.lastResponse?.call_id !== id) state.lastResponseOffset = ref.offset;
      state.lastResponse = row;
      state.pendingResponseId = row.context_window === null ? id : null;
    }
  }
  return row;
}
