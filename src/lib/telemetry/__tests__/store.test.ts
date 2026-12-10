import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentLink, FileIngestRow, ModelCallRow, ToolStepRow, TurnRow } from "@/types";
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

it("updates a child before its cross-session parent arrives", () => {
  const { setAgentLink, setAgentFields, getFileIngest, upsertFileIngest } = store;
  const insertSession = d.prepare("INSERT INTO sessions (id, machine_id, started_at, updated_at) VALUES ('s', ?, 100, 100)");
  const insertAgent = d.prepare(`
    INSERT INTO agents (id, machine_id, session_id, parent_agent_id, started_at, created_at)
    VALUES (?, ?, 's', ?, 100, 100)
  `);
  insertSession.run("local");
  insertSession.run("remote");
  insertAgent.run("a", "local", null);
  insertAgent.run("s:main", "remote", null);
  insertAgent.run("a", "remote", "s:main");

  const link: AgentLink = {
    launch_method: "exec_child", link_quality: "exact", link_parent_session_id: "later", link_parent_agent_id: null,
  };
  expect(setAgentLink("a", { ...link, link_quality: "guess" }, "remote")).toBe(true);
  expect(setAgentLink("a", { ...link, link_quality: "strong" }, "remote")).toBe(true);
  expect(setAgentLink("a", link, "remote")).toBe(true);
  const readEdge = d.prepare(`
    SELECT launch_method, link_quality, link_parent_session_id, link_parent_agent_id, sync_seq
    FROM agents WHERE id = ? AND machine_id = ?
  `);
  const exact = readEdge.get("a", "remote");
  expect(exact).toMatchObject(link);
  for (const quality of ["strong", "guess"] as const) {
    expect(setAgentLink("a", {
      launch_method: "herdr_child", link_quality: quality, link_parent_session_id: "other", link_parent_agent_id: "other:a",
    }, "remote")).toBe(false);
    expect(readEdge.get("a", "remote")).toEqual(exact);
  }
  expect(setAgentLink("a", link, "remote")).toBe(false);
  expect(readEdge.get("a", "remote")).toEqual(exact);
  const withParent = { ...link, link_parent_agent_id: "later:main" };
  expect(setAgentLink("a", withParent, "remote")).toBe(true);
  expect(setAgentLink("a", withParent, "remote")).toBe(false);
  const restated: AgentLink = { ...withParent, launch_method: "herdr_child" };
  expect(setAgentLink("a", restated, "remote")).toBe(true);
  expect(setAgentLink("a", restated, "remote")).toBe(false);

  expect(setAgentFields("a", { kind: "approval_review", model: "m" }, "remote")).toBe(true);
  expect(setAgentFields("a", { model: null }, "remote")).toBe(true);
  const afterClear = counter();
  expect(setAgentFields("a", { model: null }, "remote")).toBe(false);
  expect(setAgentFields("a", {}, "remote")).toBe(false);
  expect(setAgentLink("missing", link)).toBe(false);
  expect(counter()).toBe(afterClear);
  const readAgent = d.prepare("SELECT * FROM agents WHERE id = ? AND machine_id = ?");
  expect(readAgent.get("a", "remote")).toMatchObject({
    ...restated, parent_agent_id: "s:main", kind: "approval_review", model: null,
  });
  expect(readAgent.get("a", "local")).toMatchObject({
    launch_method: null, link_quality: null, link_parent_session_id: null, link_parent_agent_id: null,
    transcript_agent_id: null, herdr_terminal: null, kind: null, model: null,
  });

  const filePath = "relative/file";
  expect(getFileIngest("google", filePath)).toBeNull();
  const cursors: FileIngestRow[] = [
    { provider: "google", file_path: filePath, byte_offset: 1, file_size: 2, mtime_ms: 10,
      state: '{"pending":1}', last_seen_at: 100, status: "active" },
    { provider: "google", file_path: filePath, byte_offset: 3, file_size: 3, mtime_ms: 20,
      state: '{"pending":0}', last_seen_at: 200, status: "done" },
    { provider: "google", file_path: filePath, byte_offset: 4, file_size: 5, mtime_ms: 30,
      state: null, last_seen_at: 300, status: "missing" },
  ];
  for (const cursor of cursors) {
    const other: FileIngestRow = {
      ...cursor, provider: "openai", byte_offset: cursor.byte_offset + 10, file_size: cursor.file_size + 10,
      mtime_ms: cursor.mtime_ms + 1, last_seen_at: cursor.last_seen_at + 1,
    };
    upsertFileIngest(cursor);
    upsertFileIngest(other);
    expect(getFileIngest("google", filePath)).toEqual(cursor);
    expect(getFileIngest("openai", filePath)).toEqual(other);
  }
  expect(d.prepare("SELECT provider, COUNT(*) AS count FROM file_ingest GROUP BY provider ORDER BY provider").all())
    .toEqual([{ provider: "google", count: 1 }, { provider: "openai", count: 1 }]);
  expect(counter()).toBe(afterClear);
});

