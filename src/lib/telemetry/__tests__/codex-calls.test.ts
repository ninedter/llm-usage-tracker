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
});
