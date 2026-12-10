import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateSyncRow } from "@/lib/sync/types";
import { ownsCodexRecord, readCodexLines, readSessionInfo } from "@/lib/providers/codex-rollout";

const path = "sessions/test.jsonl";
const header = (payload: object) => ({ type: "session_meta", ordinal: 0, payload });
const usage = (ordinal: number, thread_id: string) => ({
  type: "token_usage_record", ordinal, payload: { thread_id, session_id: "p" },
});

it.each([
  ["subagent", "work"],
  ["guardian_review", "approval_review"],
])("keeps the owner across copied metadata (%s)", (thread_source, expectedKind) => {
  const owner = header({
    id: "c", parent_thread_id: "p", session_id: "p", subagent_history_start_ordinal: 5,
    cwd: "/tmp/專案", thread_source, source: { subagent: { other: "synthetic" } },
  });
  const prefix = [
    JSON.stringify(owner),
    JSON.stringify(header({ id: "p", thread_source: "user" })),
    "",
    "malformed",
    JSON.stringify(usage(4, "c")),
    "",
  ].join("\n");
  const text = prefix + JSON.stringify(usage(5, "c")) + "\n";
  const entries = readCodexLines(text, path, 0, 1);
  const info = readSessionInfo(entries.map(({ record }) => record));
  expect(info).toMatchObject({
    thread_id: "c", parent_thread_id: "p", history_start_ordinal: 5, kind: expectedKind,
  });
  const owned = entries.filter(({ record }) => ownsCodexRecord(record, info!.thread_id, info!.history_start_ordinal));
  expect(owned.map(({ record }) => record)).toEqual([usage(5, "c")]);
  expect(owned[0].ref).toEqual({ path, offset: Buffer.byteLength(prefix), line: 6 });
});

it("frames split UTF-8 on original bytes and counts a skipped physical line", () => {
  const prefix = Buffer.concat([Buffer.from([0xff]), Buffer.from("\r\n")]);
  const record = { id: "synthetic", text: "貓" };
  const bytes = Buffer.concat([prefix, Buffer.from(JSON.stringify(record) + "\n{}\n")]);
  const split = bytes.indexOf("貓") + 1;
  expect(readCodexLines([bytes.subarray(0, split), bytes.subarray(split)], path, 37, 8)).toEqual([
    { record, ref: { path, offset: 37 + prefix.length, line: 9 } },
    { record: {}, ref: { path, offset: 37 + bytes.length - 3, line: 10 } },
  ]);
});

it("skips headers, foreign threads and ambiguous ordinals at an ownership boundary", () => {
  expect(ownsCodexRecord(header({ id: "c" }), "c", null)).toBe(false);
  expect(ownsCodexRecord(usage(5, "p"), "c", 5)).toBe(false);
  expect(ownsCodexRecord({ ...usage(5, "c"), thread_id: "p" }, "c", 5)).toBe(false);
  const legacy = { type: "event_msg", payload: { type: "token_count" } };
  expect(ownsCodexRecord(legacy, "c", 0)).toBe(false);
  expect(ownsCodexRecord(legacy, "c", null)).toBe(true);
  expect(ownsCodexRecord({ ...legacy, ordinal: 0 }, "c", 0)).toBe(true);
});

it("uses nested spawn evidence for the parent and ignores the session group for linkage", () => {
  const payload = { id: "c", session_id: "group" };
  expect(readSessionInfo([header(payload)])).toMatchObject({
    thread_id: "c", root_id: "c", parent_thread_id: null, history_start_ordinal: null, kind: "work",
  });
  expect(readSessionInfo([header({
    ...payload, source: { subagent: { thread_spawn: { parent_thread_id: "p" } } },
  })])).toMatchObject({ root_id: "p", parent_thread_id: "p", is_subagent: true });
});

