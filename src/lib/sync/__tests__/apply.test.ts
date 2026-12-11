import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { call, sample, step, turn } from "@/lib/telemetry/__tests__/fixtures/rows";
import { deletionKeyColumns, type DeletionTable } from "@/lib/telemetry/deletion-key";
import type { MonitorEventInput } from "@/lib/monitor-ingest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { SyncBatch } from "@/lib/sync/types";

const broadcast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ws", () => ({ broadcastEvent: broadcast }));

const m = { id: "auriga-macmini", label: "Auriga Mac mini" };
const now = Date.now();
const session = { id: "shared", status: "active" as const, project: "collector", cwd: "/collector", entrypoint: "cli", provider: "anthropic" as const, started_at: now - 1000, ended_at: null, updated_at: now, metadata: null };
const agent = { id: "agent-1", session_id: "shared", parent_agent_id: null, type: "main", subagent_type: null, description: "agent", status: "working" as const, current_tool: null, started_at: now - 1000, ended_at: null, metadata: null, created_at: now - 1000 };
const event = (source_id: string) => ({ source_id, agent_id: "agent-1", session_id: "shared", provider: "anthropic" as const, event_type: "tool_call" as const, tool_name: "Read", summary: null, content: null, files_affected: null, timestamp: now });
const token = { session_id: "shared", model: "claude", provider: "anthropic" as const, input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0, cost: 1, updated_at: now };
const daily = { date: "2026-11-30", model: "claude", project: "collector", input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0, cost: 1, session_count: 1, tool_calls: 2, tool_failures: 0 };
const batch: SyncBatch = { machine_id: m.id, sessions: [session], agents: [agent], events: [event("e1"), event("e2")], token_usage: [token], daily_usage: [daily] };

const edge = { id: "edge" };
const post = (rows: Partial<SyncBatch>) => applySyncBatch(edge, { ...rows, machine_id: edge.id });

let dir: string;
let collectorDb: typeof import("@/lib/db") | undefined;
let store: typeof import("@/lib/telemetry/store");
let db: typeof import("@/lib/db");
let applySyncBatch: typeof import("@/lib/sync/apply").applySyncBatch;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sync-apply-"));
  process.env.LLM_DATA_DIR = dir;
  vi.resetModules();
  broadcast.mockClear();
  db = await import("@/lib/db");
  store = await import("@/lib/telemetry/store");
  db.getDb();
  ({ applySyncBatch } = await import("@/lib/sync/apply"));
});

