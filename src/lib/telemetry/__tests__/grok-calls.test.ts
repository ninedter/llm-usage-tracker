import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_EVENT_STATE, EMPTY_UPDATE_STATE, grokCallRows, grokCtx, parseGrokEvents, parseGrokUpdates,
  readUsageTurns, type GrokApiRow } from "../grok-calls";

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

  it("keeps a stored preview and updates reference when a match has no recoverable text", () => {
    const turns = readUsageTurns({ turns: [first] });
    const storedRef = JSON.stringify(replyRef);
    const stored = new Map([["grok:g1:turn:0", {
      latency_ms: 100, latency_source: "hook" as const, preview: "kept", source_ref: storedRef,
    }]]);
    const [row] = grokCallRows(turns, grokCtx("g1"), [api], eventTurns, opts, stored);
    expect(row).toMatchObject({ preview: "kept", source_ref: storedRef, latency_ms: 8200,
      latency_source: "turn_api_duration" });
    expect(row.source_ref).not.toBe(JSON.stringify(usageRef));
  });

  it("writes an updates reference from an age-gated range and nulls only the preview", () => {
    const turns = readUsageTurns({ turns: [first] });
    const later = end + 40 * day;
    const aged = { text: "", bytes: 12, line: replyRef.line, offset: replyRef.offset };
    const stored = new Map([["grok:g1:turn:0", {
      latency_ms: 100, latency_source: "turn_api_duration" as const, preview: "kept",
      source_ref: JSON.stringify(usageRef),
    }]]);
    const [row] = grokCallRows(turns, grokCtx("g1"), [{ ...api, reply: aged }], eventTurns,
      { ...opts, now: later }, stored);
    expect(row.preview).toBeNull();
    expect(JSON.parse(row.source_ref!)).toEqual(replyRef);
  });
});

const updateOpts = { path: "proj/g1/updates.jsonl", now };
const start = { offset: 0, line: 1 };
const ctx = grokCtx("g1");
const seconds = 1796896830;
function updateLine(sessionUpdate: string, fields: object, clock: object = { timestamp: seconds }) {
  return JSON.stringify({ ...clock, params: { update: { sessionUpdate, ...fields } } }) + "\n";
}
function message(text: string) {
  return updateLine("agent_message_chunk", { content: { type: "text", text } });
}
function toolStart(toolCallId: string, name: string, path: string, timestamp = seconds - 1) {
  return updateLine("tool_call", { toolCallId, rawInput: { path }, _meta: { "x.ai/tool": { name, namespace: "test" } } },
    { timestamp, timestamp_us: timestamp * 1_000_000 + 123456 });
}
function toolEnd(toolCallId: string, content: string) {
  return updateLine("tool_call_update", { toolCallId, status: "completed", rawOutput: { content } });
}
const usage = { ...counts, apiDurationMs: 8200 };
const turnEnd = updateLine("turn_completed", { usage });

const T0 = Date.parse("2026-12-10T10:00:00.000Z");
const eventOpts = { path: "proj/g1/events.jsonl", now };
function eventLine(type: string, elapsed: number, fields: object = {}) {
  return JSON.stringify({ type, ts: new Date(T0 + elapsed).toISOString(), ...fields }) + "\n";
}