const timestamp = "2026-12-01T12:00:00.000Z";
const tokens = {
  input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 2,
  output_tokens: 11, reasoning_output_tokens: 3,
};
const exactRecord = (response_id = "r") => ({
  type: "token_usage_record", timestamp,
  payload: { thread_id: "c", session_id: "p", turn_id: "t", response_id, usage: tokens },
});
const context = (turn_id: string, model: string) => ({ type: "turn_context", payload: { turn_id, model } });
const count = (info: unknown) => ({ type: "event_msg", timestamp, payload: { type: "token_count", info } });
const refAt = (offset: number) => ({ path, offset, line: offset + 1 });

describe("Codex usage", () => {
  let decoder: typeof import("../codex-calls");
  let dataDir: string;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "codex-usage-"));
    vi.stubEnv("LLM_DATA_DIR", dataDir);
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(timestamp) + 10_000);
    decoder = await import("../codex-calls");
  });

  afterEach(async () => {
    (await import("@/lib/db")).getDb().close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("counts exact responses and advancing counters once", () => {
    let state = decoder.newCodexState("c");
    const decode = (record: unknown, offset: number) =>
      decoder.decodeCodexUsage(record, refAt(offset), state, "backfill");
    decode(context("t", "m"), 0);
    const deltas = [111, 111, 222].flatMap((total_tokens, i) =>
      decode(count({ last_token_usage: tokens, total_token_usage: { total_tokens }, model_context_window: 258400 }), i + 1) ?? []);
    expect(deltas.map(r => r.usage_quality)).toEqual(["delta", "delta"]);
    expect(new Set(deltas.map(r => r.call_id)).size).toBe(2);
    expect(deltas.map(r => r.call_id)).toEqual(["codex:c:delta:1", "codex:c:delta:3"]);
    expect(deltas[0]).toMatchObject({ context_window: 258400, model: "m", turn_id: "codex:c:turn:t" });

    const exact = decode(exactRecord(), 4);
    expect(exact).toMatchObject({
      call_id: "r", session_id: "codex:c", agent_id: "codex:c", turn_id: "codex:c:turn:t",
      model: "m", usage_quality: "exact", input_tokens: 60, cache_read_tokens: 40,
      cache_write_tokens: 2, output_tokens: 11, reasoning_tokens: 3, latency_ms: null, skill: null,
      ended_at: Date.parse(timestamp), updated_at: Date.now(), source_ref: JSON.stringify(refAt(4)), context_window: null,
    });
    expect(decode(exactRecord(), 5)).toEqual(exact);
    decode(context("other", "other-model"), 6);
    state = JSON.parse(JSON.stringify(state));
    const enriched = decode({ ...count({ model_context_window: 258400 }), timestamp: "2026-12-01T12:00:30Z" }, 7);
    expect(enriched).toMatchObject({ ...exact, context_window: 258400 });
    expect(decode(count({ model_context_window: 300000 }), 8)).toBeNull();
    expect(decode(count({ total_token_usage: { total_tokens: 333 }, last_token_usage: tokens }), 9)).toBeNull();
    for (const row of [...deltas, exact, enriched]) {
      expect(validateSyncRow("model_calls_backfill", row)).toBeNull();
    }

    state = decoder.newCodexState("c");
    expect(decode(count(null), 1)).toBeNull();
    const cumulativeOnlyCalls = [111, 222].flatMap(total_tokens =>
      decode(count({ total_token_usage: { total_tokens } }), total_tokens) ?? []);
    expect(cumulativeOnlyCalls).toHaveLength(0);
  });

  it("preserves enriched rows and the latest pending response across restart and delayed duplicates", async () => {
    const { upsertModelCall } = await import("../store");
    const db = (await import("@/lib/db")).getDb();
    const read = () => db.prepare("SELECT * FROM model_calls WHERE machine_id = 'local' AND call_id = 'r'").get();
    let state = decoder.newCodexState("c");
    const decode = (record: unknown, offset: number) => decoder.decodeCodexUsage(record, refAt(offset), state, "live");
    const initial = decode(exactRecord(), 1)!;
    expect(upsertModelCall(initial)).toBe(true);
    const enriched = decode(count({ model_context_window: 258400 }), 2)!;
    expect(enriched.updated_at).toBe(initial.updated_at + 1);
    expect(upsertModelCall(enriched)).toBe(true);
    expect(upsertModelCall(decode(exactRecord("next"), 3)!)).toBe(true);
    const before = read();
    expect(before).toMatchObject({ call_id: "r", context_window: 258400, updated_at: enriched.updated_at });
    state = JSON.parse(JSON.stringify(state));
    vi.setSystemTime(Date.now() + 5000);
    for (const offset of [4, 1]) {
      const replay = decode(exactRecord(), offset);
      expect(replay).toEqual(enriched);
      expect(upsertModelCall(replay!)).toBe(false);
      expect(read()).toEqual(before); // Includes row hash, version and sync_seq.
    }
    expect(decode(count({ model_context_window: 300000 }), 5)).toMatchObject({ call_id: "next", context_window: 300000 });

    const foreignState = decoder.newCodexState("different-owner");
    const foreign = { ...exactRecord(), payload: { ...exactRecord().payload, thread_id: "different-owner" } };
    expect(decoder.decodeCodexUsage(foreign, refAt(6), foreignState, "live")).toBeNull();
    expect(foreignState.skippedUsageRecords).toBe(1);
    expect(read()).toEqual(before);
  });

  it("versions a recreated call above its tombstone even if the clock moves backwards", async () => {
    const { upsertModelCall, deleteSyncedRows } = await import("../store");
    const db = (await import("@/lib/db")).getDb();
    let state = decoder.newCodexState("c");
    const decode = () => decoder.decodeCodexUsage(exactRecord(), refAt(0), state, "live", 10)!;
    expect(upsertModelCall(decode())).toBe(true);
    expect(deleteSyncedRows("model_calls", [["openai", "r"]])).toBe(1);
    const tombstone = db.prepare("SELECT deleted_at FROM sync_deletions").pluck().get() as number;
    state = JSON.parse(JSON.stringify(state));
    const recreated = decode();
    expect(recreated.updated_at).toBe(tombstone + 1);
    expect(upsertModelCall(recreated)).toBe(true);
  });

  it("matches model context by turn and prefers an explicit model", () => {
    const state = decoder.newCodexState("c");
    const decode = (record: unknown) => decoder.decodeCodexUsage(record, refAt(0), state, "live");
    decode(context("t", "m"));
    decode(context("other", "other-model"));
    const exact = exactRecord();
    expect(decode(exact)).toMatchObject({ turn_id: "codex:c:turn:t", model: "m" });
    expect(decode({ ...exact, payload: { ...exact.payload, response_id: "explicit", model: "explicit-model" } }))
      .toMatchObject({ model: "explicit-model" });
    expect(decode({ ...exact, payload: { ...exact.payload, response_id: "unseen", turn_id: "unseen" } }))
      .toMatchObject({ model: "codex" });
  });

  it("counts malformed candidates and ignores unrelated or cumulative-only records", () => {
    const state = decoder.newCodexState("c");
    const decode = (record: unknown) => decoder.decodeCodexUsage(record, refAt(0), state, "live");
    const exact = exactRecord();
    for (const record of [
      count(null), count({ total_token_usage: { total_tokens: 100 } }),
      count({ total_token_usage: { total_tokens: 99 }, last_token_usage: tokens }),
      { ...exact, payload: { ...exact.payload, thread_id: "p" } }, { type: "response_item" },
    ]) expect(decode(record)).toBeNull();
    expect(state.skippedUsageRecords).toBe(0);

    const malformed = [
      { ...exact, timestamp: null }, { ...exact, timestamp: "not a date" },
      { ...exact, payload: { ...exact.payload, response_id: "" } },
      ...[{}, { ...tokens, input_tokens: -1 }, { ...tokens, output_tokens: 2.5 },
        { ...tokens, cached_input_tokens: "40" }, { ...tokens, reasoning_output_tokens: 12 },
      ].map(usage => ({ ...exact, payload: { ...exact.payload, usage } })),
      count({ last_token_usage: tokens, total_token_usage: { total_tokens: "222" } }),
      count({ last_token_usage: {}, total_token_usage: { total_tokens: 222 } }),
    ];
    for (const record of malformed) expect(decode(record)).toBeNull();
    expect(state.skippedUsageRecords).toBe(malformed.length);
    expect(state.exactMode).toBe(false);
    const row = decode(count({ last_token_usage: { input_tokens: 2, cached_input_tokens: 3, output_tokens: 0 },
      total_token_usage: { total_tokens: 333 } }));
    expect(row).toMatchObject({ input_tokens: 0, cache_read_tokens: 3, output_tokens: 0, context_window: null });
    expect(validateSyncRow("model_calls", row)).toBeNull();
  });

  const turnEvent = (type: string, turn_id: string, fields: object = {}) => ({
    type: "event_msg", timestamp, payload: { type, turn_id, ...fields },
  });

  const at = Date.parse(timestamp);
  const completed = (item: object, fields: object = {}) => turnEvent("item_completed", "t", {
    thread_id: "c", started_at_ms: at - 1200, completed_at_ms: at, item, ...fields,
  });

  it("keeps distinct tool items and masks detail", () => {
    let state = decoder.newCodexState("c");
    const command = ["echo", "公開 password=value " + "x".repeat(2100)];
    const first = completed({
      type: "CommandExecution", id: "i1", command, aggregated_output: "done password=value",
      status: "completed", exit_code: 7, duration: { secs: 1, nanos: 15000000 },
    }, { call_id: "request" });
    const step = (record: unknown, offset: number, nowMs = at) =>
      decoder.decodeCodexStep(record, refAt(offset), state, "backfill", nowMs);
    const cmd = step(first, 1)!;
    const other = step(completed({ type: "CommandExecution", id: "i2", exit_code: 0 }, { call_id: "request" }), 2)!;
    const args = { env: { OTHER: "omit-me", HC_TERMINAL_ID: "example" }, label: "lookup" };
    const mcp = step(completed({
      type: "McpToolCall", id: "m", tool: "lookup", server: "catalog", status: "completed", arguments: args,
      result: { isError: true, content: [{ text: "failure password=value" }], internal: "omit-me" },
    }, { response_id: "r" }), 3)!;
    const file = step(completed({
      type: "FileChange", id: "f", changes: { "sample.ts": "omit-me" }, stdout: "changed", stderr: "warning",
    }), 4)!;
    const search = step(completed({
      type: "Extension", kind: "web.search", call_id: "w", query: "example", results: ["found"],
    }), 5)!;
    expect(cmd).toMatchObject({
      step_id: "i1", session_id: "codex:c", agent_id: "codex:c", turn_id: "codex:c:turn:t",
      call_id: null, exit_code: 7, duration_ms: 1015, duration_source: "native", outcome: "error",
      input_bytes: Buffer.byteLength(JSON.stringify(command)), source_ref: JSON.stringify(refAt(1)),
    });
    expect(other).toMatchObject({ step_id: "i2", outcome: "ok" });
    expect(mcp).toMatchObject({
      tool_name: "lookup", mcp_server: "catalog", outcome: "error", call_id: "r",
      input_bytes: Buffer.byteLength(JSON.stringify(args)),
    });
    expect(mcp.input_preview).toContain("example");
    expect(mcp.result_preview).toContain("failure");
    expect(JSON.parse(file.files_affected!)).toEqual(["sample.ts"]);
    expect(file.result_preview).toContain("warning");
    expect(search).toMatchObject({
      step_id: "w", tool_name: "web_search", duration_source: "timestamps", duration_ms: 1200,
      input_preview: "example", result_preview: '["found"]',
    });
    expect(cmd.input_preview).toHaveLength(2000);
    expect(cmd.input_preview).toContain("公開");
    for (const row of [cmd, other, mcp, file, search]) {
      expect(JSON.stringify(row)).not.toContain("password=value");
      expect(JSON.stringify(row)).not.toContain("omit-me");
      expect(validateSyncRow("tool_steps_backfill", row)).toBeNull();
    }
    const old = step(first, 1, at + 30 * 86_400_000 + 1)!;
    expect(old).toMatchObject({ input_preview: null, result_preview: null, input_bytes: cmd.input_bytes });

    const replyText = "public password=value visible " + "a".repeat(2200);
    const replyRef = refAt(6);
    const usageRef = refAt(7);
    const reply = completed({ type: "AgentMessage", content: [
      { type: "Text", text: replyText }, { type: "Reasoning", text: "omit-me" },
    ] });
    expect(step(reply, replyRef.offset)).toBeNull();
    const checkpoint = JSON.stringify(state);
    expect(checkpoint).not.toContain("public");
    expect(checkpoint).not.toContain("password=value");
    state = JSON.parse(checkpoint);
    const lookup = vi.fn(() => ({ ref: replyRef, record: reply }));
    const replyCall = decoder.decodeCodexUsage(exactRecord(), usageRef, state, "backfill", at, lookup)!;
    expect(lookup).toHaveBeenCalledWith(replyRef);
    expect(replyCall.preview).toHaveLength(2000);
    expect(replyCall.preview).toContain("public");
    expect(replyCall.preview).toContain("visible");
    expect(replyCall.preview).not.toContain("value");
    expect(JSON.parse(replyCall.source_ref!)).toEqual(replyRef);
    expect(replyRef.offset).not.toBe(usageRef.offset);
    expect(JSON.stringify(state)).not.toContain("public");
    expect(step(completed({ type: "AgentMessage", text: "neighbour" }, { turn_id: "other" }), 8)).toBeNull();
    const foreignOnlyCall = decoder.decodeCodexUsage(exactRecord("second"), refAt(9), state, "live", at, lookup)!;
    expect(foreignOnlyCall.preview).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("requires a unique matching reply and consumes the interval even when lookup or accounting fails", () => {
    const message = (id: string, fields: object = {}) => completed({
      type: "AgentMessage", id, content: [
        { type: "Text", text: id }, { type: "Text", text: " public" }, { type: "Reasoning", text: "private" },
      ], ...fields,
    });
    const state = decoder.newCodexState("c");
    const entries = new Map<number, { record: unknown; ref: ReturnType<typeof refAt> }>();
    let offset = 0;
    function collect(record: unknown) {
      const ref = refAt(++offset);
      entries.set(ref.offset, { record, ref });
      expect(decoder.decodeCodexStep(record, ref, state, "live", at)).toBeNull();
      return ref;
    }
    const lookup = (ref: ReturnType<typeof refAt>) => entries.get(ref.offset);
    const consume = (id: string, now = at) =>
      decoder.decodeCodexUsage(exactRecord(id), refAt(++offset), state, "live", now, lookup)!;
    collect(message("a"));
    collect(message("b"));
    expect(consume("ambiguous").preview).toBeNull();
    collect(message("c"));
    collect(message("d", { response_id: "chosen" }));
    expect(consume("chosen").preview).toBe("d public");
    expect(consume("next").preview).toBeNull();
    collect(message("e", { response_id: "unrelated" }));
    expect(consume("other").preview).toBeNull();

    collect(message("f"));
    for (const turn of ["other", "t"]) decoder.decodeCodexUsage(context(turn, "m"), refAt(++offset), state, "live", at);
    expect(consume("changed-turn").preview).toBeNull();
    collect(message("g"));
    const bad = { ...exactRecord(), timestamp: "invalid" };
    expect(decoder.decodeCodexUsage(bad, refAt(++offset), state, "live", at, lookup)).toBeNull();
    expect(consume("after-bad").preview).toBeNull();

    const rotated = collect(message("h"));
    entries.set(rotated.offset, { ref: rotated, record: message("wrong-item") });
    expect(consume("rotated").preview).toBeNull();
    collect(message("i"));
    const missing = decoder.decodeCodexUsage(exactRecord("missing"), refAt(++offset), state, "live", at,
      () => { throw new Error("source unavailable"); });
    expect(missing).toMatchObject({ call_id: "missing", preview: null, usage_quality: "exact", input_tokens: 60 });
    collect(message("j"));
    expect(consume("expired", at + 30 * 86_400_000 + 1).preview).toBeNull();
  });

  it("preserves a stored reply across context enrichment and replay", async () => {
    const { upsertModelCall } = await import("../store");
    let state = decoder.newCodexState("c");
    const reply = completed({ type: "AgentMessage", id: "reply", text: "public example" });
    const lookup = () => ({ ref: refAt(1), record: reply });
    const decode = (record: unknown, offset: number) =>
      decoder.decodeCodexUsage(record, refAt(offset), state, "live", at, lookup)!;
    function observe() {
      decoder.decodeCodexStep(reply, refAt(1), state, "live", at);
      return decode(exactRecord(), 2);
    }
    const first = observe();
    expect(first.preview).toBe("public example");
    expect(upsertModelCall(first)).toBe(true);
    state = decoder.newCodexState("c");
    expect(upsertModelCall(observe())).toBe(false);
    const enriched = decode(count({ model_context_window: 258400 }), 3);
    expect(enriched).toMatchObject({ preview: "public example", source_ref: JSON.stringify(refAt(1)), updated_at: at + 1 });
    expect(upsertModelCall(enriched)).toBe(true);
    expect(upsertModelCall(observe())).toBe(false);
    expect(JSON.stringify(state)).not.toContain("public example");
  });

  it("retains step identity, versions and masked paths across storage and restart", async () => {
    const { upsertToolStep, deleteSyncedRows } = await import("../store");
    const db = (await import("@/lib/db")).getDb();
    const state = decoder.newCodexState("c");
    const step = (item: object, fields: object = {}, nowMs = at) =>
      decoder.decodeCodexStep(completed(item, fields), refAt(1), state, "live", nowMs);
    const change = { type: "FileChange", changes: { "sample-password=value": "body" } };
    const first = step(change, { call_id: "f" })!;
    expect(first).toMatchObject({ step_id: "f", call_id: null, outcome: "unknown", result_bytes: null });
    expect(first.files_affected).toContain("REDACTED");
    expect(JSON.stringify(first)).not.toContain("value");
    expect(upsertToolStep(first)).toBe(true);
    const later = step({ ...change, status: "cancelled" }, { call_id: "f", response_id: "r" }, at - 5)!;
    expect(later).toMatchObject({ outcome: "cancelled", call_id: "r", updated_at: at + 1 });
    expect(upsertToolStep(later)).toBe(true);
    const read = () => db.prepare("SELECT sync_seq, updated_at FROM tool_steps WHERE step_id = 'f'").get();
    const saved = read();
    const replay = decoder.decodeCodexStep(completed(change, { call_id: "f" }), refAt(2),
      decoder.newCodexState("c"), "backfill", at + 5000)!;
    expect(replay).toEqual(later);
    expect(upsertToolStep(replay)).toBe(false);
    expect(read()).toEqual(saved);
    expect(deleteSyncedRows("tool_steps", [["openai", "f"]])).toBe(1);
    const deleted = db.prepare("SELECT deleted_at FROM sync_deletions WHERE table_name = 'tool_steps'").pluck().get() as number;
    expect(step(change, { call_id: "f" }, at - 10)?.updated_at).toBe(deleted + 1);
    expect(step({ type: "Reasoning" })).toBeNull();
    expect(step({ type: "CommandExecution", id: "foreign" }, { thread_id: "foreign" })).toBeNull();
    expect(step({ type: "CommandExecution" })).toBeNull();
    expect(step({ type: "Unsupported" })).toBeNull();
    expect(state.skippedStepRecords).toBe(2);
  });

  it("joins terminal events to their own start", () => {
    let state = decoder.newCodexState("c");
    const decode = (record: unknown) => decoder.decodeCodexTurn(record, state, "live", 50000);
    const start = decode(turnEvent("task_started", "t", { started_at: 10 }));
    expect(start).toMatchObject({ turn_id: "codex:c:turn:t", started_at: 10000, outcome: "running" });
    const other = decode(turnEvent("task_started", "other", { started_at: 12 }));
    state = JSON.parse(JSON.stringify(state));
    const end = decode(turnEvent("task_complete", "t", {
      completed_at: 15, duration_ms: 4766, time_to_first_token_ms: 4043,
    }));
    expect(end).toMatchObject({
      turn_id: "codex:c:turn:t", session_id: "codex:c", agent_id: "codex:c", started_at: 10000,
      ended_at: 15000, duration_ms: 4766, ttft_ms: 4043, outcome: "completed",
    });
    const abort = decode(turnEvent("turn_aborted", "other"));
    expect(abort).toMatchObject({
      started_at: 12000, ended_at: Date.parse(timestamp), outcome: "aborted", duration_ms: null, ttft_ms: null,
    });
    expect(abort!.turn_id).not.toBe(end!.turn_id);
    expect(decode(turnEvent("task_complete", "unmatched"))).toBeNull();
    for (const row of [start, other, end, abort]) expect(validateSyncRow("turns", row)).toBeNull();
  });

  it("uses embedded starts and explicit errors only for owned turn events", () => {
    const state = decoder.newCodexState("c");
    const decode = (record: unknown) => decoder.decodeCodexTurn(record, state, "backfill", 90000);
    const failure = turnEvent("task_complete", "t", { started_at: 10, error: "synthetic failure" });
    expect(decode({ ...failure, payload: { ...failure.payload, thread_id: "p" } })).toBeNull();
    expect(decode({ ...failure, type: "response_item" })).toBeNull();
    expect(decode(turnEvent("task_started", ""))).toBeNull();
    expect(decode(turnEvent("task_started", "fallback"))).toMatchObject({ started_at: Date.parse(timestamp) });
    const row = decode(failure);
    expect(row).toMatchObject({
      started_at: 10000, ended_at: Date.parse(timestamp), outcome: "error", ttft_ms: null, duration_ms: null,
      provider: "openai", origin: "backfill", updated_at: 90000,
    });
    expect(validateSyncRow("turns_backfill", row)).toBeNull();
  });

  it("versions turn transitions and recreation while keeping stored replays unchanged", async () => {
    const { upsertTurn, deleteSyncedRows } = await import("../store");
    const db = (await import("@/lib/db")).getDb();
    const read = () => db.prepare("SELECT * FROM turns WHERE machine_id = 'local' AND turn_id = 'codex:c:turn:t'").get();
    let state = decoder.newCodexState("c");
    const decode = (record: unknown, nowMs: number) => decoder.decodeCodexTurn(record, state, "live", nowMs)!;
    const start = turnEvent("task_started", "t", { started_at: 10 });
    const complete = turnEvent("task_complete", "t", { completed_at: 15 });
    expect(upsertTurn(decode(start, 100))).toBe(true);
    const end = decode(complete, 90);
    expect(end.updated_at).toBe(101);
    expect(upsertTurn(end)).toBe(true);
    const before = read();
    expect(before).toMatchObject({ started_at: 10000, ended_at: 15000, outcome: "completed", updated_at: 101 });
    state = decoder.newCodexState("c");
    for (const record of [start, complete]) {
      expect(upsertTurn(decode(record, 200))).toBe(false);
      expect(read()).toEqual(before);
    }
    expect(deleteSyncedRows("turns", [["openai", end.turn_id]])).toBe(1);
    const tombstone = db.prepare("SELECT deleted_at FROM sync_deletions").pluck().get() as number;
    const recreated = decode(start, 10);
    expect(recreated.updated_at).toBe(tombstone + 1);
    expect(upsertTurn(recreated)).toBe(true);
  });
});