it("replaces model totals and freezes sessions without calls", async () => {
  const { getSessionTokenUsage, upsertTokenUsage } = await import("@/lib/db");
  const seed = {
    session_id: "s", model: "gone", input_tokens: 40, output_tokens: 0,
    cache_read_tokens: 0, cache_write_tokens: 0, cost: 0, updated_at: 90,
  };
  upsertTokenUsage(seed);
  upsertTokenUsage({ ...seed, model: "m" }, "anthropic", "remote");
  upsertTokenUsage({ ...seed, session_id: "absent" });
  store.upsertModelCall(call({
    input_tokens: 10, output_tokens: 7, cache_read_tokens: 90, cache_write_tokens: 5, reasoning_tokens: 2,
  }));
  store.upsertModelCall(call({
    call_id: "c2", input_tokens: 2, output_tokens: 3, cache_read_tokens: 1, updated_at: 123,
  }));
  store.upsertModelCall(call({ input_tokens: 50 }), "remote");
  store.upsertModelCall(call({ provider: "openai", input_tokens: 60 }));
  store.upsertModelCall(call({ call_id: "other", session_id: "other", input_tokens: 70 }));

  const remote = getSessionTokenUsage("s", "remote");
  store.deriveTokenUsage("s", "anthropic");
  expect(getSessionTokenUsage("s", "local")).toEqual([expect.objectContaining({
    model: "m", input_tokens: 12, output_tokens: 10, cache_read_tokens: 91, cache_write_tokens: 5,
    cost: 0, updated_at: 123,
  })]);
  expect(d.prepare("SELECT table_name,row_key FROM sync_deletions WHERE machine_id='local'").all())
    .toEqual([{ table_name: "token_usage", row_key: JSON.stringify(["s", "gone"]) }]);
  expect(getSessionTokenUsage("s", "remote")).toEqual(remote);
  const frozen = getSessionTokenUsage("absent", "local");
  const sequence = counter();
  store.deriveTokenUsage("absent", "anthropic");
  expect(getSessionTokenUsage("absent", "local")).toEqual(frozen);
  expect(counter()).toBe(sequence);
});

it.each([
  { provider: "anthropic", cost: 0.25 },
  { provider: "openai", cost: 0 },
] as const)("corrects matching counts with provider $provider and cost $cost once", async ({ provider, cost }) => {
  const { upsertTokenUsage, getSessionTokenUsage } = await import("@/lib/db");
  const seed = {
    session_id: "s", model: "m", input_tokens: 4, output_tokens: 0,
    cache_read_tokens: 0, cache_write_tokens: 0, cost, updated_at: 110,
  };
  upsertTokenUsage(seed, provider, "remote");
  upsertTokenUsage({ ...seed, model: "other" }, "openai", "remote");
  store.upsertModelCall(call({ input_tokens: 4 }), "remote");
  const read = (model: string) => getSessionTokenUsage("s", "remote").find(row => row.model === model);
  const other = read("other");
  const sequence = counter();
  store.deriveTokenUsage("s", "anthropic", "remote");
  const corrected = read("m");
  expect(corrected).toMatchObject({
    ...seed, provider: "anthropic", cost: 0, updated_at: 111, sync_seq: sequence + 1,
  });
  store.deriveTokenUsage("s", "anthropic", "remote");
  expect(read("m")).toEqual(corrected);
  expect(read("other")).toEqual(other);
});

it("versions restored and corrected model totals above their retained tombstone", async () => {
  const { getSessionTokenUsage } = await import("@/lib/db");
  const derive = () => store.deriveTokenUsage("s", "anthropic");
  const readA = () => getSessionTokenUsage("s", "local").find(row => row.model === "A");
  const pair = () => {
    const row = readA();
    return [row?.input_tokens, row?.updated_at];
  };
  const tombstone = () => d.prepare(`SELECT deleted_at FROM sync_deletions
    WHERE machine_id = 'local' AND table_name = 'token_usage' AND row_key = ?`)
    .pluck().get(JSON.stringify(["s", "A"]));

  store.upsertModelCall(call({ call_id: "b", model: "B" }));
  store.upsertModelCall(call({ model: "A", input_tokens: 4, updated_at: 100 }));
  derive();
  expect(pair()).toEqual([4, 100]);
  vi.setSystemTime(200);
  store.deleteSyncedRows("model_calls", [["anthropic", "c"]]);
  derive();
  expect(readA()).toBeUndefined();
  expect(tombstone()).toBe(200);

  for (const [input, version] of [[4, 201], [5, 202], [6, 203]]) {
    store.upsertModelCall(call({ model: "A", input_tokens: input, updated_at: 150 }));
    derive();
    expect(pair()).toEqual([input, version]);
  }
  const last = readA();
  derive();
  expect(readA()).toEqual(last);
  expect(tombstone()).toBe(200);
});
