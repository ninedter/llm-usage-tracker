import { dirname, join } from "node:path";
import type { ModelCallRow, RowOrigin, ToolStepRow, TurnRow } from "@/types";
import { toPreview } from "./redact";

const modelName = /^[A-Za-z0-9][A-Za-z0-9 ._:/()+-]{0,63}$/;
const previewAgeMs = 30 * 86_400_000;
const joinWindowMs = 5000;

export interface TokenCounts {
  input: number; // As reported, including cached reads, for matching updates.
  output: number;
  cached: number;
  created: number;
  reasoning: number;
}

export interface GrokCtx {
  rawId: string;
  sessionId: string;
  agentId: string;
}

export interface GrokApiRow extends TokenCounts {
  at: number;
  apiDurationMs: number;
  reply: { text: string; bytes: number; offset: number; line: number } | null;
}

export interface GrokUsageTurn extends TokenCounts {
  number: number;
  endedAt: number;
  model: string;
  modelUsage: string | null;
  modelCalls: number | null;
}

interface StoredCall {
  latency_ms: number | null;
  latency_source: string | null;
  preview?: string | null;
  source_ref?: string | null;
}

export function grokCtx(rawId: string): GrokCtx {
  const sessionId = `grok:${rawId}`;
  return { rawId, sessionId, agentId: sessionId };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function tokenCounts(block: Record<string, unknown> | null): TokenCounts | null {
  if (!block) return null;
  const { inputTokens: input, outputTokens: output, cachedReadTokens: cached,
    cacheCreationTokens: created, reasoningTokens: reasoning } = block;
  if (!count(input) || !count(output) || !count(cached) || !count(created) || !count(reasoning)
    || cached > input || reasoning > output) return null;
  return { input, output, cached, created, reasoning };
}

function modelSplit(value: unknown, totals: TokenCounts) {
  const blocks = record(value) ?? {};
  const names = Object.keys(blocks).sort();
  const unsplit = { model: "unsplit", modelUsage: null };
  if (!names.length) return unsplit;

  const sum: TokenCounts = { input: 0, output: 0, cached: 0, created: 0, reasoning: 0 };
  const split: Record<string, { input: number; output: number; cache_read: number; cache_write: number; reasoning: number }> = {};
  for (const name of names) {
    const block = tokenCounts(record(blocks[name]));
    if (!modelName.test(name) || !block) return unsplit;
    sum.input += block.input;
    sum.output += block.output;
    sum.cached += block.cached;
    sum.created += block.created;
    sum.reasoning += block.reasoning;
    split[name] = { input: block.input - block.cached, output: block.output, cache_read: block.cached,
      cache_write: block.created, reasoning: block.reasoning };
  }
  // Partial splits would price fewer tokens than the turn reports.
  if (tokenKey(sum) !== tokenKey(totals)) return unsplit;
  if (names.length === 1) return { model: names[0], modelUsage: null };
  return { model: `mixed:${names.join("+")}`, modelUsage: JSON.stringify(split) };
}

export function readUsageTurns(usage: unknown): GrokUsageTurn[] {
  const entries = record(usage)?.turns;
  if (!Array.isArray(entries) || entries.length > 100_000) return [];
  const turns: GrokUsageTurn[] = [];
  const seen = new Set<number>();
  for (const entry of entries) {
    const turn = record(entry);
    if (!turn || !count(turn.turnNumber) || seen.has(turn.turnNumber)
      || typeof turn.endedAt !== "string" || turn.endedAt.length > 64) continue;
    const endedAt = Date.parse(turn.endedAt);
    const tokens = tokenCounts(turn);
    const modelCalls = turn.modelCalls ?? null;
    if (!count(endedAt) || !tokens || (modelCalls !== null && !count(modelCalls))) continue;
    turns.push({ number: turn.turnNumber, endedAt, ...tokens, modelCalls, ...modelSplit(turn.modelUsage, tokens) });
    seen.add(turn.turnNumber);
  }
  return turns;
}

export function tokenKey({ input, output, cached, created, reasoning }: TokenCounts): string {
  return `${input}/${output}/${cached}/${created}/${reasoning}`;
}

function matchUpdates(turns: GrokUsageTurn[], api: GrokApiRow[]): Map<GrokUsageTurn, GrokApiRow> {
  const byTokens = new Map<string, GrokApiRow[]>();
  for (const update of api) {
    const key = tokenKey(update);
    const bucket = byTokens.get(key);
    if (bucket) bucket.push(update);
    else byTokens.set(key, [update]);
  }

  const matches = new Map<GrokUsageTurn, GrokApiRow>();
  const turnCounts = new Map<GrokApiRow, number>();
  for (const turn of turns) {
    const candidates = (byTokens.get(tokenKey(turn)) ?? []).filter(update => Math.abs(update.at - turn.endedAt) <= joinWindowMs);
    if (candidates.length === 1) matches.set(turn, candidates[0]);
    // Even a turn with multiple candidates makes each of its updates ambiguous for other turns.
    for (const update of candidates) turnCounts.set(update, (turnCounts.get(update) ?? 0) + 1);
  }
  for (const [turn, update] of matches) {
    if (turnCounts.get(update) !== 1) matches.delete(turn);
  }
  return matches;
}

type TurnEnd = Pick<GrokUsageTurn, "number" | "endedAt">;

function onlyTurnInWindow(sorted: TurnEnd[], endedAt: number): TurnEnd | undefined {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sorted[mid].endedAt < endedAt - joinWindowMs) lo = mid + 1;
    else hi = mid;
  }
  const upper = endedAt + joinWindowMs;
  const first = sorted[lo];
  const next = sorted[lo + 1];
  if (first && first.endedAt <= upper && (!next || next.endedAt > upper)) return first;
}

