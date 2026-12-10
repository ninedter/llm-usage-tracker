import { dirname, join } from "node:path";
import type { ModelCallRow, RowOrigin } from "@/types";
import { toPreview } from "./redact";

const modelName = /^[A-Za-z0-9][A-Za-z0-9 ._:/()+-]{0,63}$/;
const previewAgeMs = 30 * 86_400_000;
const joinWindowMs = 5000;

interface TokenCounts {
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

function tokenCounts(block: Record<string, unknown> | null): TokenCounts | null {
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

function tokenKey({ input, output, cached, created, reasoning }: TokenCounts): string {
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
    const previous = update ? undefined : stored?.get(callId);
    const reply = update?.reply;
    const fresh = turn.endedAt >= opts.now - previewAgeMs;
    const sourceRef = reply ? JSON.stringify({ path: updatesPath, offset: reply.offset, line: reply.line }) : usageRef;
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
      preview: fresh ? (reply ? toPreview(reply.text).preview : previous?.preview ?? null) : null,
      source_ref: previous?.source_ref === undefined ? sourceRef : previous.source_ref,
      origin: opts.origin(turn.endedAt), updated_at: opts.now,
    };
  });
}