afterEach(() => {
  collectorDb?.getDb().close();
  collectorDb = undefined;
  vi.restoreAllMocks();
  db.getDb().close();
  delete process.env.LLM_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("applySyncBatch", () => {
  it("accepts fractional epoch milliseconds and stores rounded timestamps", () => {
    const fractionalSession = { ...session, started_at: 1793321264273.25, ended_at: 1793321264273.7271, updated_at: 1793512625821.4729 };
    const fractionalAgent = { ...agent, started_at: 1793321264273.25, ended_at: 1793321264273.7271, created_at: 1793321264273.75 };
    const result = applySyncBatch(m, {
      machine_id: m.id, sessions: [fractionalSession], agents: [fractionalAgent],
      events: [{ ...event("fractional-event"), timestamp: 1793321264273.7271 }],
      token_usage: [{ ...token, updated_at: 1793512625821.4729 }],
    });
    expect(result.rejected).toEqual([]);
    expect(result.accepted).toMatchObject({ sessions: 1, agents: 1, events: 1, token_usage: 1 });
    const d = db.getDb();
    expect(d.prepare("SELECT started_at, ended_at, updated_at, typeof(ended_at) AS stored_type FROM sessions WHERE machine_id = ? AND id = ?").get(m.id, session.id))
      .toEqual({ started_at: 1793321264273, ended_at: 1793321264274, updated_at: 1793512625821, stored_type: "integer" });
    expect(d.prepare("SELECT started_at, ended_at, created_at, typeof(ended_at) AS stored_type FROM agents WHERE machine_id = ? AND id = ?").get(m.id, agent.id))
      .toEqual({ started_at: 1793321264273, ended_at: 1793321264274, created_at: 1793321264274, stored_type: "integer" });
    expect(d.prepare("SELECT timestamp, typeof(timestamp) AS stored_type FROM agent_events WHERE machine_id = ? AND source_id = ?").get(m.id, "fractional-event"))
      .toEqual({ timestamp: 1793321264274, stored_type: "integer" });
    expect(d.prepare("SELECT updated_at, typeof(updated_at) AS stored_type FROM token_usage WHERE machine_id = ? AND session_id = ?").get(m.id, session.id))
      .toEqual({ updated_at: 1793512625821, stored_type: "integer" });
  });

  it.each([NaN, Infinity, -1, "1793321264273.7271"])("rejects invalid timestamp %s", value => {
    const badTimestamp = value as number;
    const result = applySyncBatch(m, { machine_id: m.id, sessions: [
      { ...session, id: "bad-start", started_at: badTimestamp },
      { ...session, id: "bad-end", ended_at: badTimestamp },
    ], agents: [{ ...agent, ended_at: badTimestamp }] });
    expect(result.rejected).toEqual([
      { stream: "sessions", key: "bad-start", reason: "invalid started_at" },
      { stream: "sessions", key: "bad-end", reason: "invalid ended_at" },
      { stream: "agents", key: agent.id, reason: "invalid ended_at" },
    ]);
  });

  it("keeps integer-only validation for counters", () => {
    const result = applySyncBatch(m, { machine_id: m.id, token_usage: [{ ...token, input_tokens: 1.5 }] });
    expect(result.rejected).toEqual([{ stream: "token_usage", key: "shared:claude", reason: "invalid input_tokens" }]);
  });

  it("stores rows under the collector's machine id", () => {
    const result = applySyncBatch(m, batch);
    expect(db.getSession("shared", m.id)).toMatchObject({ machine_id: m.id, machine_label: m.label, project: "collector" });
    expect(db.getSessionTokenUsage("shared", m.id)).toHaveLength(1);
    expect(result.accepted).toEqual({
      sessions: 1, agents: 1, events: 2, token_usage: 1, daily_usage: 1, snapshots: 0,
      model_calls: 0, model_calls_backfill: 0, tool_steps: 0, tool_steps_backfill: 0,
      turns: 0, turns_backfill: 0, quota_samples: 0, deletions: 0,
    });
    expect(result.rejected).toEqual([]);
  });

  it("is idempotent on replay", () => {
    applySyncBatch(m, batch);
    const result = applySyncBatch(m, batch);
    expect(result.duplicates).toBe(3);
    expect((db.getDb().prepare("SELECT COUNT(*) n FROM agent_events WHERE machine_id = ?").get(m.id) as { n: number }).n).toBe(2);
    expect(db.getSessionTokenUsage("shared", m.id)[0].input_tokens).toBe(10);
  });

  it("applies agents parents-first", () => {
    const child = { ...agent, id: "child", parent_agent_id: "agent-1" };
    const result = applySyncBatch(m, { machine_id: m.id, sessions: [session], agents: [child, agent] });
    expect(result.rejected).toEqual([]);
    expect(db.getSessionAgents("shared", m.id)).toHaveLength(2);
  });

  it("keeps later agent rows after a foreign-key rejection", () => {
    const result = applySyncBatch(m, { machine_id: m.id, sessions: [session], agents: [
      { ...agent, id: "orphan", parent_agent_id: "missing" }, agent,
    ] });
    expect(result.rejected).toEqual([expect.objectContaining({ stream: "agents", key: "orphan" })]);
    expect(db.getSessionAgents("shared", m.id)).toHaveLength(1);
  });

  it("rejects bad rows without dropping good ones", () => {
    const result = applySyncBatch(m, { machine_id: m.id, token_usage: [{ ...token, input_tokens: -1 }, token] });
    expect(result.rejected).toEqual([expect.objectContaining({ stream: "token_usage" })]);
    expect(db.getSessionTokenUsage("shared", m.id)).toHaveLength(1);
  });

  it("rejects null entries in every stream and commits valid rows", () => {
    const bad = <T>(valid: T): T[] => [null as unknown as T, valid];
    const result = applySyncBatch(m, {
      machine_id: m.id,
      sessions: bad(session), agents: bad(agent), events: bad(event("valid-event")),
      token_usage: bad(token), daily_usage: bad(daily),
      snapshots: bad({ kind: "grok_sessions" as const, generated_at: now, payload: { count: 1 } }),
    });
    expect(result.accepted).toEqual({
      sessions: 1, agents: 1, events: 1, token_usage: 1, daily_usage: 1, snapshots: 1,
      model_calls: 0, model_calls_backfill: 0, tool_steps: 0, tool_steps_backfill: 0,
      turns: 0, turns_backfill: 0, quota_samples: 0, deletions: 0,
    });
    expect(result.rejected).toEqual(["sessions", "agents", "events", "token_usage", "daily_usage", "snapshots"].map(stream =>
      expect.objectContaining({ stream, key: "?", reason: expect.any(String) })
    ));
    expect(db.getSession("shared", m.id)).not.toBeNull();
    expect(db.getSessionTokenUsage("shared", m.id)).toHaveLength(1);
    expect(db.listMachineSnapshots("grok_sessions", m.id)).toHaveLength(1);
  });

  it("preserves synced daily totals when a later batch has partial raw rows", () => {
    const started = new Date();
    const date = `${started.getFullYear()}-${String(started.getMonth() + 1).padStart(2, "0")}-${String(started.getDate()).padStart(2, "0")}`;
    const sourceDaily = { ...daily, date, input_tokens: 100, output_tokens: 20 };
    applySyncBatch(m, { machine_id: m.id, daily_usage: [sourceDaily] });
    applySyncBatch(m, { machine_id: m.id, sessions: [session], token_usage: [token] });
    const stored = db.getDb().prepare("SELECT input_tokens, output_tokens FROM daily_usage WHERE machine_id = ? AND date = ? AND model = ? AND project = ?").get(m.id, date, daily.model, daily.project);
    expect(stored).toEqual({ input_tokens: 100, output_tokens: 20 });
  });

  it("does not touch local rows", () => {
    db.createSession({ ...session, project: "local" }, "anthropic");
    applySyncBatch(m, { machine_id: m.id, sessions: [session] });
    expect(db.getSession("shared", "local")?.project).toBe("local");
    expect(db.getSession("shared", m.id)?.project).toBe("collector");
  });

  it("stores snapshots and refuses oversized ones", () => {
    const result = applySyncBatch(m, { machine_id: m.id, snapshots: [
      { kind: "grok_sessions", generated_at: now, payload: { count: 1 } },
      { kind: "antigravity", generated_at: now, payload: "x".repeat(4 * 1024 * 1024) },
    ] });
    expect(db.listMachineSnapshots("grok_sessions", m.id)[0].payload).toEqual({ count: 1 });
    expect(result.rejected).toContainEqual({ stream: "snapshots", key: "antigravity", reason: "snapshot too large" });
  });

  it("stores a valid monitor_live snapshot", () => {
    const payload = { grok: { state: "ready", calls: [
      { id: "c1", sessionId: "s1", model: "grok", kind: "started", at: now },
    ] }, antigravity: null };
    const result = applySyncBatch({ id: "edge" }, {
      machine_id: "edge", snapshots: [{ kind: "monitor_live", generated_at: now, payload }],
    });
    expect(result.accepted.snapshots).toBe(1);
    expect(result.rejected).toEqual([]);
    expect(db.listMachineSnapshots("monitor_live", "edge")[0].payload).toEqual(payload);
  });

  it("rejects an invalid monitor_live payload without storing it", () => {
    const result = applySyncBatch({ id: "edge" }, {
      machine_id: "edge", snapshots: [{ kind: "monitor_live", generated_at: now, payload: { grok: null } }],
    });
    expect(result.rejected).toEqual([{ stream: "snapshots", key: "monitor_live", reason: "invalid monitor_live payload" }]);
    expect(db.listMachineSnapshots("monitor_live", "edge")).toEqual([]);
  });

  it("rejects an unserializable snapshot without losing a valid one", () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const result = applySyncBatch(m, { machine_id: m.id, snapshots: [
      { kind: "antigravity", generated_at: now, payload: cyclic },
      { kind: "grok_sessions", generated_at: now, payload: { count: 1 } },
    ] });
    expect(result.rejected).toEqual([{ stream: "snapshots", key: "antigravity", reason: "invalid snapshot payload" }]);
    expect(db.listMachineSnapshots("grok_sessions", m.id)).toHaveLength(1);
  });

  it("broadcasts only newly inserted events", () => {
    applySyncBatch(m, batch);
    expect(broadcast.mock.calls.filter(([frame]) => frame.type === "event_created")).toHaveLength(2);
    applySyncBatch(m, batch);
    expect(broadcast.mock.calls.filter(([frame]) => frame.type === "event_created")).toHaveLength(2);
  });

  it("an empty batch still records the sync", () => {
    applySyncBatch(m, { machine_id: m.id });
    expect(db.listMachines()).toEqual(expect.arrayContaining([expect.objectContaining({ id: m.id, label: m.label, last_sync_at: expect.any(Number) })]));
  });
});

it("applies telemetry once under the collector id", () => {
  const claudeCall = call({ started_at: now, ended_at: now, updated_at: now, cache_write_1h_tokens: 0,
    attribution_plugin: "example-plugin", service_tier: "standard", speed: "fast" });
  const rows = {
    sessions: [session], agents: [agent], model_calls: [claudeCall, call({ call_id: "bad", origin: "backfill", input_tokens: -1 })],
    tool_steps: [step({ origin: "backfill" })], turns: [turn()], quota_samples: [sample({ observed_at: now })],
  };
  const readStoredCall = () => db.getDb().prepare("SELECT * FROM model_calls WHERE machine_id=? AND provider=? AND call_id=?")
    .get(edge.id, claudeCall.provider, claudeCall.call_id);
  const first = post(rows);
  const firstCalls = store.listSessionCalls("s", "edge");
  const firstStoredCall = readStoredCall();
  const replay = post(rows);
  expect(first.accepted).toMatchObject({ model_calls: 1, tool_steps_backfill: 1, turns: 1, quota_samples: 1 });
  expect(first.rejected).toEqual([{ stream: "model_calls_backfill", key: "anthropic:bad", reason: "invalid input_tokens" }]);
  expect(firstCalls).toEqual([claudeCall]);
  expect(store.listSessionCalls("s", "edge")).toEqual(firstCalls);
  expect(readStoredCall()).toEqual(firstStoredCall);
  expect(store.listSessionCalls("s", "local")).toEqual([]);
  expect(broadcast).toHaveBeenCalledTimes(1);
  expect(broadcast).toHaveBeenCalledWith({ type: "telemetry_updated", data: { machine_id: "edge", session_ids: ["s"] } });
  expect(replay.accepted.model_calls).toBe(0);
  expect(replay.duplicates).toBe(4);
});

it("rolls back telemetry without notifying listeners", () => {
  db.getDb().exec("CREATE TRIGGER abort_page BEFORE INSERT ON machine_sync BEGIN SELECT RAISE(ABORT, 'rollback page'); END");
  expect(() => post({ model_calls: [call()], events: [event("rollback")] })).toThrow("rollback page");
  expect(store.listSessionCalls("s", edge.id)).toEqual([]);
  expect(db.listRecentEvents(10, undefined, edge.id)).toEqual([]);
  expect(broadcast).not.toHaveBeenCalled();
});

it("preserves mixed Grok turn usage and unreported Claude measurements on replay", () => {
  const split = {
    alpha: { input: 1, output: 4, cache_read: 1, cache_write: 0, reasoning: 2 },
    beta: { input: 2, output: 3, cache_read: 0, cache_write: 1, reasoning: 1 },
  };
  const grok = call({ provider: "xai", granularity: "turn", model: "mixed:alpha+beta", request_count: 3,
    input_tokens: 3, output_tokens: 7, cache_read_tokens: 1, cache_write_tokens: 1, reasoning_tokens: 3,
    model_usage: JSON.stringify(split) });
  const nullable = call({ ended_at: now, updated_at: now });
  const raw = () => db.getDb().prepare("SELECT * FROM model_calls WHERE machine_id=? AND provider=? AND call_id=?")
    .get(edge.id, nullable.provider, nullable.call_id);
  expect(post({ model_calls: [grok] }).accepted.model_calls).toBe(1);
  expect(post({ model_calls: [nullable] }).accepted.model_calls).toBe(1);
  const stored = raw();
  expect(stored).toMatchObject({ request_count: null, service_tier: null, speed: null, attribution_plugin: null,
    cache_write_1h_tokens: null, row_hash: expect.any(String), sync_seq: expect.any(Number) });
  expect(post({ model_calls: [nullable, grok] }).duplicates).toBe(2);
  expect(raw()).toEqual(stored);
  expect(store.listSessionCalls("s", edge.id)).toEqual([grok, nullable]);
});

it("publishes a quota-only change with an empty session list", () => {
  expect(post({ quota_samples: [sample({ observed_at: now })] }).accepted.quota_samples).toBe(1);
  expect(broadcast).toHaveBeenCalledTimes(1);
  expect(broadcast).toHaveBeenCalledWith({ type: "telemetry_updated", data: { machine_id: "edge", session_ids: [] } });
});

it("merges optional agent fields and protects all four exact link columns", () => {
  const link = { launch_method: "exec_child", link_quality: "exact", link_parent_session_id: "parent",
    link_parent_agent_id: "caller" } as const;
  const fields = { ...link, transcript_agent_id: "transcript", herdr_terminal: "t7", model: "m", kind: "work" } as const;
  const read = () => db.getSessionAgents("shared", edge.id)[0];
  post({ sessions: [session], agents: [{ ...agent, ...fields }] });
  expect(read()).toMatchObject(fields);
  post({ agents: [agent] });
  expect(read()).toMatchObject(fields);
  expect(broadcast).toHaveBeenCalledTimes(1);
  post({ agents: [{ ...agent, model: null }] });
  expect(read()).toMatchObject({ ...fields, model: null });
  post({ agents: [{ ...agent, launch_method: "unknown", link_quality: "guess", link_parent_session_id: "bad",
    link_parent_agent_id: null, model: "updated" }] });
  expect(read()).toMatchObject({ ...fields, model: "updated" });
  expect(broadcast).toHaveBeenCalledTimes(3);
  expect(broadcast).toHaveBeenLastCalledWith({ type: "telemetry_updated", data: { machine_id: edge.id, session_ids: ["shared"] } });
});

// Orders 2 and 6 pin the two tie rules. A conforming collector versions its deletion above the removed row.
type ArrivalPage = { upsert?: number; deletion?: number; duplicate?: boolean; versionOnly?: boolean };
const orders: { name: string; pages: ArrivalPage[]; survivingVersion?: number }[] = [
  { name: "deletion after upsert and replays", pages: [
    { upsert: 100 }, { deletion: 200 }, { upsert: 100, duplicate: true }, { deletion: 200, duplicate: true },
  ] },
  { name: "older and tied upserts after deletion", pages: [
    { deletion: 200 }, { upsert: 100, duplicate: true }, { upsert: 200, duplicate: true },
  ] },
  { name: "older upsert and deletion together", pages: [{ upsert: 100, deletion: 200 }] },
  { name: "recreation and replays", survivingVersion: 201, pages: [
    { deletion: 200 }, { upsert: 201 }, { deletion: 200, duplicate: true }, { upsert: 100, duplicate: true },
  ] },
  { name: "version-only update before delayed deletion", survivingVersion: 201, pages: [
    { upsert: 100 }, { upsert: 201, versionOnly: true, duplicate: true }, { deletion: 200 }, { upsert: 100, duplicate: true },
  ] },
  { name: "existing target tied with deletion", survivingVersion: 200, pages: [{ upsert: 200 }, { deletion: 200 }] },
  { name: "two older deletions", survivingVersion: 201, pages: [{ upsert: 201 }, { deletion: 200 }, { deletion: 199, duplicate: true }] },
  { name: "newer upsert and deletion together", survivingVersion: 201, pages: [{ upsert: 201, deletion: 200 }] },
];
const tables: DeletionTable[] = ["model_calls", "tool_steps", "turns", "token_usage"];
describe.each(tables)("%s arrival ordering", table => {
  it.each(orders)("$name", ({ pages, survivingVersion }) => {
    const key = { model_calls: ["openai", "delta"], tool_steps: ["anthropic", "k"], turns: ["anthropic", "s:t"],
      token_usage: ["shared", "claude"] }[table];
    const row = (updated_at: number, changed = false): Partial<SyncBatch> => ({
      model_calls: { model_calls: [call({ provider: "openai", call_id: "delta", updated_at, input_tokens: Number(changed) })] },
      tool_steps: { tool_steps: [step({ updated_at, input_bytes: Number(changed) })] },
      turns: { turns: [turn({ updated_at, hook_ms: Number(changed) })] },
      token_usage: { token_usage: [{ ...token, updated_at, input_tokens: Number(changed) }] },
    })[table];
    const deletion = (deleted_at: number) => ({ deletions: [{ table_name: table, row_key: JSON.stringify(key), deleted_at }] });
    const [first, second] = deletionKeyColumns[table];
    const read = (machine: string) => db.getDb().prepare(`SELECT * FROM ${table} WHERE machine_id=? AND ${first}=? AND ${second}=?`)
      .get(machine, ...key) as Record<string, unknown> | undefined;
    const tomb = (machine: string) => db.getDb().prepare("SELECT * FROM sync_deletions WHERE machine_id=? AND table_name=? AND row_key=?")
      .get(machine, table, JSON.stringify(key));
    const counter = () => db.getDb().prepare("SELECT seq FROM sync_counter WHERE id=1").pluck().get();
    applySyncBatch(m, { machine_id: m.id, ...row(100) });
    const other = read(m.id);
    expect(other?.updated_at).toBe(100);
    for (const page of pages) {
      const before = read(edge.id);
      const retained = tomb(edge.id);
      const seq = counter();
      const notifications = broadcast.mock.calls.length;
      const rows = page.upsert === undefined ? {} : row(page.upsert, page.upsert === 201 && !page.versionOnly);
      if (page.deletion !== undefined) Object.assign(rows, deletion(page.deletion));
      const res = post(rows);
      expect(res.rejected).toEqual([]);
      if (page.duplicate) {
        expect(res.duplicates).toBe(1);
        expect(res.accepted.deletions).toBe(0);
        expect(counter()).toBe(seq);
        expect(broadcast).toHaveBeenCalledTimes(notifications);
        expect(tomb(edge.id)).toEqual(retained);
        expect(read(edge.id)).toEqual(page.versionOnly ? { ...before, updated_at: 201 } : before);
      } else {
        if (page.upsert !== undefined) expect(res.accepted[table]).toBe(1);
        if (rows.deletions) expect(res.accepted.deletions).toBe(1);
        const sessionId = table === "token_usage" ? "shared" : "s";
        const knownSession = before || page.upsert !== undefined || table === "token_usage";
        expect(broadcast).toHaveBeenCalledTimes(notifications + 1);
        expect(broadcast).toHaveBeenLastCalledWith({ type: "telemetry_updated",
          data: { machine_id: edge.id, session_ids: knownSession ? [sessionId] : [] } });
      }
      expect(read(m.id)).toEqual(other);
      expect(tomb(m.id)).toBeUndefined();
    }
    expect(read(edge.id)?.updated_at).toBe(survivingVersion);
    expect(tomb(edge.id)).toMatchObject({ deleted_at: 200 });
  });
});

it("rejects a malformed key beside a deletion of an absent target", () => {
  const deletion = { table_name: "model_calls" as const, row_key: JSON.stringify(["openai", "delta"]), deleted_at: 200 };
  const first = post({ deletions: [{ ...deletion, row_key: "[]" }, deletion] });
  expect(first.accepted.deletions).toBe(1);
  expect(first.rejected).toEqual([expect.objectContaining({ stream: "deletions", reason: "invalid row_key" })]);
  expect(post({ model_calls: [call({ provider: "openai", call_id: "delta", updated_at: 200 })] }).duplicates).toBe(1);
  expect(post({ deletions: [deletion] }).duplicates).toBe(1);
  expect(broadcast).toHaveBeenCalledTimes(1);
  expect(broadcast).toHaveBeenCalledWith({ type: "telemetry_updated", data: { machine_id: edge.id, session_ids: [] } });
});

// Keep the hub's open connection and load a separate module graph backed by a fresh collector database.
async function openCollector() {
  process.env.LLM_DATA_DIR = mkdtempSync(join(dir, "collector-"));
  vi.resetModules();
  collectorDb = await import("@/lib/db");
  const outbox = await import("@/lib/sync/outbox");
  const telemetry = await import("@/lib/telemetry/store");
  const takePage = (streams?: Parameters<typeof outbox.readOutboxPage>[1]) => {
    const page = outbox.readOutboxPage(500, streams);
    outbox.commitOutboxPage(page);
    return page.batch;
  };
  return { db: collectorDb, telemetry, takePage };
}

it("ships derived totals, historical corrections and deletion retries through the outbox", async () => {
  const collector = await openCollector();
  const { upsertModelCall, deleteSyncedRows, deriveTokenUsage } = collector.telemetry;
  const derive = () => deriveTokenUsage("s", "anthropic");
  const readPair = (source: typeof db, machine: string) => {
    const a = source.getSessionTokenUsage("s", machine).find(r => r.model === "A");
    return a && [a.input_tokens, a.updated_at];
  };
  const tomb = (source: typeof db, machine: string) => source.getDb().prepare(
    "SELECT deleted_at FROM sync_deletions WHERE machine_id=? AND table_name='token_usage' AND row_key=?"
  ).pluck().get(machine, JSON.stringify(["s", "A"]));
  collector.db.upsertTokenUsage({ ...token, session_id: "frozen" });
  upsertModelCall(call({ model: "A", input_tokens: 4, updated_at: 100 }));
  derive();
  post(collector.takePage());
  expect(readPair(db, edge.id)).toEqual([4, 100]);
  const frozen = db.getSessionTokenUsage("frozen", edge.id);
  expect(frozen).toMatchObject([{ input_tokens: token.input_tokens }]);
  vi.spyOn(Date, "now").mockReturnValue(200);
  upsertModelCall(call({ call_id: "b", model: "B" }));
  deleteSyncedRows("model_calls", [["anthropic", "c"]]);
  derive();
  deriveTokenUsage("frozen", "anthropic");
  const replacement = collector.takePage();
  expect(post(replacement).accepted.deletions).toBe(2);
  expect(post(replacement).accepted.deletions).toBe(0);
  expect(db.getSessionTokenUsage("s", edge.id).map(r => r.model)).toEqual(["B"]);
  expect(db.getSessionTokenUsage("frozen", edge.id)).toEqual(frozen);
  for (const [input, version] of [[4, 201], [5, 202], [6, 203]]) {
    upsertModelCall(call({ model: "A", input_tokens: input, updated_at: 150 }));
    derive();
    expect(post(collector.takePage()).accepted.token_usage).toBe(1);
    expect(readPair(db, edge.id)).toEqual([input, version]);
    expect(readPair(collector.db, "local")).toEqual([input, version]);
  }
  expect(post({ deletions: replacement.deletions }).accepted.deletions).toBe(0);
  for (const [source, machine] of [[db, edge.id], [collector.db, "local"]] as const) {
    expect(readPair(source, machine)).toEqual([6, 203]);
    expect(tomb(source, machine)).toBe(200);
    expect(source.getSessionTokenUsage("frozen", machine)).toMatchObject([{ input_tokens: token.input_tokens }]);
  }
});

it.each(["deletion first", "backfill first"])("ships a delta replacement with %s", async order => {
  const collector = await openCollector();
  const delta = call({ provider: "openai", call_id: "delta", usage_quality: "delta", input_tokens: 7, output_tokens: 5 });
  collector.telemetry.upsertModelCall(delta);
  expect(post(collector.takePage()).accepted.model_calls).toBe(1);
  const exact = { ...delta, usage_quality: "exact", call_id: "response-1", origin: "backfill" } as const;
  collector.telemetry.deleteSyncedRows("model_calls", [["openai", "delta"]]);
  collector.telemetry.upsertModelCall(exact);
  const deleted = collector.takePage(["deletions"]);
  const backfill = collector.takePage(["model_calls_backfill"]);
  const delivery = order === "deletion first" ? [deleted, backfill] : [backfill, deleted];
  for (const page of delivery) expect(post(page).rejected).toEqual([]);
  expect(post(deleted).duplicates).toBe(1);
  for (const calls of [store.listSessionCalls("s", edge.id), collector.telemetry.listSessionCalls("s")]) {
    expect(calls).toEqual([exact]);
    expect(calls.reduce((sum, row) => sum + row.input_tokens + row.output_tokens, 0)).toBe(12);
  }
});

it("keeps hook secrets off the hub", async () => {
  const collector = await openCollector();
  const { processMonitorEvent } = await import("@/lib/monitor-ingest");
  const { toPreview } = await import("@/lib/telemetry/redact");
  const nested = (env: Record<string, unknown>) => ({ items: [{ env }], PRIVATE_TAG: "public" });
  const raw = nested({ HC_TERMINAL_ID: "t7", PRIVATE_TAG: "orchid-42" });
  const expected = nested({ HC_TERMINAL_ID: "t7" });
  const secret = "sk-ant-" + "X".repeat(48);
  const build = (payload: Record<string, unknown>): MonitorEventInput => {
    const script = "import json,runpy,sys; print(json.dumps(runpy.run_path(sys.argv[1])['build_body'](json.load(sys.stdin))))";
    return JSON.parse(execFileSync("python3", ["-S", "-c", script, "hooks/agent-monitor-hook.py"], {
      env: { NODE_ENV: "test", PATH: process.env.PATH, CLAUDE_HOOK_TYPE: "PostToolUse" },
      input: JSON.stringify(payload), encoding: "utf8",
    }));
  };
  const prefix = "a".repeat(1993) + " ";
  processMonitorEvent({ ...build({ session_id: "s", tool_result: prefix + secret, cwd: "/synthetic/" + secret,
    tool_input: { description: "d".repeat(197) + " " + secret, file_path: "/synthetic/" + secret } }), source_id: "clipped" });
  processMonitorEvent({ ...build({ session_id: "s", tool_name: "Read", tool_result: raw,
    tool_input: { description: secret, file_path: "/repo/" + secret } }), source_id: "nested" });
  collector.telemetry.upsertToolStep(step({ started_at: now, ended_at: now, updated_at: now, result_preview: toPreview(raw).preview }));
  const check = (ev: { summary: string | null; content: string | null; files_affected: string | null } | undefined,
    tool: { result_preview: string | null } | undefined) => {
    expect(ev?.summary).toBe("[REDACTED]");
    expect(JSON.parse(ev!.content!)).toEqual(expected);
    expect(JSON.parse(ev!.files_affected!)).toEqual(["/repo/[REDACTED]"]);
    expect(tool?.result_preview).toEqual(expect.any(String));
    expect(JSON.parse(tool!.result_preview!)).toEqual(expected);
    expect(JSON.stringify([ev, tool])).not.toContain("orchid-42");
    expect(JSON.stringify([ev, tool])).not.toContain(secret);
  };
  const checkEvents = (events: NonNullable<SyncBatch["events"]> | ReturnType<typeof db.listRecentEvents>,
    tool: ReturnType<typeof step> | undefined) => {
    const clipped = events.find(ev => ev.source_id === "clipped");
    expect(clipped).toMatchObject({
      summary: ("d".repeat(197) + " [REDACTED]").slice(0, 200), content: (prefix + "[REDACTED]").slice(0, 2000),
      files_affected: JSON.stringify(["/synthetic/[REDACTED]"]),
    });
    check(events.find(ev => ev.source_id === "nested"), tool);
  };
  checkEvents(collector.db.listRecentEvents(2, undefined, "local"), collector.telemetry.listSessionSteps("s")[0]);
  const wire = collector.takePage();
  checkEvents(wire.events ?? [], wire.tool_steps?.[0]);
  expect(post(wire).rejected).toEqual([]);
  checkEvents(db.listRecentEvents(2, undefined, edge.id), store.listSessionSteps("s", edge.id)[0]);
});

it("re-masks old-format event fields, JSON paths and telemetry previews at the hub", () => {
  const secret = "sk-ant-" + "X".repeat(48);
  const paths = JSON.stringify(['/repo/"quote"/' + secret]);
  const maskedPaths = ['/repo/"quote"/[REDACTED]'];
  const result = post({
    events: [{ ...event("old"), summary: secret, content: "result " + secret, files_affected: paths }],
    model_calls: [call({ ended_at: now, updated_at: now, preview: secret })],
    tool_steps: [step({ started_at: now, ended_at: now, updated_at: now,
      input_preview: secret, result_preview: "result " + secret, files_affected: paths })],
  });
  expect(result.rejected).toEqual([]);
  const stored = db.listRecentEvents(1, undefined, edge.id)[0];
  expect(stored).toMatchObject({ summary: "[REDACTED]", content: "result [REDACTED]" });
  expect(JSON.parse(stored.files_affected!)).toEqual(maskedPaths);
  expect(broadcast).toHaveBeenCalledWith({ type: "event_created", data: expect.objectContaining({
    summary: stored.summary, content: stored.content, files_affected: stored.files_affected,
  }) });
  expect(store.listSessionCalls("s", edge.id)[0].preview).toBe("[REDACTED]");
  const storedStep = store.listSessionSteps("s", edge.id)[0];
  expect(storedStep).toMatchObject({ input_preview: "[REDACTED]", result_preview: "result [REDACTED]" });
  expect(JSON.parse(storedStep.files_affected!)).toEqual(maskedPaths);
});

it("ignores remote storage fields and stale content before any deletion", () => {
  const overrides = { machine_id: "other", row_hash: "untrusted", sync_seq: -100, previews_cleared_at: now };
  const current = call({ ended_at: now, updated_at: now, preview: "public" });
  const initial = post({ model_calls: [{ ...current, ...overrides }], token_usage: [token],
    events: [{ ...event("project"), ...overrides }] });
  expect(initial.rejected).toEqual([]);
  const stored = () => db.getDb().prepare("SELECT * FROM model_calls WHERE machine_id=? AND call_id=? AND provider=?")
    .get(edge.id, current.call_id, current.provider);
  const first = stored();
  expect(first).toMatchObject({ machine_id: edge.id, row_hash: expect.stringMatching(/^[0-9a-f]{40}$/),
    sync_seq: expect.any(Number), previews_cleared_at: null, preview: "public" });
  expect(first).not.toMatchObject({ sync_seq: -100 });
  expect(store.listSessionCalls("s", "other")).toEqual([]);
  const total = db.getSessionTokenUsage("shared", edge.id);
  const stale = post({ model_calls: [{ ...current, updated_at: now - 1, input_tokens: 50 }],
    token_usage: [{ ...token, updated_at: now - 1, cost: 4 }] });
  expect(stale.duplicates).toBe(2);
  expect(stored()).toEqual(first);
  expect(db.getSessionTokenUsage("shared", edge.id)).toEqual(total);
  expect(JSON.stringify(broadcast.mock.calls)).not.toContain("untrusted");
  expect(broadcast).toHaveBeenCalledTimes(2);
});

it("keeps the newer session state when an older session row arrives later", () => {
  const newer = { ...session, status: "completed" as const, ended_at: now, updated_at: now, metadata: '{"v":2}' };
  const older = { ...session, status: "active" as const, ended_at: null, updated_at: now - 5000, metadata: '{"v":1}' };
  expect(post({ sessions: [newer] }).accepted.sessions).toBe(1);
  const replay = post({ sessions: [older] });
  expect(replay.rejected).toEqual([]);
  expect(replay.accepted.sessions).toBe(0);
  expect(replay.duplicates).toBe(1);
  expect(db.getDb().prepare("SELECT status, ended_at, updated_at, metadata FROM sessions WHERE machine_id=? AND id=?").get(edge.id, session.id))
    .toEqual({ status: "completed", ended_at: now, updated_at: now, metadata: '{"v":2}' });
  const same = post({ sessions: [{ ...newer, metadata: '{"v":3}' }] });
  expect(same.accepted.sessions).toBe(1);
  expect(db.getDb().prepare("SELECT metadata FROM sessions WHERE machine_id=? AND id=?").pluck().get(edge.id, session.id)).toBe('{"v":3}');
});

it("rejects quota epochs sent in seconds instead of milliseconds", () => {
  const ms = 1_800_000_000_000;
  const result = post({ quota_samples: [
    sample({ observed_at: 1_800_000_000 }),
    sample({ observed_at: ms, resets_at: 1_800_003_600 }),
    sample({ observed_at: ms + 1, resets_at: ms + 3_600_000 }),
    sample({ observed_at: ms + 2, resets_at: null }),
  ] });
  expect(result.rejected).toEqual([
    { stream: "quota_samples", key: "openai:default:codex:10080m", reason: "invalid observed_at" },
    { stream: "quota_samples", key: "openai:default:codex:10080m", reason: "invalid resets_at" },
  ]);
  expect(result.accepted.quota_samples).toBe(2);
});