export function mapGrokTurns(usage: TurnEnd[], ends: Record<string, number>): Map<number, number> {
  const events = Object.entries(ends).map(([n, endedAt]) => ({ number: Number(n), endedAt }));
  const byTime = (a: TurnEnd, b: TurnEnd) => a.endedAt - b.endedAt;
  events.sort(byTime);
  const sortedUsage = [...usage].sort(byTime);
  const matches = new Map<number, number>();
  for (const turn of usage) {
    const event = onlyTurnInWindow(events, turn.endedAt);
    if (event && onlyTurnInWindow(sortedUsage, event.endedAt) === turn) matches.set(turn.number, event.number);
  }
  return matches;
}

export function grokCallRows(
  turns: GrokUsageTurn[], ctx: GrokCtx, api: GrokApiRow[], eventTurnByUsage: Map<number, number>,
  opts: { path: string; now: number; origin: (endedAt: number) => RowOrigin },
  stored?: Map<string, StoredCall>,
): ModelCallRow[] {
  const matches = matchUpdates(turns, api);
  const usageRef = JSON.stringify({ path: opts.path, offset: 0, line: 0 });
  const updatesPath = join(dirname(opts.path), "updates.jsonl");
  return turns.map(turn => {
    const eventNumber = eventTurnByUsage.get(turn.number);
    const turnId = eventNumber === undefined ? null : `${ctx.sessionId}:turn:${eventNumber}`;
    const callId = turnId ?? `${ctx.sessionId}:turn:u${turn.number}`;
    const update = matches.get(turn);
    const storedCall = stored?.get(callId);
    // Latency stays with the matched update. Preview and source_ref still fall back to the stored call.
    const previous = update ? undefined : storedCall;
    const reply = update?.reply ?? null;
    const fresh = turn.endedAt >= opts.now - previewAgeMs;
    const hasRange = reply !== null;
    const sourceRef = hasRange
      ? JSON.stringify({ path: updatesPath, offset: reply.offset, line: reply.line })
      : storedCall?.source_ref !== undefined ? storedCall.source_ref : usageRef;
    const previousSource = previous?.latency_source;
    const latencySource = previousSource === "turn_api_duration" || previousSource === "api_request" || previousSource === "hook"
      ? previousSource : null;
    return {
      provider: "xai", session_id: ctx.sessionId, agent_id: ctx.agentId, turn_id: turnId, call_id: callId,
      granularity: "turn", model: turn.model, model_usage: turn.modelUsage, request_count: turn.modelCalls,
      started_at: null, ended_at: turn.endedAt, latency_ms: update?.apiDurationMs ?? previous?.latency_ms ?? null,
      latency_source: update ? "turn_api_duration" : latencySource,
      input_tokens: turn.input - turn.cached, output_tokens: turn.output, cache_read_tokens: turn.cached,
      cache_write_tokens: turn.created, reasoning_tokens: turn.reasoning, usage_quality: "exact",
      cache_write_1h_tokens: null, stop_reason: null, skill: null, attribution_plugin: null,
      service_tier: null, speed: null, context_tokens: null, context_window: null,
      preview: !fresh ? null : reply?.text ? toPreview(reply.text).preview : storedCall?.preview ?? null,
      source_ref: sourceRef,
      origin: opts.origin(turn.endedAt), updated_at: opts.now,
    };
  });
}

