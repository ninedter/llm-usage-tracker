import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { grokCallRows, grokCtx, readUsageTurns, type GrokApiRow } from "../grok-calls";

const day = 86_400_000;
const endedAt = "2026-12-10T10:00:30.250000+00:00";
const end = Date.parse(endedAt);
const now = end + 20 * day;
const build = "grok-4.7-build";
const fast = "grok-4.7-fast";
function tokens(inputTokens: number, outputTokens: number, cachedReadTokens = 0, reasoningTokens = 0) {
  return { inputTokens, outputTokens, cachedReadTokens, cacheCreationTokens: 0, reasoningTokens };
}
const counts = tokens(1000, 100, 400, 60);
const first = { turnNumber: 1, endedAt, ...counts, modelCalls: 3, modelUsage: { [build]: counts } };
const second = { ...first, ...tokens(50, 5), turnNumber: 2, modelUsage: { [fast]: tokens(20, 2), [build]: tokens(30, 3) } };
const third = { ...first, ...tokens(10, 1), turnNumber: 3, modelUsage: {}, primaryModelId: "invalid!" };
const api: GrokApiRow = {
  at: 1796896830 * 1000, input: 1000, output: 100, cached: 400, created: 0, reasoning: 60, apiDurationMs: 8200,
  reply: null,
};
const eventTurns = new Map([[1, 0]]);
const opts = { path: "proj/g1/usage.json", now, origin: () => "live" as const };
const usageRef = { path: opts.path, line: 0, offset: 0 };
const replyRef = { path: "proj/g1/updates.jsonl", line: 7, offset: 350 };