describe("Grok event stream", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });

  it("emits a running turn, then completes it across chunks", () => {
    const turnId = "grok:g1:turn:0";
    const t1 = eventLine("tool_completed", 5400,
      { tool_name: "read_file", tool_call_id: "t1", outcome: "success", duration_ms: 400 });
    const firstChunk = eventLine("turn_started", 0, { turn_number: 0, model_id: build })
      + eventLine("first_token", 2000) + eventLine("tool_started", 5000, { tool_name: "read_file" })
      + t1 + eventLine("tool_completed", 9000,
        { tool_name: "run_command", tool_call_id: "t2", outcome: "error", duration_ms: 3000 });
    const a = parseGrokEvents(firstChunk, start, EMPTY_EVENT_STATE, ctx, eventOpts);
    expect(a.turns).toMatchObject([{ provider: "xai", turn_id: turnId, session_id: ctx.sessionId, agent_id: ctx.agentId,
      started_at: T0, ended_at: null, duration_ms: null, outcome: "running", ttft_ms: 2000, updated_at: now }]);
    expect(a.steps).toMatchObject([
      { step_id: "t1", turn_id: turnId, tool_name: "read_file", ended_at: T0 + 5400, started_at: T0 + 5000,
        duration_ms: 400, duration_source: "native", outcome: "ok", updated_at: now },
      { step_id: "t2", turn_id: turnId, tool_name: "run_command", ended_at: T0 + 9000, started_at: T0 + 6000,
        duration_ms: 3000, duration_source: "native", outcome: "error", updated_at: now },
    ]);
    expect(a.state.open).toEqual({ n: 0, at: T0, ttft: 2000, model: build });

    const secondChunk = t1 + eventLine("first_token", 10000) + eventLine("turn_ended", 30000, { outcome: "completed" });
    const b = parseGrokEvents(secondChunk, { offset: Buffer.byteLength(firstChunk), line: 6 }, a.state, ctx, eventOpts);
    expect(b.steps).toEqual([a.steps[0]]);
    expect(b.turns).toMatchObject([{ turn_id: turnId, started_at: T0, ended_at: T0 + 30000,
      duration_ms: 30000, ttft_ms: 2000, outcome: "completed", updated_at: now }]);
    expect(b.state).toEqual({ open: null, ends: { "0": T0 + 30000 } });
    expect(a.state.ends).toEqual({});
  });

  it("maps terminal outcomes, skips malformed events and emits preview-free orphan steps", () => {
    const text = "null\n{broken json\n"
      + eventLine("turn_started", 0, { turn_number: -1 })
      + eventLine("tool_started", 0, { tool_name: "unfinished", tool_call_id: "orphan-start" })
      + eventLine("tool_completed", 500, { tool_name: "read_file", tool_call_id: "orphan", outcome: "success",
        duration_ms: 0, rawInput: "private input", rawOutput: "private result" })
      + eventLine("turn_started", 1000, { turn_number: 0 })
      + eventLine("turn_ended", 2000, { outcome: "cancelled" })
      + eventLine("turn_started", 3000, { turn_number: 1 })
      + eventLine("turn_ended", 4000, { outcome: "error" });
    const r = parseGrokEvents(text, start, EMPTY_EVENT_STATE, ctx, eventOpts);
    expect(r.steps).toMatchObject([{ step_id: "orphan", turn_id: null, started_at: T0 + 500, duration_ms: 0 }]);
    expect(r.steps[0]).not.toHaveProperty("input_preview");
    expect(r.steps[0]).not.toHaveProperty("result_preview");
    expect(r.turns).toMatchObject([{ turn_id: "grok:g1:turn:0", outcome: "aborted", ttft_ms: null },
      { turn_id: "grok:g1:turn:1", outcome: "error", ttft_ms: null }]);
  });

  it("keeps the last 500 turn ends across reads", () => {
    const ends = Object.fromEntries(Array.from({ length: 500 }, (_, n) => [n, T0 + n]));
    const text = eventLine("turn_started", 500, { turn_number: 500 }) + eventLine("turn_ended", 501, { outcome: "completed" });
    const r = parseGrokEvents(text, start, { open: null, ends }, ctx, eventOpts);
    expect(Object.keys(r.state.ends)).toHaveLength(500);
    expect(r.state.ends["0"]).toBeUndefined();
    expect(r.state.ends["1"]).toBe(T0 + 1);
    expect(r.state.ends["500"]).toBe(T0 + 501);
  });
});