export type StepPatch = Partial<ToolStepRow> & { step_id: string };
export interface GrokUpdateState {
  reply: GrokApiRow["reply"];
}
export const EMPTY_UPDATE_STATE: GrokUpdateState = { reply: null };

const toolName = /^[a-z\d][a-z\d_.:-]{0,95}$/i;
const replyBufferLimit = 8000;

function updateTime(row: Record<string, unknown>): number | null {
  const { timestamp_us, timestamp } = row;
  if (count(timestamp_us)) return Math.floor(timestamp_us / 1000);
  if (typeof timestamp !== "number") return null;
  const ms = Math.floor(timestamp < 1e11 ? timestamp * 1000 : timestamp);
  return count(ms) ? ms : null;
}

function collectToolUpdate(
  steps: Map<string, StepPatch>, update: Record<string, unknown>, ctx: GrokCtx,
  ts: number | null, fresh: boolean, ref: { path: string; offset: number; line: number }, now: number,
) {
  const id = update.toolCallId;
  if (typeof id !== "string" || !id) return;
  const started = update.sessionUpdate === "tool_call" || update.rawInput !== undefined;
  const completed = update.status === "completed";
  if (!started && !completed) return;

  const step = steps.get(id) ?? { step_id: id, provider: "xai", session_id: ctx.sessionId,
    agent_id: ctx.agentId, updated_at: now };
  if (started && step.started_at === undefined) {
    const meta = record(record(update._meta)?.["x.ai/tool"]);
    const name = meta?.name;
    step.tool_name = typeof name === "string" && toolName.test(name) ? name : "other";
    step.mcp_server = step.tool_name.startsWith("mcp__") && typeof meta?.namespace === "string"
      && toolName.test(meta.namespace) ? meta.namespace : null;
    step.started_at = ts;
    step.source_ref = JSON.stringify(ref);
    step.outcome ??= "running";
    step.ended_at ??= null;
    step.result_preview ??= null;
  }
  if (started && step.input_bytes == null) {
    const input = toPreview(update.rawInput);
    step.input_bytes = input.bytes;
    step.input_preview = fresh ? input.preview : null;
  }
  if (completed) {
    const result = toPreview(update.rawOutput);
    step.outcome = "ok";
    step.ended_at = ts;
    step.result_bytes = result.bytes;
    step.result_preview = fresh ? result.preview : null;
  }
  steps.set(id, step);
}

/** One updates.jsonl line as its row and its `params.update` object; null when it is not one. */
export function grokUpdateLine(raw: string): { row: Record<string, unknown>; update: Record<string, unknown> } | null {
  let row: Record<string, unknown> | null;
  try {
    row = record(JSON.parse(raw));
  } catch {
    return null;
  }
  const update = record(record(row?.params)?.update);
  return row && update ? { row, update } : null;
}

/** The public reply text an `agent_message_chunk` update carries; null for any other update. */
export function grokReplyChunk(update: Record<string, unknown>): string | null {
  if (update.sessionUpdate !== "agent_message_chunk") return null;
  const content = record(update.content);
  return content?.type === "text" && typeof content.text === "string" && content.text ? content.text : null;
}

export function parseGrokUpdates(
  text: string, at: { offset: number; line: number }, state: GrokUpdateState, ctx: GrokCtx,
  opts: { path: string; now: number },
): { steps: StepPatch[]; api: GrokApiRow[]; state: GrokUpdateState } {
  const steps = new Map<string, StepPatch>();
  const api: GrokApiRow[] = [];
  let reply = state.reply && { ...state.reply };
  let { offset, line } = at;
  for (const raw of text.split("\n")) {
    const rowOffset = offset;
    const rowLine = line++;
    offset += Buffer.byteLength(raw) + 1;
    if (!/"(?:toolCallId|agent_message_chunk|turn_completed)"/.test(raw)) continue;
    const parsed = grokUpdateLine(raw);
    if (!parsed) continue;
    const { row, update } = parsed;
    const ts = updateTime(row);
    const fresh = ts !== null && ts >= opts.now - previewAgeMs;
    switch (update.sessionUpdate) {
      case "tool_call":
      case "tool_call_update":
        collectToolUpdate(steps, update, ctx, ts, fresh, { path: opts.path, offset: rowOffset, line: rowLine }, opts.now);
        break;
      case "agent_message_chunk": {
        const chunk = grokReplyChunk(update);
        if (chunk === null) break;
        reply ??= { text: "", bytes: 0, offset: rowOffset, line: rowLine };
        reply.text += chunk.slice(0, replyBufferLimit - reply.text.length);
        reply.bytes += Buffer.byteLength(chunk);
        break;
      }
      case "turn_completed": {
        const usage = record(update.usage);
        const tokens = tokenCounts(usage);
        if (ts !== null && tokens && count(usage?.apiDurationMs)) {
          const masked = fresh && reply ? toPreview(reply.text).preview : null;
          api.push({ at: ts, ...tokens, apiDurationMs: usage.apiDurationMs,
            reply: reply ? { text: masked ?? "", bytes: reply.bytes, offset: reply.offset, line: reply.line } : null });
        }
        reply = null;
        break;
      }
    }
  }
  return { steps: [...steps.values()], api, state: { reply } };
}

