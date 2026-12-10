import { describe, expect, it } from "vitest";
import { validateSyncRow } from "@/lib/sync/types";
import { newClaudeState, parseClaudeLines } from "@/lib/telemetry/claude-calls";
import { apiRequest, asst, ctx, lines, NEWER, SID, SID2, T0, text, toolUse, usage } from "./fixtures/claude-lines";

describe("parseClaudeLines: calls", () => {
  it("stores one call per message.id with the last row's usage and the newer fields", () => {
    const out = parseClaudeLines(lines(
      apiRequest("req-1", T0),
      asst({ mid: "m1", at: T0 + 2813, ref: "req-1", block: text("hello"), u: usage(4, 120, 63502, 5036, NEWER), stop: null, skill: "superpowers:brainstorming" }),
      asst({ mid: "m1", at: T0 + 3209, ref: "req-1", block: toolUse("toolu_1", "Read", { file_path: "/a/b.ts" }), u: usage(4, 1031, 63502, 5036, NEWER), stop: "tool_use" }),
    ), newClaudeState(), ctx());
    expect(out.calls).toEqual([expect.objectContaining({ provider: "anthropic", call_id: "m1", session_id: SID, agent_id: SID, granularity: "call",
      request_count: null, model_usage: null, model: "claude-fable-5", started_at: T0, ended_at: T0 + 3209, latency_ms: 3209, latency_source: "api_request",
      input_tokens: 4, output_tokens: 1031, cache_read_tokens: 63502, cache_write_tokens: 5036, cache_write_1h_tokens: 5000, reasoning_tokens: 385,
      usage_quality: "exact", stop_reason: "tool_use", skill: "superpowers:brainstorming", attribution_plugin: "superpowers",
      service_tier: "standard", speed: "fast", context_tokens: 68542, context_window: null, preview: "hello", origin: "live", updated_at: T0 + 60_000 })]);
    expect(JSON.parse(out.calls[0].source_ref!)).toEqual({ path: `-Users-me-myproj/${SID}.jsonl`, offset: 1000, line: 2 });
    expect(out.info).toEqual({ cwd: "/Users/me/myproj", entrypoint: "cli" });
    expect([out.state.firstTs, out.state.lastTs]).toEqual([T0 + 2813, T0 + 3209]);
  });

  it("skips rows it cannot trust without inventing calls", () => {
    const out = parseClaudeLines(lines(
      asst({ mid: "syn", at: T0, model: "<synthetic>", u: usage(0, 0) }),            // API-error placeholder
      asst({ mid: "nou", at: T0 + 1, u: null }),                                     // no usage object
      asst({ mid: "other", at: T0 + 2, sid: SID2 }),                                 // copied row that kept the other session's id
      asst({ mid: "copy", at: T0 + 2, extra: { requestSessionId: SID2 } }),          // copied row rewritten with this session's id
      asst({ mid: "nomodel", at: T0 + 2, model: null }),                             // valid JSON, no model
      asst({ mid: "badusage", at: T0 + 2, u: "12" }),                                // usage is not an object
      "null", "[]",                                                                  // valid JSON, not a record
      '{"type":"assistant","sessionId":"' + SID + '","message":{"id":"cut"',         // half-written line
      JSON.stringify({ type: "mode", sessionId: SID }),                              // bookkeeping row
      asst({ mid: "old", at: T0 + 3, stop: null, u: { ...usage(7, 3, 20, 1), output_tokens: "3" } }),   // old CLI shape; a non-numeric counter reads as 0
    ), newClaudeState(), ctx());
    expect(out.calls.map((c) => c.call_id)).toEqual(["old"]);
    expect(out.calls[0]).toMatchObject({ stop_reason: null, started_at: null, latency_ms: null, latency_source: null, input_tokens: 7, output_tokens: 0,
      reasoning_tokens: 0, cache_write_1h_tokens: null, service_tier: null, speed: null, skill: null, attribution_plugin: null, context_tokens: 28, ended_at: T0 + 3 });
    expect(out.state.skipped).toMatchObject({ synthetic: 1, no_usage: 1, foreign_session: 1, copied_history: 1, malformed: 5, other_type: 1 });
    expect(out.state.line).toBe(11);
  });

  it("carries an open call across chunks without keeping reply text in the state", () => {
    const a = parseClaudeLines(lines(apiRequest("req-1", T0),
      asst({ mid: "m1", at: T0 + 1000, ref: "req-1", skill: "superpowers:brainstorming", stop: "tool_use", block: text("one-fixture") })), newClaudeState(), ctx());
    const b = parseClaudeLines(lines(asst({ mid: "m1", at: T0 + 1500, ref: "req-1", stop: null, block: text("two") }),
      asst({ mid: "m2", at: T0 + 4000 })), a.state, ctx());
    expect(b.calls.map((c) => [c.call_id, c.skill, c.stop_reason, c.preview, c.started_at, c.latency_ms])).toEqual([
      ["m1", "superpowers:brainstorming", "tool_use", "two", T0, 1500], ["m2", null, "tool_use", null, null, null]]);
    expect(b.continued).toEqual(["m1"]);                                             // the caller prepends the stored preview (Task 5)
    expect(JSON.parse(b.calls[0].source_ref!).line).toBe(2);                         // still the call's first row
    expect(JSON.stringify(a.state)).not.toContain("one-fixture");
    expect([a.state.line, b.state.line]).toEqual([2, 4]);                            // a.state was not mutated by the second parse
  });

  it("labels history, withholds its previews, and drops a call another session owns", () => {
    const out = parseClaudeLines(lines(asst({ mid: "m1", at: T0, block: text("old") }), asst({ mid: "m2", at: T0 + 20_000, block: text("new") }),
      asst({ mid: "dup", at: T0 + 20_001 }), asst({ mid: "dup", at: T0 + 20_002 })),
      newClaudeState(), ctx({ cutoverAt: T0 + 10_000, previewSince: T0 + 10_000, owns: (id) => id !== "dup" }));
    expect(out.calls.map((c) => [c.call_id, c.origin, c.preview])).toEqual([["m1", "backfill", null], ["m2", "live", "new"]]);
    expect([out.state.skipped.duplicate_other_session, out.state.dropped]).toEqual([1, ["dup"]]);
  });

  it("emits only rows the sync wire accepts, whatever the counters say", () => {
    const out = parseClaudeLines(lines(
      asst({ mid: "frac", at: T0, u: usage(4.5, 10, 2.25, -3, { output_tokens_details: { thinking_tokens: 1.5 },
        cache_creation: { ephemeral_1h_input_tokens: -1 } }) }),
      asst({ mid: "split", at: T0 + 1, u: usage(Number.MAX_SAFE_INTEGER + 2, 20, 30, 40, { output_tokens_details: { thinking_tokens: 50 },
        cache_creation: { ephemeral_1h_input_tokens: 60 } }) }),
      asst({ mid: "big", at: T0 + 2, u: usage(1, 1, Number.MAX_SAFE_INTEGER, 10) }),   // each counter valid, their sum is not
      asst({ mid: "epoch", at: -1000 }),                                                // pre-1970 time: no valid ended_at
    ), newClaudeState(), ctx());
    expect(out.calls.map((c) => validateSyncRow("model_calls", c))).toEqual([null, null, null]);
    expect(out.calls.map((c) => [c.call_id, c.input_tokens, c.output_tokens, c.cache_read_tokens, c.cache_write_tokens,
      c.cache_write_1h_tokens, c.reasoning_tokens, c.context_tokens])).toEqual([
      ["frac", 0, 10, 0, 0, 0, 0, 0], ["split", 0, 20, 30, 40, 40, 20, 70], ["big", 1, 1, Number.MAX_SAFE_INTEGER, 10, null, 0, null]]);
    expect(out.state.skipped).toEqual({ malformed: 1 });
  });
});
