import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelCallRow, ToolStepRow, TurnRow } from "@/types";
import { call, step, turn } from "./fixtures/rows";

type Table = "model_calls" | "tool_steps" | "turns";
let store: typeof import("../store");
let d: Database.Database;
let dataDir: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(100);
  dataDir = mkdtempSync(join(tmpdir(), "telemetry-store-"));
  vi.stubEnv("LLM_DATA_DIR", dataDir);
  vi.resetModules();
  store = await import("../store");
  d = (await import("@/lib/db")).getDb();
});

afterEach(() => {
  if (d?.open) d.close();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

function stored(table: Table, machine = "local", provider = "anthropic") {
  return d.prepare(`SELECT rowid, * FROM ${table} WHERE machine_id = ? AND provider = ?`)
    .get(machine, provider) as Record<string, unknown> & { sync_seq: number };
}

function counter(): number {
  return d.prepare("SELECT seq FROM sync_counter WHERE id = 1").pluck().get() as number;
}

function reordered<T extends object>(row: T): T {
  return Object.fromEntries(Object.entries(row).reverse()) as T;
}

type Row = ModelCallRow | ToolStepRow | TurnRow;

function checkLocalReplay<T extends Row>(
  table: Table, first: T, changed: T, write: (row: T, machine?: string) => boolean,
) {
  expect(write(first)).toBe(true);
  const before = stored(table);
  expect(write(reordered({ ...first, updated_at: 101, origin: "backfill" }))).toBe(false);
  expect(stored(table)).toEqual(before);
  expect(counter()).toBe(before.sync_seq);

  expect(write({ ...changed, origin: "backfill" })).toBe(true);
  const after = stored(table);
  expect(after).toMatchObject({ ...changed, origin: "live", rowid: before.rowid, sync_seq: before.sync_seq + 1 });
  expect(after.row_hash).not.toBe(before.row_hash);

  expect(write({ ...first, origin: "backfill" }, "edge")).toBe(true);
  expect(stored(table, "edge").row_hash).not.toBe(before.row_hash);
  expect(write(changed, "edge")).toBe(true);
  expect(stored(table, "edge")).toMatchObject({ ...changed, origin: "live" });
  expect(write({ ...first, provider: "openai" })).toBe(true);
  expect(stored(table, "local", "openai")).toMatchObject({ ...first, provider: "openai" });
  expect(stored(table)).toEqual(after);
}

it("keeps the sequence stable on replay", () => {
  checkLocalReplay("model_calls", call({ preview: "ok" }), call({ output_tokens: 7 }), store.upsertModelCall);
  expect(store.listSessionCalls("s")[0]).toMatchObject({ origin: "live", output_tokens: 7 });
  checkLocalReplay("tool_steps", step({ input_preview: "ok" }), step({ duration_ms: 7 }), store.upsertToolStep);
  checkLocalReplay("turns", turn(), turn({ ttft_ms: 7 }), store.upsertTurn);
  expect(store.listSessionSteps("s", "remote")).toEqual([]);
});

it("caps previews by code point and preserves cleared previews on changed writes", () => {
  const capped = "😀".repeat(2000);
  const long = capped + "extra";
  expect(store.upsertModelCall(call({ preview: long }))).toBe(true);
  expect(stored("model_calls").preview).toBe(capped);
  expect(store.upsertModelCall(call({ preview: capped }))).toBe(false);

  const first = step({ input_preview: long, result_preview: long });
  expect(store.upsertToolStep(first)).toBe(true);
  expect(stored("tool_steps")).toMatchObject({ input_preview: capped, result_preview: capped });
  d.prepare("UPDATE tool_steps SET input_preview = NULL, result_preview = NULL, previews_cleared_at = 100").run();
  const changed = { ...first, duration_ms: 5 };
  expect(store.upsertToolStep(changed)).toBe(true);
  const cleared = stored("tool_steps");
  expect(cleared).toMatchObject({ input_preview: null, result_preview: null, previews_cleared_at: 100, duration_ms: 5 });
  expect(store.upsertToolStep(changed)).toBe(false);
  expect(stored("tool_steps")).toEqual(cleared);
});

it("round-trips nullable request counts and per-model usage on Grok turns", () => {
  const usage = { input: 1, output: 2, cache_read: 0, cache_write: 0, reasoning: 1 };
  const first = call({
    provider: "xai", granularity: "turn", model: "mixed:a+b", input_tokens: 2, output_tokens: 4,
    reasoning_tokens: 2, model_usage: JSON.stringify({ a: usage, b: usage }),
  });
  expect(store.upsertModelCall(first)).toBe(true);
  expect(store.listSessionCalls("s")).toEqual([first]);
  let previous = stored("model_calls", "local", "xai");
  const split = JSON.stringify({ a: { ...usage, input: 0 }, b: { ...usage, input: 2 } });
  for (const row of [
    { ...first, request_count: 3 }, { ...first, request_count: 0 },
    { ...first, request_count: 0, model_usage: split },
  ]) {
    expect(store.upsertModelCall(row)).toBe(true);
    const current = stored("model_calls", "local", "xai");
    expect(store.listSessionCalls("s")).toEqual([row]);
    expect(current.row_hash).not.toBe(previous.row_hash);
    expect(current.sync_seq).toBe(previous.sync_seq + 1);
    expect(store.upsertModelCall(row)).toBe(false);
    expect(stored("model_calls", "local", "xai")).toEqual(current);
    previous = current;
  }
});

it("hashes the canonical call tuple and syncs each nullable Claude field", () => {
  let row = call({ cache_write_tokens: 5, skill: "example-skill", context_tokens: 9 });
  expect(store.upsertModelCall(row)).toBe(true);
  expect(store.listSessionCalls("s")).toEqual([row]);
  let previous = stored("model_calls");
  for (const field of [
    { cache_write_1h_tokens: 0 }, { attribution_plugin: "plugin" }, { service_tier: "standard" }, { speed: "fast" },
  ]) {
    row = { ...row, ...field };
    expect(store.upsertModelCall(row)).toBe(true);
    expect(store.listSessionCalls("s")).toEqual([row]);
    const current = stored("model_calls");
    expect(current).toMatchObject(field);
    expect(current.row_hash).not.toBe(previous.row_hash);
    expect(current.sync_seq).toBe(previous.sync_seq + 1);
    expect(store.upsertModelCall(reordered(row))).toBe(false);
    expect(stored("model_calls")).toEqual(current);
    previous = current;
  }
  // The SQL representation has its own order, independent of object enumeration.
  const tuple = [
    "local", "anthropic", "c", "s", "s", null, "call", "m", null, 100, null, null,
    0, 0, 0, 5, 0, 0, "exact", null, null, null, "example-skill", "plugin", "standard",
    "fast", 9, null, null, null,
  ];
  expect(previous.row_hash).toBe(createHash("sha1").update(JSON.stringify(tuple)).digest("hex"));
});

function checkInbound<T extends Row>(
  table: Table, first: T, changed: T, apply: (row: T, machine: string) => string,
) {
  expect(apply(first, "edge")).toBe("written");
  const initial = stored(table, "edge");
  const seq = counter();
  const newer = { ...first, updated_at: 201, origin: "backfill" } as T;
  expect(apply(newer, "edge")).toBe("version_only");
  const expected = { ...initial, updated_at: 201 };
  expect(stored(table, "edge")).toEqual(expected);
  expect(counter()).toBe(seq);
  expect(apply(newer, "edge")).toBe("unchanged");
  expect(stored(table, "edge")).toEqual(expected);
  expect(counter()).toBe(seq);
  expect(apply({ ...changed, updated_at: 150 }, "edge")).toBe("stale");
  expect(stored(table, "edge")).toEqual(expected);
  expect(counter()).toBe(seq);
  expect(apply({ ...changed, updated_at: 202 }, "edge")).toBe("written");
  expect(stored(table, "edge")).toMatchObject({ ...changed, updated_at: 202, sync_seq: seq + 1 });
}

it("retains inbound versions across replays and ignores older content", () => {
  checkInbound("model_calls", call(), call({ latency_ms: 2 }), store.applyInboundModelCall);
  checkInbound("tool_steps", step(), step({ duration_ms: 2 }), store.applyInboundToolStep);
  checkInbound("turns", turn(), turn({ ttft_ms: 2 }), store.applyInboundTurn);
});

it("lists public columns in session and machine scope with stable ties", () => {
  const calls = [call({ call_id: "z", ended_at: 99 }), call({ call_id: "a" }), call({ call_id: "b" })];
  const steps = [
    step({ step_id: "z", ended_at: 98 }), step({ step_id: "y", started_at: 99 }),
    step({ step_id: "a" }), step({ step_id: "b" }),
  ];
  for (const row of calls.toReversed()) store.upsertModelCall(row);
  for (const row of steps.toReversed()) store.upsertToolStep(row);
  store.upsertModelCall(call({ session_id: "other" }));
  store.upsertToolStep(step({ session_id: "other" }));
  store.upsertModelCall(call(), "edge");
  store.upsertToolStep(step(), "edge");
  expect(store.listSessionCalls("s")).toEqual(calls);
  expect(store.listSessionSteps("s")).toEqual(steps);
  expect(store.listSessionCalls("s", "edge")).toEqual([call()]);
  expect(store.listSessionSteps("s", "edge")).toEqual([step()]);
});