describe("Grok update stream", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });

  it("keys steps by tool id and assembles replies per turn", () => {
    const secret = "sk-ant-" + "X".repeat(48);
    const chunks = message("Done. ") + message("All set " + secret);
    const text = chunks + toolStart("t1", "read_file", "/a") + toolEnd("t1", "AAA")
      + toolStart("t2", "run_command", "/b") + turnEnd + message("Next turn")
      + updateLine("turn_completed", { status: "cancelled", usage: { ...tokens(3, 1), apiDurationMs: 1 } });
    const r = parseGrokUpdates(text, start, EMPTY_UPDATE_STATE, ctx, updateOpts);
    expect(r.steps).toHaveLength(2);
    expect(r.steps.find(s => s.step_id === "t1")).toMatchObject({ provider: "xai", session_id: "grok:g1",
      agent_id: "grok:g1", tool_name: "read_file", mcp_server: null, started_at: (seconds - 1) * 1000 + 123,
      outcome: "ok", input_preview: '{"path":"/a"}', input_bytes: 13, result_preview: '{"content":"AAA"}',
      updated_at: now, source_ref: JSON.stringify({ path: updateOpts.path, offset: Buffer.byteLength(chunks), line: 3 }) });
    expect(r.steps.find(s => s.step_id === "t2")).toMatchObject({ outcome: "running", ended_at: null, result_preview: null });
    expect(r.api).toHaveLength(2);
    expect(r.api[0]).toEqual({ ...api, reply: { text: "Done. All set [REDACTED]", bytes: Buffer.byteLength("Done. All set " + secret),
      offset: 0, line: 1 } });
    expect(r.api[1]).toMatchObject({ input: 3, output: 1, reply: { text: "Next turn" } });
    expect(r.state).toEqual({ reply: null });
    const prefix = message("Done. ");
    const partial = parseGrokUpdates(prefix, start, EMPTY_UPDATE_STATE, ctx, updateOpts);
    expect(parseGrokUpdates(text.slice(prefix.length), { offset: Buffer.byteLength(prefix), line: 2 },
      partial.state, ctx, updateOpts)).toEqual(r);
  });

  it("pairs overlapping tools by ID and emits result-only completion patches across reads", () => {
    const starts = toolStart("a", "mcp__test__read", "/a") + toolStart("b", "mcp__test__read", "/b");
    const ends = toolEnd("b", "second") + toolEnd("a", "first");
    const both = parseGrokUpdates(starts + ends, start, EMPTY_UPDATE_STATE, ctx, updateOpts);
    expect(both.steps).toMatchObject([
      { step_id: "a", mcp_server: "test", input_preview: '{"path":"/a"}', result_preview: '{"content":"first"}' },
      { step_id: "b", mcp_server: "test", input_preview: '{"path":"/b"}', result_preview: '{"content":"second"}' },
    ]);
    const r = parseGrokUpdates(ends, { offset: Buffer.byteLength(starts), line: 3 }, EMPTY_UPDATE_STATE, ctx, updateOpts);
    expect(r.steps[0]).toMatchObject({ step_id: "b", outcome: "ok", ended_at: seconds * 1000, updated_at: now,
      result_preview: '{"content":"second"}', result_bytes: 20 });
    for (const key of ["started_at", "tool_name", "mcp_server", "input_preview", "input_bytes", "source_ref"]) {
      expect(r.steps[0]).not.toHaveProperty(key);
    }
  });

  it("emits start and result fields when a later chunk completes a tool with rawInput and rawOutput", () => {
    const firstChunk = toolStart("t1", "read_file", "/a");
    const first = parseGrokUpdates(firstChunk, start, EMPTY_UPDATE_STATE, ctx, updateOpts);
    expect(first.steps).toMatchObject([{ step_id: "t1", tool_name: "read_file", outcome: "running" }]);

    const secondChunk = updateLine("tool_call_update", {
      toolCallId: "t1", status: "completed", rawInput: { path: "/b" }, rawOutput: { content: "AAA" },
    });
    const at = { offset: Buffer.byteLength(firstChunk), line: 2 };
    const second = parseGrokUpdates(secondChunk, at, first.state, ctx, updateOpts);
    expect(second.steps).toMatchObject([{
      step_id: "t1", started_at: seconds * 1000, tool_name: "other", mcp_server: null,
      input_preview: '{"path":"/b"}', input_bytes: 13, source_ref: JSON.stringify({ path: updateOpts.path, ...at }),
      ended_at: seconds * 1000, outcome: "ok", result_preview: '{"content":"AAA"}', result_bytes: 17,
    }]);
  });

  it("caps the raw reply buffer and masks assembled text before truncating its preview", () => {
    const prefix = "讀".repeat(1985) + " sk-";
    const suffix = "ant-" + "X".repeat(48) + " " + "z".repeat(8500);
    const skipped = "bad agent_message_chunk\n" + updateLine("irrelevant", { title: "字" });
    const r = parseGrokUpdates(skipped + message(prefix) + message(suffix), start, EMPTY_UPDATE_STATE, ctx, updateOpts);
    expect(r.state.reply).toEqual({ text: (prefix + suffix).slice(0, 8000), bytes: Buffer.byteLength(prefix + suffix),
      offset: Buffer.byteLength(skipped), line: 3 });
    const [row] = parseGrokUpdates(turnEnd, start, r.state, ctx, updateOpts).api;
    expect(row.reply).toEqual({ ...r.state.reply, text: ("讀".repeat(1985) + " [REDACTED] " + "z".repeat(20)).slice(0, 2000) });
  });

  it("captures raw input on an update and resets the reply at a completion with missing usage", () => {
    const input = updateLine("tool_call_update", { toolCallId: "t", rawInput: "first",
      _meta: { "x.ai/tool": { name: "read_file" } } }, { timestamp: seconds - 1 });
    const repeated = updateLine("tool_call_update", { toolCallId: "t", rawInput: "second" });
    const r = parseGrokUpdates(input + repeated + message("discard") + updateLine("turn_completed", {})
      + message("new reply") + turnEnd, start, EMPTY_UPDATE_STATE, ctx, updateOpts);
    expect(r.steps).toMatchObject([{ step_id: "t", tool_name: "read_file", input_preview: "first",
      started_at: (seconds - 1) * 1000, source_ref: JSON.stringify({ path: updateOpts.path, offset: 0, line: 1 }) }]);
    expect(r.api).toMatchObject([{ reply: { text: "new reply", line: 5 } }]);
  });

  it("expires input, result and reply previews by their own timestamps", () => {
    const later = end + 40 * day;
    vi.setSystemTime(later);
    const recent = seconds + 20 * day / 1000;
    const prefix = toolStart("old", "not a name", "/old") + toolEnd("old", "old");
    const text = prefix + message("old") + turnEnd
      + toolStart("spans", "read_file", "/old") + updateLine("tool_call_update",
        { toolCallId: "spans", status: "completed", rawOutput: "recent" }, { timestamp: recent * 1000 });
    const r = parseGrokUpdates(text, start, EMPTY_UPDATE_STATE, ctx, { ...updateOpts, now: later });
    expect(r.steps[0]).toMatchObject({ step_id: "old", tool_name: "other", outcome: "ok", input_preview: null,
      input_bytes: 15, result_preview: null, result_bytes: 17, updated_at: later });
    expect(r.steps[1]).toMatchObject({ input_preview: null, result_preview: "recent", ended_at: recent * 1000 });
    expect(r.api).toEqual([{ ...api, reply: { text: "", bytes: Buffer.byteLength("old"),
      offset: Buffer.byteLength(prefix), line: 3 } }]);
  });
});
