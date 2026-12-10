import { describe, expect, it } from "vitest";
import { validateSyncRow } from "@/lib/sync/types";
import { applyStepResult, mcpServerOf, newClaudeState, parseClaudeLines } from "@/lib/telemetry/claude-calls";
import { apiRequest, asst, blob, ctx, lines, NEWER, prompt, result, SID, SID2, sys, T0, text, toolUse, usage } from "./fixtures/claude-lines";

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

describe("parseClaudeLines: steps", () => {
  it("pairs tool_use with tool_result and records where each duration came from", () => {
    const out = parseClaudeLines(lines(
      asst({ mid: "m1", at: T0, block: toolUse("toolu_bash", "Bash", { command: "x", description: "d" }) }),
      asst({ mid: "m1", at: T0, block: toolUse("toolu_web", "WebSearch", { query: "q" }) }),
      asst({ mid: "m1", at: T0, block: toolUse("toolu_agent", "Agent", { description: "d", subagent_type: "Explore", prompt: "p" }) }),
      asst({ mid: "m1", at: T0, block: toolUse("toolu_mcp", "mcp__claude_ai_Notion__notion-search", { query: "q" }) }),
      asst({ mid: "m1", at: T0, block: toolUse("toolu_skill", "Skill", { skill: "superpowers:brainstorming" }) }),
      asst({ mid: "m1", at: T0, block: toolUse("toolu_edit", "Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" }) }),
      result({ id: "toolu_bash", at: T0 + 172 }),
      blob("toolu_bash"),                                                              // untimestamped copy: must change nothing
      result({ id: "toolu_web", at: T0 + 5465, tur: { durationSeconds: 5.276 } }),
      result({ id: "toolu_agent", at: T0 + 56505, tur: { status: "completed", totalDurationMs: 56143, totalTokens: 113787,
        usage: { input_tokens: 2, output_tokens: 7504, cache_read_input_tokens: 74366, cache_creation_input_tokens: 31915 } } }),
      result({ id: "toolu_edit", at: T0 + 300, isError: true, content: "boom" }),
    ), newClaudeState(), ctx());
    const step = (id: string) => out.steps.find((s) => s.step_id === id)!;
    expect(step("toolu_bash")).toMatchObject({ provider: "anthropic", session_id: SID, agent_id: SID, call_id: "m1", tool_name: "Bash",
      mcp_server: null, skill: null, child_agent_id: null, outcome: "ok", exit_code: null, started_at: T0, ended_at: T0 + 172,
      duration_ms: 172, duration_source: "timestamps", result_preview: "ok", result_bytes: 2, files_affected: null, origin: "live" });
    expect(step("toolu_web")).toMatchObject({ duration_ms: 5276, duration_source: "native" });
    expect(step("toolu_agent")).toMatchObject({ duration_ms: 56143, duration_source: "native", outcome: "ok", child_agent_id: `${SID}:sub:toolu_agent` });
    expect(step("toolu_mcp")).toMatchObject({ tool_name: "mcp__claude_ai_Notion__notion-search", mcp_server: "claude_ai_Notion",
      outcome: "running", ended_at: null, duration_ms: null, duration_source: null });
    expect(step("toolu_skill")).toMatchObject({ tool_name: "Skill", skill: "superpowers:brainstorming" });
    expect(step("toolu_edit")).toMatchObject({ outcome: "error", files_affected: '["/repo/a.ts"]', result_preview: "boom" });
    expect(JSON.parse(step("toolu_web").source_ref!)).toEqual({ path: `-Users-me-myproj/${SID}.jsonl`, offset: 1000, line: 2 });
    expect(out.calls).toHaveLength(1);                                                  // the Agent result's usage made no call
    expect(out.calls[0]).toMatchObject({ input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 });
    expect(out.state.openSteps).toEqual(["toolu_mcp", "toolu_skill"]);
  });

  it("returns a result whose tool_use it has not seen as late, and opens no step for a dropped call", () => {
    const a = parseClaudeLines(lines(asst({ mid: "m1", at: T0, block: toolUse("toolu_1", "Bash", { command: "x" }) })), newClaudeState(), ctx());
    const b = parseClaudeLines(lines(result({ id: "toolu_1", at: T0 + 250, tur: { interrupted: true } })), a.state, ctx());
    expect(b.steps).toEqual([]);
    expect(b.late).toEqual([{ step_id: "toolu_1", ended_at: T0 + 250, outcome: "cancelled", native_duration_ms: null, result_preview: "ok", result_bytes: 2 }]);
    expect(applyStepResult(a.steps[0], b.late[0], T0 + 300)).toMatchObject({ outcome: "cancelled", ended_at: T0 + 250,
      duration_ms: 250, duration_source: "timestamps", result_preview: "ok", updated_at: T0 + 300 });
    expect(b.state.openSteps).toEqual([]);
    const c = parseClaudeLines(lines(asst({ mid: "dup", at: T0, block: toolUse("toolu_x", "Bash") }), result({ id: "toolu_x", at: T0 + 5 })),
      newClaudeState(), ctx({ owns: () => false }));
    expect([c.calls, c.steps, c.state.openSteps]).toEqual([[], [], []]);
    expect(c.late.map((r) => r.step_id)).toEqual(["toolu_x"]);                          // the caller checks who owns the stored step (Task 8)
    expect(mcpServerOf("mcp__plugin_brand-voice_figma__authenticate")).toBe("plugin_brand-voice_figma");
    expect(mcpServerOf("Bash")).toBeNull();
  });

  it("keeps tool-reported time to one-result rows, withholds old previews and emits only wire-valid steps", () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const twoResults = JSON.stringify({ type: "user", uuid: "00000000-0000-4000-8000-0000000000aa", sessionId: SID, timestamp: iso(T0 + 400),
      toolUseResult: { durationSeconds: 9 }, message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "toolu_nb", content: [{ type: "text", text: "done" }] },
        { type: "tool_result", tool_use_id: "toolu_task", content: "bare", is_error: true }] } });
    const out = parseClaudeLines(lines(
      asst({ mid: "m1", at: T0, block: toolUse("toolu_nb", "NotebookEdit", { notebook_path: "/n.ipynb", path: "/d/token=abc", file_path: 7 }) }),
      asst({ mid: "m1", at: T0, block: toolUse("toolu_task", "Task", { prompt: "p" }) }),
      asst({ mid: "m1", at: T0 + 1, block: toolUse("toolu_late", "Skill", { skill: 3 }) }),
      asst({ mid: "m1", at: T0 + 1, block: { type: "tool_use", id: "", name: "Bash", input: {} } }),      // no id: no step
      asst({ mid: "m1", at: T0 + 1, block: toolUse("toolu_nb", "NotebookEdit", { notebook_path: "/again" }) }),  // repeated row: first one stands
      twoResults,
      result({ id: "toolu_late", at: T0 - 50, tur: "Error: bare string" }),           // result stamped before its tool_use
    ), newClaudeState(), ctx({ cutoverAt: T0 + 1, previewSince: T0 + 1 }));
    expect(out.steps.map((s) => [s.step_id, s.outcome, s.duration_ms, s.duration_source, s.origin, s.input_preview, s.result_preview])).toEqual([
      ["toolu_nb", "ok", 400, "timestamps", "backfill", null, null], ["toolu_task", "error", 400, "timestamps", "backfill", null, null],
      ["toolu_late", "ok", null, null, "live", '{"skill":3}', "ok"]]);
    const step = (id: string) => out.steps.find((s) => s.step_id === id)!;
    expect(step("toolu_nb")).toMatchObject({ files_affected: '["/n.ipynb","/d/[REDACTED]"]', input_bytes: 64, result_bytes: 31 });
    expect(step("toolu_task")).toMatchObject({ child_agent_id: `${SID}:sub:toolu_task`, skill: null, mcp_server: null });
    expect(step("toolu_late")).toMatchObject({ skill: null, ended_at: T0 - 50, child_agent_id: null });
    expect(out.steps.map((s) => validateSyncRow(s.origin === "backfill" ? "tool_steps_backfill" : "tool_steps", s))).toEqual([null, null, null]);
    expect([out.state.openSteps, out.late, out.state.skipped.malformed]).toEqual([[], [], 1]);
    expect(applyStepResult(step("toolu_late"), { step_id: "toolu_late", ended_at: null, outcome: "unknown", native_duration_ms: null,
      result_preview: null, result_bytes: null }, T0 + 9)).toMatchObject({ outcome: "unknown", ended_at: T0 - 50, updated_at: T0 + 9 });
  });
});