describe("Grok per-turn calls", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });

  it("maps usage.json turns to one call per turn", () => {
    const ctx = grokCtx("g1");
    expect(ctx).toEqual({ rawId: "g1", sessionId: "grok:g1", agentId: "grok:g1" });
    const turns = readUsageTurns({ turns: [first, second, third, { ...first, turnNumber: 4, endedAt: undefined }] });
    const rows = grokCallRows(turns, ctx, [api], eventTurns, opts);
    expect(rows.map(r => r.call_id)).toEqual(["grok:g1:turn:0", "grok:g1:turn:u2", "grok:g1:turn:u3"]);
    expect(rows[0]).toMatchObject({
      provider: "xai", session_id: "grok:g1", agent_id: "grok:g1", turn_id: "grok:g1:turn:0",
      granularity: "turn", model: build, ended_at: end, input_tokens: 600, output_tokens: 100,
      cache_read_tokens: 400, cache_write_tokens: 0, reasoning_tokens: 60, request_count: 3,
      model_usage: null, usage_quality: "exact", latency_ms: 8200, latency_source: "turn_api_duration",
      started_at: null, updated_at: now, origin: "live", preview: null,
    });
    expect(JSON.parse(rows[0].source_ref!)).toEqual(usageRef);
    expect(rows[1]).toMatchObject({ model: "mixed:grok-4.7-build+grok-4.7-fast", turn_id: null, latency_ms: null, input_tokens: 50 });
    expect(JSON.parse(rows[1].model_usage!)).toEqual({
      [build]: { input: 30, output: 3, cache_read: 0, cache_write: 0, reasoning: 0 },
      [fast]: { input: 20, output: 2, cache_read: 0, cache_write: 0, reasoning: 0 },
    });
    expect(rows[2]).toMatchObject({ model: "unsplit", model_usage: null });
  });

  it("retains the call id when a turn is rewritten with a second model", () => {
    const previous = { ...second, modelUsage: { [build]: tokens(50, 5) } };
    const rowFor = (turn: unknown) => grokCallRows(readUsageTurns({ turns: [turn] }), grokCtx("g1"), [], eventTurns, opts)[0];
    expect(rowFor(previous)).toMatchObject({ model: build, call_id: "grok:g1:turn:u2", model_usage: null });
    const rewritten = { ...second, ...tokens(60, 5, 10, 2), cacheCreationTokens: 7,
      modelUsage: { [fast]: tokens(20, 2), [build]: { ...tokens(40, 3, 10, 2), cacheCreationTokens: 7 } } };
    const row = rowFor(rewritten);
    expect(row).toMatchObject({ call_id: rowFor(previous).call_id, input_tokens: 50, cache_read_tokens: 10 });
    expect(JSON.parse(row.model_usage!)[build]).toEqual({ input: 30, output: 3, cache_read: 10, cache_write: 7, reasoning: 2 });
  });

  it("skips invalid and duplicate turns and leaves invalid splits unpriced", () => {
    const invalid = [{ cachedReadTokens: 1001 }, { outputTokens: -1 }, { inputTokens: 1.5 },
      { modelCalls: Number.MAX_SAFE_INTEGER + 1 }, { reasoningTokens: 101 }, { turnNumber: -1 }];
    const turns = readUsageTurns({ turns: [...invalid.map(fields => ({ ...first, ...fields })), first, first,
      { ...second, modelUsage: { "bad!": tokens(20, 2), [build]: tokens(30, 3) } }] });
    expect(turns.map(t => [t.number, t.model])).toEqual([[1, build], [2, "unsplit"]]);
  });

  it("joins seconds-valued updates after normalization only for a unique five-counter match", () => {
    const turns = readUsageTurns({ turns: [first] });
    const rowsFor = (updates: GrokApiRow[]) => grokCallRows(turns, grokCtx("g1"), updates, eventTurns, opts);
    expect(rowsFor([api])[0].latency_ms).toBe(8200);
    for (const offset of [-5000, 5000]) expect(rowsFor([{ ...api, at: end + offset }])[0].latency_ms).toBe(8200);
    for (const offset of [-5001, 5001]) expect(rowsFor([{ ...api, at: end + offset }])[0].latency_ms).toBeNull();
    for (const key of ["input", "output", "cached", "created", "reasoning"] as const) {
      expect(rowsFor([{ ...api, [key]: api[key] + 1 }])[0].latency_ms).toBeNull();
    }
    expect(rowsFor([api, api])[0].latency_ms).toBeNull();
    const ambiguous = readUsageTurns({ turns: [first, { ...first, turnNumber: 2 }] });
    expect(grokCallRows(ambiguous, grokCtx("g1"), [api], eventTurns, opts).map(r => r.latency_ms)).toEqual([null, null]);
  });

  it("keeps a verified latency and reply reference across replays, and expires the preview", () => {
    const turns = readUsageTurns({ turns: [first] });
    const text = "Test reply sk-ant-" + "X".repeat(48) + " " + "a".repeat(2200);
    const reply = { text, bytes: Buffer.byteLength(text), line: 7, offset: 350 };
    const row = grokCallRows(turns, grokCtx("g1"), [{ ...api, reply }], eventTurns, opts)[0];
    expect(row.preview).toBe(("Test reply [REDACTED] " + "a".repeat(2200)).slice(0, 2000));
    expect(JSON.parse(row.source_ref!)).toEqual(replyRef);
    const stored = new Map([[row.call_id, row]]);
    expect(grokCallRows(turns, grokCtx("g1"), [], eventTurns, opts, stored)[0]).toEqual(row);
    const later = end + 40 * day;
    vi.setSystemTime(later);
    for (const updates of [[], [{ ...api, reply }]]) {
      const origin = vi.fn(() => "backfill" as const);
      const [old] = grokCallRows(turns, grokCtx("g1"), updates, eventTurns, { ...opts, now: later, origin }, stored);
      expect(old).toMatchObject({ call_id: row.call_id, preview: null, input_tokens: 600, latency_ms: 8200,
        source_ref: row.source_ref, origin: "backfill", updated_at: later });
      expect(origin).toHaveBeenCalledWith(end);
    }
  });
});
