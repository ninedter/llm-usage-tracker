import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { call, step, turn } from "./fixtures/rows";

vi.mock("@/lib/monitor/grok-live", () => ({ grokHookSessionIds: vi.fn(() => ["hook-copy"]) }));

let store: typeof import("../store");
let d: Database.Database;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "telemetry-deletions-"));
  vi.stubEnv("LLM_DATA_DIR", dir);
  vi.spyOn(Date, "now").mockReturnValue(200);
  vi.resetModules();
  store = await import("../store");
  d = (await import("@/lib/db")).getDb();
});

afterEach(() => {
  if (d?.open) d.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("deletes rows and records their keys in the same transaction", () => {
  const key = ["openai", 'delta:",1'];
  const row = call({ provider: "openai", call_id: key[1], usage_quality: "delta" });
  store.upsertModelCall(row);
  store.upsertModelCall(row, "remote");
  expect(store.deleteSyncedRows("model_calls", [key, key])).toBe(1);
  const read = d.prepare("SELECT table_name,row_key,deleted_at,sync_seq FROM sync_deletions WHERE machine_id='local'");
  const first = read.get();
  expect(first).toMatchObject({ table_name: "model_calls", row_key: JSON.stringify(key), deleted_at: 200 });
  expect(store.deleteSyncedRows("model_calls", [key])).toBe(0);
  expect(store.deleteSyncedRows("model_calls", [])).toBe(0);
  expect(read.get()).toEqual(first);
  expect(store.listSessionCalls("s")).toEqual([]);
  expect(store.listSessionCalls("s", "remote")).toEqual([row]);
});

const tables = ["model_calls", "tool_steps", "turns", "token_usage"] as const;
type Table = (typeof tables)[number];

function seed(table: Table, machine: string, updated_at: number) {
  const id = 'id:",1';
  switch (table) {
    case "model_calls": store.upsertModelCall(call({ call_id: id, updated_at }), machine); break;
    case "tool_steps": store.upsertToolStep(step({ step_id: id, updated_at }), machine); break;
    case "turns": store.upsertTurn(turn({ turn_id: id, updated_at }), machine); break;
    case "token_usage":
      d.prepare("INSERT INTO token_usage (machine_id,session_id,model,updated_at) VALUES (?, 's', ?, ?)")
        .run(machine, id, updated_at);
      return ["s", id];
  }
  return ["anthropic", id];
}

function tombstone(machine: string, table: Table, key: string[]) {
  return d.prepare("SELECT deleted_at,sync_seq FROM sync_deletions WHERE machine_id=? AND table_name=? AND row_key=?")
    .get(machine, table, JSON.stringify(key));
}

it.each(tables)("versions repeated %s deletions above the row and retained tombstone", table => {
  const key = seed(table, "remote", 200);
  seed(table, "local", 200);
  const count = d.prepare(`SELECT count(*) FROM ${table} WHERE machine_id=?`).pluck();
  expect(store.deleteSyncedRows(table, [key, key], "remote")).toBe(1);
  expect(tombstone("remote", table, key)).toMatchObject({ deleted_at: 201 });
  expect(count.get("remote")).toBe(0);
  seed(table, "remote", 100);
  expect(store.deleteSyncedRows(table, [key], "remote")).toBe(1);
  expect(tombstone("remote", table, key)).toMatchObject({ deleted_at: 202 });
  expect(count.get("local")).toBe(1);
  expect(tombstone("local", table, key)).toBeUndefined();
});

it("rolls back both targets, prior tombstones, and exclusion flags on a later failure", () => {
  const row = call({ session_id: "hook-copy" });
  const key = [row.provider, row.call_id];
  store.upsertModelCall(call());
  store.deleteSyncedRows("model_calls", [key]);
  const before = tombstone("local", "model_calls", key);
  store.upsertModelCall(row);
  store.upsertModelCall(call({ call_id: "second", session_id: "hook-copy" }));
  const original = store.listSessionCalls("hook-copy");
  d.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON sync_deletions
    WHEN json_extract(NEW.row_key, '$[1]') = 'second'
    BEGIN SELECT RAISE(ABORT, 'second tombstone'); END`);
  expect(() => store.deleteSyncedRows("model_calls", [key, ["anthropic", "second"]])).toThrow("second tombstone");
  expect(store.listSessionCalls("hook-copy")).toEqual(original);
  expect(tombstone("local", "model_calls", key)).toEqual(before);
  expect(tombstone("local", "model_calls", ["anthropic", "second"])).toBeUndefined();
  expect(d.prepare("SELECT key FROM app_settings WHERE key GLOB 'telemetry_excluded_deletion:*'").all()).toEqual([]);
});

it("validates ordered keys before committing any changes", async () => {
  const { encodeDeletionKey } = await import("../deletion-key");
  const valid = seed("model_calls", "local", 100);
  for (const key of [null, "id", [], ["openai"], ["", "id"], ["google", ""], ["xai", 0],
    ["anthropic", "id", "extra"], ["unknown", "id"], Array(2)]) {
    expect(() => encodeDeletionKey("model_calls", key)).toThrow(TypeError);
  }
  for (const table of tables) {
    expect(() => encodeDeletionKey(table, ["", "id"])).toThrow(TypeError);
    expect(() => store.applyDeletionTombstone(table, ["", "id"], 400, "remote")).toThrow(TypeError);
  }
  expect(() => store.deleteSyncedRows("model_calls", [valid, ["invalid", "id"]])).toThrow(TypeError);
  expect(store.listSessionCalls("s")).toHaveLength(1);
  expect(tombstone("local", "model_calls", valid)).toBeUndefined();
  expect(encodeDeletionKey("token_usage", ["session", "model"])).toBe('["session","model"]');
});

it.each(tables)("applies transmitted %s versions only in the sender's scope", table => {
  seed(table, "local", 50);
  const key = seed(table, "remote", 100);
  const version = d.prepare(`SELECT updated_at FROM ${table} WHERE machine_id=?`).pluck();
  const apply = (at: number) => store.applyDeletionTombstone(table, key, at, "remote");
  expect(apply(99)).toBe("retained");
  expect(apply(100)).toBe("retained");
  expect(version.get("remote")).toBe(100);
  expect(apply(101)).toBe("deleted");
  expect(version.get("remote")).toBeUndefined();
  expect(apply(120)).toBe("retained");
  const latest = tombstone("remote", table, key);
  expect(latest).toMatchObject({ deleted_at: 120 });
  seed(table, "remote", 121);
  expect(apply(120)).toBe("stale");
  expect(apply(110)).toBe("stale");
  expect(tombstone("remote", table, key)).toEqual(latest);
  expect(version.get("remote")).toBe(121);
  expect(version.get("local")).toBe(50);
});

it.each(["direct", "derived"])("reads the Grok roster outside the %s deletion transaction", async path => {
  const { grokHookSessionIds } = await import("@/lib/monitor/grok-live");
  const states: boolean[] = [];
  vi.mocked(grokHookSessionIds).mockImplementationOnce(() => {
    states.push(d.inTransaction);
    return ["hook-copy"];
  });
  const row = call({ session_id: "hook-copy" });
  store.upsertModelCall(row);
  if (path === "direct") {
    store.deleteSyncedRows("model_calls", [[row.provider, row.call_id]]);
  } else {
    d.prepare("INSERT INTO token_usage (session_id, model, provider, updated_at) VALUES (?, 'old', ?, 100)").run(row.session_id, row.provider);
    store.deriveTokenUsage(row.session_id, row.provider);
  }
  expect(states).toEqual([false]);
});

it.each([NaN, Infinity, -Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid deletion time %s before writing", at => {
  const key = seed("model_calls", "remote", 100);
  expect(() => store.applyDeletionTombstone("model_calls", key, at, "remote")).toThrow(RangeError);
  expect(tombstone("remote", "model_calls", key)).toBeUndefined();
  expect(store.listSessionCalls("s", "remote")).toHaveLength(1);
});

it("accepts both safe deletion timestamp boundaries", () => {
  const key = seed("model_calls", "remote", 100);
  expect(store.applyDeletionTombstone("model_calls", key, 0, "remote")).toBe("retained");
  expect(store.applyDeletionTombstone("model_calls", key, Number.MAX_SAFE_INTEGER, "remote")).toBe("deleted");
});

it("flags a local anthropic hook copy, clears an included replacement, and includes canonical xai", () => {
  const flag = d.prepare("SELECT key FROM app_settings WHERE key=?").pluck();
  const remove = (provider: "anthropic" | "xai", session_id: string, machine = "local") => {
    const row = call({ provider, session_id });
    const key = [provider, row.call_id];
    store.upsertModelCall(row, machine);
    expect(store.deleteSyncedRows("model_calls", [key], machine)).toBe(1);
    return flag.get("telemetry_excluded_deletion:" + JSON.stringify([machine, "model_calls", key]));
  };
  expect(remove("anthropic", "hook-copy")).toBeDefined();
  expect(remove("anthropic", "included")).toBeUndefined();
  expect(remove("xai", "hook-copy")).toBeUndefined();
  expect(remove("anthropic", "hook-copy", "remote")).toBeUndefined();
});