describe("parseClaudeLines: turns", () => {
  it("closes a turn from turn_duration and adds hook and compaction figures", () => {
    const out = parseClaudeLines(lines(
      prompt({ at: T0, uuid: "u-1" }),
      asst({ mid: "m1", at: T0 + 1000, block: toolUse("toolu_1", "Bash") }),
      result({ id: "toolu_1", at: T0 + 1200 }),
      sys("compact_boundary", T0 + 1300, { compactMetadata: { trigger: "auto", preTokens: 1001146, postTokens: 52000 } }),
      asst({ mid: "m2", at: T0 + 2000, stop: "end_turn", block: text("done") }),
      sys("stop_hook_summary", T0 + 2100, { hookCount: 2, hookInfos: [
        { command: "CLAUDE_HOOK_TYPE=Stop /x/hooks/agent-monitor-hook.sh", durationMs: 41 }, { command: "/x/other.sh", durationMs: 9 }] }),
      sys("turn_duration", T0 + 2200, { durationMs: 173766, messageCount: 126 }),
    ), newClaudeState(), ctx());
    expect(out.turns).toEqual([expect.objectContaining({ provider: "anthropic", turn_id: `${SID}:turn:u-1`, session_id: SID, agent_id: SID,
      started_at: T0, ended_at: T0 + 2200, duration_ms: 173766, ttft_ms: null, outcome: "completed",
      compact_pre_tokens: 1001146, compact_post_tokens: 52000, hook_ms: 50, tracker_hook_ms: 41, origin: "live" })]);
    expect(out.calls.map((c) => c.turn_id)).toEqual([`${SID}:turn:u-1`, `${SID}:turn:u-1`]);
    expect(out.steps[0].turn_id).toBe(`${SID}:turn:u-1`);
  });

  it("keeps one turn when every row of the last call says end_turn and the rows arrive in two tails", () => {
    const a = parseClaudeLines(lines(prompt({ at: T0, uuid: "u-1" }),
      asst({ mid: "m1", at: T0 + 1000, stop: "end_turn", block: text("a") })), newClaudeState(), ctx());
    const b = parseClaudeLines(lines(asst({ mid: "m1", at: T0 + 1400, stop: "end_turn", block: text("b") }),
      sys("stop_hook_summary", T0 + 1500, { hookInfos: [{ command: "/x/hooks/agent-monitor-hook.sh", durationMs: 12 }] }),
      sys("turn_duration", T0 + 1600, { durationMs: 1600 })), a.state, ctx());
    expect(a.turns).toEqual([expect.objectContaining({ turn_id: `${SID}:turn:u-1`, outcome: "completed", ended_at: T0 + 1000, duration_ms: null })]);
    expect(b.turns).toEqual([expect.objectContaining({ turn_id: `${SID}:turn:u-1`, outcome: "completed", ended_at: T0 + 1600, duration_ms: 1600,
      hook_ms: 12, tracker_hook_ms: 12 })]);
    expect(b.calls).toEqual([expect.objectContaining({ call_id: "m1", turn_id: `${SID}:turn:u-1`, ended_at: T0 + 1400 })]);
  });

  it("ends a turn without turn_duration and never leaves its steps running", () => {
    const main = parseClaudeLines(lines(
      sys("turn_duration", T0 - 9, { durationMs: 5 }),                                             // no turn yet: counted, ignored
      sys("compact_boundary", T0 - 5, { compactMetadata: { preTokens: 900, postTokens: 100 } }),   // between turns: lands on the next one
      prompt({ at: T0, uuid: "u-1" }),
      asst({ mid: "m1", at: T0 + 1000, block: toolUse("toolu_1", "Bash") }),                       // interrupted: no result, no end_turn
      prompt({ at: T0 + 5000, uuid: "u-2" }),
      asst({ mid: "syn", at: T0 + 6000, model: "<synthetic>", u: usage(0, 0), extra: { isApiErrorMessage: true } }),
      prompt({ at: T0 + 7000, uuid: "u-3" }),                                                      // no call, no error: no turn row
    ), newClaudeState(), ctx());
    expect(main.turns.map((t) => [t.turn_id, t.outcome, t.ended_at, t.duration_ms, t.compact_pre_tokens, t.hook_ms])).toEqual([
      [`${SID}:turn:u-1`, "aborted", T0 + 1000, null, 900, null], [`${SID}:turn:u-2`, "error", T0 + 6000, null, null, null]]);
    expect(main.steps[0]).toMatchObject({ step_id: "toolu_1", outcome: "unknown", ended_at: null, duration_ms: null });
    expect(main.state.skipped.orphan_marker).toBe(1);

    const sub = parseClaudeLines(lines(prompt({ at: T0, uuid: "u-9", sub: "a1" }),
      asst({ mid: "s1", at: T0 + 800, sub: "a1", block: toolUse("toolu_h", "SubagentHandback") })),
      newClaudeState(), ctx({ sidechain: true, agentId: `${SID}:sub:toolu_A` }));
    expect(sub.turns[0]).toMatchObject({ turn_id: `${SID}:turn:u-9`, agent_id: `${SID}:sub:toolu_A`, outcome: "completed", ended_at: T0 + 800, duration_ms: null });
    expect(sub.steps[0].outcome).toBe("running");                                                  // the closing tool's own step is left alone

    const dup = parseClaudeLines(lines(asst({ mid: "dup", at: T0, block: toolUse("toolu_x", "Bash") })), newClaudeState(), ctx({ owns: () => false }));
    expect([dup.turns, dup.state.turn]).toEqual([[], null]);                                       // a dropped call opens no turn
    const tail = parseClaudeLines(lines(prompt({ at: T0, uuid: "u-1" }), asst({ mid: "m1", at: T0 + 1 })), newClaudeState(), ctx({ provisional: true }));
    expect([tail.turns, tail.calls[0].turn_id, tail.state.turn]).toEqual([[], null, null]);
  });

  it("keeps an error through turn_duration, carries a callless turn's compaction on, and sweeps steps of earlier chunks", () => {
    const out = parseClaudeLines(lines(
      sys("stop_hook_summary", T0 - 20, { hookInfos: [{ command: "/x/other.sh", durationMs: 3 }] }),   // no turn yet: counted, ignored
      prompt({ at: T0, uuid: "u-1" }),                                                                  // a local command: never gets a call
      sys("compact_boundary", T0 + 10, { compactMetadata: { trigger: "manual", preTokens: 500, postTokens: 50 } }),
      prompt({ at: T0 + 20, extra: { isCompactSummary: true } }),                                       // neither starts nor splits a turn
      prompt({ at: T0 + 100, uuid: "u-2" }),                                                            // replaces u-1 and takes its figures
      prompt({ at: T0 + 150, extra: { isMeta: true } }),                                                // meta rows never split a turn
      asst({ mid: "m1", at: T0 + 200, block: toolUse("toolu_1", "Bash") }),
      result({ id: "toolu_1", at: T0 + 300 }),
      asst({ mid: "syn", at: T0 + 400, model: "<synthetic>", u: usage(0, 0), extra: { isApiErrorMessage: true } }),
      sys("stop_hook_summary", T0 + 410, { hookInfos: [{ command: "/x/other.sh", durationMs: 7 }, { command: "/x/agent-monitor-hook.sh", durationMs: "7" }, 5] }),
      sys("turn_duration", T0 + 500, { durationMs: 500 }),
    ), newClaudeState(), ctx({ cutoverAt: T0 + 1000 }));
    expect(out.turns).toEqual([{ provider: "anthropic", turn_id: `${SID}:turn:u-2`, session_id: SID, agent_id: SID, started_at: T0 + 100,
      ended_at: T0 + 500, duration_ms: 500, ttft_ms: null, outcome: "error", compact_pre_tokens: 500, compact_post_tokens: 50,
      hook_ms: 7, tracker_hook_ms: null, origin: "backfill", updated_at: T0 + 60_000 }]);
    expect(out.turns.map((t) => validateSyncRow("turns_backfill", t))).toEqual([null]);
    expect([out.steps[0].outcome, out.state.skipped.orphan_marker, out.state.pendingCompact]).toEqual(["ok", 1, null]);

    const a = parseClaudeLines(lines(prompt({ at: T0, uuid: "u-1" }), asst({ mid: "m1", at: T0 + 1, block: toolUse("toolu_1", "Bash") })),
      newClaudeState(), ctx());
    const b = parseClaudeLines(lines(prompt({ at: T0 + 50, uuid: "u-2" })), a.state, ctx());
    expect(b.turns.map((t) => [t.turn_id, t.outcome, t.ended_at])).toEqual([[`${SID}:turn:u-1`, "aborted", T0 + 1]]);
    expect(b.late).toEqual([{ step_id: "toolu_1", ended_at: null, outcome: "unknown", native_duration_ms: null, result_preview: null, result_bytes: null }]);
    expect([b.state.turn?.id, b.state.turn?.outcome, b.state.openSteps]).toEqual([`${SID}:turn:u-2`, "running", []]);
  });
});
