import { describe, it, expect } from "vitest";
import {
  readTokenDeltas,
  splitCumulativeSnapshots,
  UNKNOWN_CODEX_MODEL,
  ZERO_TOKENS,
} from "@/lib/providers/codex-tokens";

const rec = (payload: object, type = "event_msg") => ({ timestamp: "2026-12-12T00:00:00.000Z", type, payload });
const tc = (input: number, cached: number, output: number) =>
  rec({ type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } });
const turn = (model: string) => rec({ model }, "turn_context");

describe("readTokenDeltas", () => {
  it("takes the growth of the cumulative total under the turn_context model", () => {
    const res = readTokenDeltas([turn("gpt-5.6-sol"), tc(10, 4, 2), tc(30, 12, 7)], null, ZERO_TOKENS);
    expect([...res.perModel]).toEqual([
      ["gpt-5.6-sol", { input_tokens: 18, output_tokens: 7, cache_read_tokens: 12 }],
    ]);
    expect(res.model).toBe("gpt-5.6-sol");
    expect(res.cumulative).toEqual({ input_tokens: 18, output_tokens: 7, cache_read_tokens: 12 });
  });

  // Codex counts cached tokens INSIDE input_tokens; Anthropic keeps them apart.
  it("stores input and cache_read as disjoint buckets, matching Anthropic's convention", () => {
    const res = readTokenDeltas([tc(1_000, 950, 10)], "m", ZERO_TOKENS);
    const b = res.perModel.get("m")!;
    expect(b.input_tokens).toBe(50);
    expect(b.cache_read_tokens).toBe(950);
  });

  it("never goes negative if cached somehow exceeds input", () => {
    expect(readTokenDeltas([tc(5, 9, 1)], "m", ZERO_TOKENS).perModel.get("m")!.input_tokens).toBe(0);
  });

  it("only counts what was not recorded yet, on the model carried over from the last chunk", () => {
    const res = readTokenDeltas([tc(250, 100, 30)], "gpt-5.6-sol", { input_tokens: 60, output_tokens: 9, cache_read_tokens: 40 });
    expect([...res.perModel]).toEqual([
      ["gpt-5.6-sol", { input_tokens: 90, output_tokens: 21, cache_read_tokens: 60 }],
    ]);
  });

  it("splits a model switch inside one chunk", () => {
    const res = readTokenDeltas([turn("a"), tc(100, 50, 10), turn("b"), tc(180, 90, 25)], null, ZERO_TOKENS);
    expect(Object.fromEntries(res.perModel)).toEqual({
      a: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 50 },
      b: { input_tokens: 40, output_tokens: 15, cache_read_tokens: 40 },
    });
    expect(res.model).toBe("b");
  });

  it("files tokens under the placeholder only when no model is known at all", () => {
    expect([...readTokenDeltas([tc(10, 0, 1)], null, ZERO_TOKENS).perModel.keys()]).toEqual([UNKNOWN_CODEX_MODEL]);
  });

  it("keeps the model when the chunk has no token_count, and records nothing", () => {
    const res = readTokenDeltas([turn("gpt-6.2-astra")], "gpt-6-sol", ZERO_TOKENS);
    expect(res.perModel.size).toBe(0);
    expect(res.model).toBe("gpt-6.2-astra");
  });

  it("ignores a repeated token_count that did not grow", () => {
    const prev = { input_tokens: 60, output_tokens: 9, cache_read_tokens: 40 };
    expect(readTokenDeltas([tc(100, 40, 9)], "m", prev).perModel.size).toBe(0);
  });
});

describe("splitCumulativeSnapshots", () => {
  const row = (model: string, input: number, output: number, cached: number, updated_at = 1) =>
    ({ model, input_tokens: input, output_tokens: output, cache_read_tokens: cached, updated_at });

  // Real rows from the live database for Codex session 01a23463 (2026-12-02):
  // its rollout log's final total is 40,810,889 input (39,606,144 cached) and
  // 143,250 output, so fresh input 1,204,745. The old watcher left a stale
  // gpt-6.2-astra snapshot next to a placeholder row holding the real total.
  it("folds a placeholder snapshot into the model before it, so the session matches Codex's total", () => {
    const out = splitCumulativeSnapshots([
      row(UNKNOWN_CODEX_MODEL, 1_204_745, 143_250, 39_606_144),
      row("gpt-6.2-astra", 651_765, 84_798, 20_410_240),
    ]);
    expect(out).toEqual([
      row(UNKNOWN_CODEX_MODEL, 0, 0, 0),
      row("gpt-6.2-astra", 1_204_745, 143_250, 39_606_144),
    ]);
  });

  it("turns snapshots taken across a model switch into per-model increments", () => {
    const out = splitCumulativeSnapshots([
      row("gpt-6.1-sol", 2_749_510, 694_602, 186_073_344),
      row("gpt-6-sol", 1_540_400, 253_933, 102_613_888),
    ]);
    expect(out).toEqual([
      row("gpt-6.1-sol", 1_209_110, 440_669, 83_459_456),
      row("gpt-6-sol", 1_540_400, 253_933, 102_613_888),
    ]);
    const total = out.reduce((a, r) => a + r.input_tokens, 0);
    expect(total).toBe(2_749_510); // the largest snapshot: Codex's own total
  });

  it("gives a placeholder that came first to the next named model", () => {
    const out = splitCumulativeSnapshots([row("b", 30, 3, 0), row(UNKNOWN_CODEX_MODEL, 10, 1, 0)]);
    expect(out).toEqual([row("b", 30, 3, 0), row(UNKNOWN_CODEX_MODEL, 0, 0, 0)]);
  });

  it("leaves a single row alone", () => {
    expect(splitCumulativeSnapshots([row("a", 5, 1, 2)])).toEqual([row("a", 5, 1, 2)]);
  });
});