export interface GrokEventState {
  open: { n: number; at: number; ttft: number | null; model: string | null } | null;
  ends: Record<string, number>;
}

export const EMPTY_EVENT_STATE: GrokEventState = { open: null, ends: {} };

function eventTurnRow(
  open: NonNullable<GrokEventState["open"]>, ctx: GrokCtx, now: number,
  ended: number | null = null, outcome: TurnRow["outcome"] = "running",
): TurnRow {
  return {
    provider: "xai", session_id: ctx.sessionId, agent_id: ctx.agentId, turn_id: `${ctx.sessionId}:turn:${open.n}`,
    started_at: open.at, ended_at: ended, duration_ms: ended === null ? null : ended - open.at,
    ttft_ms: open.ttft, outcome, compact_pre_tokens: null, compact_post_tokens: null,
    hook_ms: null, tracker_hook_ms: null,
    // The ingester applies the file's high-water mark before upsert.
    origin: "live", updated_at: now,
  };
}

export function parseGrokEvents(
  text: string, _at: { offset: number; line: number }, state: GrokEventState, ctx: GrokCtx,
  opts: { path: string; now: number },
): { steps: StepPatch[]; turns: TurnRow[]; state: GrokEventState } {
  const steps: StepPatch[] = [];
  const turns = new Map<number, TurnRow>();
  const ends = { ...state.ends };
  let open = state.open;
  for (const raw of text.split("\n")) {
    if (!raw) continue;
    let event: Record<string, unknown> | null;
    try {
      event = record(JSON.parse(raw));
    } catch {
      continue;
    }
    if (!event || typeof event.ts !== "string" || event.ts.length > 64) continue;
    const ts = Date.parse(event.ts);
    if (!count(ts)) continue;
    switch (event.type) {
      case "turn_started":
        if (!count(event.turn_number)) break;
        open = { n: event.turn_number, at: ts, ttft: null,
          model: typeof event.model_id === "string" && modelName.test(event.model_id) ? event.model_id : null };
        turns.set(open.n, eventTurnRow(open, ctx, opts.now));
        break;
      case "first_token":
        if (!open || open.ttft !== null || ts < open.at) break;
        open = { ...open, ttft: ts - open.at };
        turns.set(open.n, eventTurnRow(open, ctx, opts.now));
        break;
      case "turn_ended": {
        if (!open || ts < open.at || (event.turn_number !== undefined && event.turn_number !== open.n)) break;
        const outcome = event.outcome === "cancelled" ? "aborted" : event.outcome;
        if (outcome !== "completed" && outcome !== "aborted" && outcome !== "error") break;
        turns.set(open.n, eventTurnRow(open, ctx, opts.now, ts, outcome));
        ends[open.n] = ts;
        open = null;
        break;
      }
      case "tool_completed": {
        const id = event.tool_call_id;
        if (typeof id !== "string" || !id) break;
        const duration = count(event.duration_ms) ? event.duration_ms : null;
        const outcome = event.outcome === "success" ? "ok" : event.outcome;
        steps.push({
          provider: "xai", session_id: ctx.sessionId, agent_id: ctx.agentId, step_id: id,
          turn_id: open ? `${ctx.sessionId}:turn:${open.n}` : null,
          tool_name: typeof event.tool_name === "string" && toolName.test(event.tool_name) ? event.tool_name : "other",
          ended_at: ts, started_at: duration !== null && duration <= ts ? ts - duration : null,
          duration_ms: duration, duration_source: duration !== null ? "native" : null,
          outcome: outcome === "ok" || outcome === "error" || outcome === "cancelled" ? outcome : "unknown",
          updated_at: opts.now,
        });
        break;
      }
    }
  }
  const entries = Object.entries(ends);
  const recentEnds = entries.length > 500 ? Object.fromEntries(entries.sort((a, b) => a[1] - b[1]).slice(-500)) : ends;
  return { steps, turns: [...turns.values()], state: { open, ends: recentEnds } };
}
