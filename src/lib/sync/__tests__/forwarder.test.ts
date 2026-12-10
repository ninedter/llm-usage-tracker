import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_BATCH_SIZE } from "@/lib/machine";
import { call, sample, step, turn } from "@/lib/telemetry/__tests__/fixtures/rows";
import { maskSecrets } from "@/lib/telemetry/redact";
import type { SyncBatch } from "@/lib/sync/types";

const liveReaders = vi.hoisted(() => ({
  grok: vi.fn(), antigravity: vi.fn(),
}));
vi.mock("@/lib/monitor/grok-live", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/monitor/grok-live")>(), readGrokLive: liveReaders.grok,
}));
vi.mock("@/lib/monitor/antigravity-live", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/monitor/antigravity-live")>(), readAntigravityLive: liveReaders.antigravity,
}));

let dir: string;
let db: typeof import("@/lib/db");
let store: typeof import("@/lib/telemetry/store");
let forwarder: typeof import("@/lib/sync/forwarder");
const forwarderKey = Symbol.for("llm-usage-tracker.sync-forwarder");

const counters = {
  sessions: 0, agents: 0, events: 0, token_usage: 0, daily_usage: 0, snapshots: 0,
  model_calls: 0, tool_steps: 0, turns: 0, deletions: 0, quota_samples: 0,
  model_calls_backfill: 0, tool_steps_backfill: 0, turns_backfill: 0,
};

function ok(interval = 10, rejected: { stream: "events"; key: string; reason: string }[] = [], live?: boolean, accepted: Record<string, unknown> = counters) {
  return new Response(JSON.stringify({ success: true, data: {
    machine_id: "test-machine", accepted, duplicates: 0, rejected,
    config: { sync_interval_minutes: interval, ...(live === undefined ? {} : { live_monitor_enabled: live }) },
  } }), { status: 200, headers: { "Content-Type": "application/json" } });
}

function fakeTimers() {
  const jobs: { fn: () => void; ms: number; cleared: boolean }[] = [];
  return {
    jobs,
    setTimer: (fn: () => void, ms: number) => {
      const job = { fn, ms, cleared: false };
      jobs.push(job);
      return job;
    },
    clearTimer: (job: unknown) => { (job as typeof jobs[number]).cleared = true; },
    active: () => jobs.filter(job => !job.cleared),
  };
}

async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[forwarderKey];
  dir = mkdtempSync(join(tmpdir(), "sync-forwarder-"));
  process.env.LLM_DATA_DIR = dir;
  process.env.HUB_URL = "http://hub.example:3789";
  process.env.MACHINE_ID = "test-machine";
  process.env.MACHINE_LABEL = "Test machine";
  process.env.INGEST_TOKEN = "fake-test-token-123";
  process.env.GROK_SESSIONS_DIR = join(dir, "missing-grok");
  process.env.GROK_BOT_CACHE_DIR = join(dir, "missing-grok-cache");
  process.env.ANTIGRAVITY_USAGE_DIR = join(dir, "missing-antigravity");
  vi.resetModules();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  liveReaders.grok.mockReset().mockReturnValue({ state: "missing", calls: [] });
  liveReaders.antigravity.mockReset().mockReturnValue({ state: "missing", calls: [] });
  db = await import("@/lib/db");
  store = await import("@/lib/telemetry/store");
  forwarder = await import("@/lib/sync/forwarder");
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[forwarderKey];
  db.getDb().close();
  for (const key of ["LLM_DATA_DIR", "HUB_URL", "MACHINE_ID", "MACHINE_LABEL", "INGEST_TOKEN", "GROK_SESSIONS_DIR", "GROK_BOT_CACHE_DIR", "ANTIGRAVITY_USAGE_DIR"]) delete process.env[key];
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function seedRows(count: number) {
  db.getDb().prepare("INSERT INTO sessions (id, started_at, updated_at) VALUES ('s', 1, 1)").run();
  const insert = db.getDb().prepare("INSERT INTO token_usage (session_id, model, updated_at) VALUES ('s', ?, 1)");
  db.getDb().transaction(() => { for (let i = 0; i < count; i++) insert.run(`model-${i}`); })();
  db.getDb().prepare("UPDATE token_usage SET sync_seq = 0").run();
}

function seedMonitor(id = "live-session") {
  db.createSession({ id, status: "active", project: "test", cwd: dir, entrypoint: "cli", started_at: 1, ended_at: null, metadata: null });
  db.createEvent({ agent_id: "main", session_id: id, event_type: "tool_call", tool_name: "Read", summary: null, content: null, files_affected: null, timestamp: 2 });
}

function body(fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>, index: number) {
  return JSON.parse(String(fetchImpl.mock.calls[index][1]?.body));
}

async function openHub() {
  vi.resetModules();
  process.env.LLM_DATA_DIR = mkdtempSync(join(dir, "hub-"));
  try {
    const hubDb = (await import("@/lib/db")).getDb();
    const hubStore = await import("@/lib/telemetry/store");
    return { db: hubDb, store: hubStore };
  } finally {
    process.env.LLM_DATA_DIR = dir;
  }
}

function backfillCursors() {
  return (["model_calls_backfill", "tool_steps_backfill", "turns_backfill"] as const).map(db.getSyncCursor);
}

function enqueueDeletion() {
  store.upsertModelCall(call({ call_id: "removed" }));
  store.deleteSyncedRows("model_calls", [["anthropic", "removed"]]);
}

describe("collector forwarder", () => {
  it("sends a live call between two backfill pages", async () => {
    db.getDb().prepare(`WITH RECURSIVE history(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM history WHERE i<100000)
      INSERT INTO model_calls (provider, call_id, session_id, agent_id, model, ended_at, origin, row_hash, updated_at)
      SELECT 'openai', 'h' || i, 's', 'a', 'm', 1, 'backfill', 'hash', 1 FROM history`).run();
    store.upsertModelCall(call({ call_id: "first" }));
    db.setLiveMonitorEnabled("collector_live_monitor_enabled", false);
    const order: string[] = [];
    const historyIds = new Set<string>();
    const positions: number[] = [];
    const secondPage: SyncBatch[] = [];
    let concurrent = 0, maxConcurrentPosts = 0, largestWireArray = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      maxConcurrentPosts = Math.max(maxConcurrentPosts, ++concurrent);
      const batch: SyncBatch = JSON.parse(String(init?.body));
      for (const rows of Object.values(batch)) {
        if (Array.isArray(rows)) largestWireArray = Math.max(largestWireArray, rows.length);
      }
      const calls = batch.model_calls ?? [];
      if (calls.length) {
        positions.push(db.getSyncCursor("model_calls_backfill").seq);
        order.push(calls.every(row => row.origin === "backfill") ? "backfill" :
          calls.every(row => row.origin === "live") ? `live:${calls[0].call_id}` : "mixed");
      }
      if (calls.some(row => row.call_id === "second")) secondPage.push(batch);
      const firstHistory = historyIds.size === 0;
      for (const row of calls) if (row.origin === "backfill") historyIds.add(row.call_id);
      await Promise.resolve();
      if (firstHistory && historyIds.size) {
        store.upsertModelCall(call({ call_id: "second" }));
        store.upsertToolStep(step({ call_id: "second" }));
        store.upsertTurn(turn());
        enqueueDeletion();
      }
      concurrent--;
      return ok();
    };
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    expect(await forwarder.runSync("startup")).toBe("sent");
    expect(order.slice(0, 4)).toEqual(["live:first", "backfill", "live:second", "backfill"]);
    expect(maxConcurrentPosts).toBe(1);
    expect(historyIds.size).toBe(100000);
    expect(largestWireArray).toBeLessThanOrEqual(500);
    expect(positions[2]).toBeGreaterThan(positions[1]);
    expect(positions[3]).toBe(positions[2]);
    expect(secondPage).toMatchObject([{ model_calls: [{ call_id: "second" }], tool_steps: [{ call_id: "second" }],
      turns: [{ turn_id: "s:t" }], deletions: [{ row_key: '["anthropic","removed"]' }] }]);
  }, 60_000);

  it("sends new calls, steps and turns on the 2 s timer", async () => {
    const timers = fakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await forwarder.runSync("startup");
    mkdirSync(process.env.GROK_SESSIONS_DIR!);
    store.upsertModelCall(call({ origin: "backfill", call_id: "old" }));
    store.recordQuotaSample(sample());
    expect(await forwarder.runLiveTick()).toBe("idle");
    store.upsertModelCall(call());
    store.upsertToolStep(step());
    store.upsertTurn(turn());
    timers.active().find(job => job.ms === 2000)!.fn();
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(body(fetchImpl, 1)).toMatchObject({
      model_calls: [call()], tool_steps: [step()], turns: [turn()], quota_samples: [], token_usage: [], daily_usage: [],
    });
    expect((body(fetchImpl, 1) as SyncBatch).snapshots!.every(row => row.kind === "monitor_live")).toBe(true);
  });

  it("replays a deletion-only live POST after a missing ACK without moving history cursors", async () => {
    const hub = await openHub();
    try {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => ok())
        .mockImplementation(async (_url, init) => {
          const batch: SyncBatch = JSON.parse(String(init?.body));
          for (const row of batch.deletions!) {
            hub.store.applyDeletionTombstone(row.table_name, JSON.parse(row.row_key), row.deleted_at, batch.machine_id);
          }
          return fetchImpl.mock.calls.length === 2 ? ok(10, [], undefined, {}) : ok();
        });
      forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
      await forwarder.runSync("startup");
      const history = backfillCursors();
      const before = db.getSyncCursor("deletions");
      enqueueDeletion();
      expect(await forwarder.runLiveTick()).toBe("failed");
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const batch: SyncBatch = body(fetchImpl, 1);
      expect(Object.entries(batch).filter(([, rows]) => Array.isArray(rows) && rows.length).map(([key]) => key)).toEqual(["deletions"]);
      expect(batch.deletions).toMatchObject([{ table_name: "model_calls", row_key: '["anthropic","removed"]' }]);
      expect(db.getSyncCursor("deletions")).toEqual(before);
      expect(backfillCursors()).toEqual(history);
      expect(await forwarder.runSync("retry")).toBe("sent");
      expect(body(fetchImpl, 2).deletions).toEqual(batch.deletions);
      expect(db.getSyncCursor("deletions").seq).toBeGreaterThan(before.seq);
      expect(backfillCursors()).toEqual(history);
      expect(hub.db.prepare("SELECT machine_id, row_key FROM sync_deletions").all()).toEqual([
        { machine_id: "test-machine", row_key: '["anthropic","removed"]' },
      ]);
    } finally {
      hub.db.close();
    }
  });

  it.each(["model_calls", "tool_steps", "turns", "quota_samples", "model_calls_backfill",
    "tool_steps_backfill", "turns_backfill"] as const)("requires the accepted counter for %s before committing", async stream => {
    const origin = stream.endsWith("_backfill") ? "backfill" : "live";
    store.upsertModelCall(call({ origin }));
    store.upsertToolStep(step({ origin }));
    store.upsertTurn(turn({ origin }));
    if (origin === "live") {
      store.recordQuotaSample(sample());
      store.upsertModelCall(call({ origin: "backfill", call_id: "later" }));
    }
    const oldCounters: Partial<typeof counters> = { ...counters };
    delete oldCounters[stream];
    const positions = () => [db.getSyncCursor("model_calls"), db.getSyncCursor("tool_steps"),
      db.getSyncCursor("turns"), db.getSyncCursor("quota_samples"), ...backfillCursors()];
    const before = positions();
    let after413: ReturnType<typeof positions> | undefined;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 413 }))
      .mockImplementationOnce(async () => {
        after413 = positions();
        return ok(10, [], undefined, oldCounters);
      }).mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    expect(await forwarder.runSync("startup")).toBe("backoff");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(body(fetchImpl, 1)).toEqual(body(fetchImpl, 0));
    expect(after413).toEqual(before);
    expect(positions()).toEqual(before);
    expect(await forwarder.runSync("retry")).toBe("sent");
    expect(body(fetchImpl, 2)).toEqual(body(fetchImpl, 0));
    expect(db.getSyncCursor(stream).seq).toBeGreaterThan(-1);
    if (origin === "live") expect(body(fetchImpl, 3).model_calls).toEqual([call({ origin: "backfill", call_id: "later" })]);
  });

  it("sends empty expired previews on reconnect", async () => {
    const t0 = Date.now();
    let clock = t0;
    const times = { started_at: t0, ended_at: t0, updated_at: t0 };
    const preview = maskSecrets("example password=fixture");
    store.upsertModelCall(call({ ...times, preview }));
    store.upsertToolStep(step({ ...times, input_preview: preview, result_preview: preview }));
    expect(store.listSessionCalls("s")[0].preview).toBe("example [REDACTED]");
    expect(store.listSessionSteps("s")[0]).toMatchObject({ input_preview: "example [REDACTED]", result_preview: "example [REDACTED]" });
    const sequences = () => (["model_calls", "tool_steps"] as const).map(table =>
      db.getDb().prepare(`SELECT sync_seq FROM ${table} WHERE machine_id = 'local'`).pluck().get());
    const before = sequences();
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("offline")).mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, now: () => clock, setTimer: fakeTimers().setTimer });
    expect(await forwarder.runSync("startup")).toBe("backoff");
    clock = t0 + 31 * 86_400_000;
    expect(await forwarder.runSync("retry")).toBe("sent");
    const batch: SyncBatch = body(fetchImpl, 1);
    expect(batch.model_calls).toEqual([call(times)]);
    expect(batch.tool_steps).toEqual([step(times)]);
    const hub = await openHub();
    try {
      hub.store.applyInboundModelCall(batch.model_calls![0], batch.machine_id);
      hub.store.applyInboundToolStep(batch.tool_steps![0], batch.machine_id);
      expect(hub.store.listSessionCalls("s", batch.machine_id)).toEqual([call(times)]);
      expect(hub.store.listSessionSteps("s", batch.machine_id)).toEqual([step(times)]);
    } finally {
      hub.db.close();
    }
    expect(sequences()).toEqual(before);
  });

  it("sends quota samples on a full run when Monitor streams are idle", async () => {
    store.recordQuotaSample(sample());
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    expect(await forwarder.runSync("startup")).toBe("sent");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(body(fetchImpl, 0).quota_samples).toEqual([sample()]);
  });

  it("commits skipped ranges from both tiers on ACK and defers a trailing excluded range", async () => {
    const hidden = (n: number) => sample({ observed_at: n, used_percent: n, source: "poll" });
    const hookDir = join(process.env.GROK_SESSIONS_DIR!, "project", "hook-copy");
    mkdirSync(hookDir, { recursive: true });
    writeFileSync(join(hookDir, "events.jsonl"), "{}\n");
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const batch: SyncBatch = JSON.parse(String(init?.body));
      if (batch.model_calls?.length) store.recordQuotaSample(hidden(2));
      return ok();
    });
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await forwarder.runSync("startup");
    fetchImpl.mockClear();
    store.recordQuotaSample(hidden(1));
    const dbConn = db.getDb();
    dbConn.prepare(`WITH RECURSIVE history(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM history WHERE i<?)
      INSERT INTO model_calls (provider, call_id, session_id, agent_id, model, ended_at, origin, row_hash, updated_at)
      SELECT 'anthropic', 'hidden-' || i, 'hook-copy', 'a', 'm', 1, 'backfill', 'hash', 1 FROM history`).run(MAX_BATCH_SIZE);
    store.upsertModelCall(call({ origin: "backfill" }));
    expect(await forwarder.runSync("manual")).toBe("sent");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(body(fetchImpl, 0).model_calls).toEqual([call({ origin: "backfill" })]);
    const quotaPosition = (obs: number) => dbConn.prepare("SELECT sync_seq AS seq, rowid FROM quota_samples WHERE observed_at = ?").get(obs);
    expect(db.getSyncCursor("quota_samples")).toEqual(quotaPosition(1));
    expect(db.getSyncCursor("model_calls_backfill")).toEqual(dbConn.prepare("SELECT sync_seq AS seq, rowid FROM model_calls WHERE call_id = 'c'").get());
    expect(await forwarder.runSync("manual")).toBe("idle");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(db.getSyncCursor("quota_samples")).toEqual(quotaPosition(2));
  });

  it("sends only Monitor streams on a live tick, without touching the schedule", async () => {
    const timers = fakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, now: () => 1000, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await settle();
    const next = forwarder.getCollectorStatus()?.next_sync_at;
    seedMonitor();
    expect(await forwarder.runLiveTick()).toBe("sent");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(body(fetchImpl, 1).sessions).toHaveLength(1);
    expect(body(fetchImpl, 1).events).toHaveLength(1);
    expect(body(fetchImpl, 1).token_usage).toEqual([]);
    expect(body(fetchImpl, 1).daily_usage).toEqual([]);
    expect(body(fetchImpl, 1).snapshots.every((snapshot: { kind: string }) => snapshot.kind === "monitor_live")).toBe(true);
    expect(forwarder.getCollectorStatus()).toMatchObject({ next_sync_at: next, last_live_at: 1000, live_requests_total: 1 });
  });

  it("arms a 2000 ms live loop and reads live sources on every second tick", async () => {
    const timers = fakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await settle();
    expect(timers.active().filter(job => job.ms === 2000)).toHaveLength(1);
    timers.active().find(job => job.ms === 2000)!.fn();
    await settle();
    expect(liveReaders.grok).not.toHaveBeenCalled();
    timers.active().filter(job => job.ms === 2000).at(-1)!.fn();
    await settle();
    expect(liveReaders.grok).toHaveBeenCalledTimes(1);
    expect(liveReaders.antigravity).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("makes no request when a tick finds nothing to send", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    seedRows(0);
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    expect(await forwarder.runLiveTick()).toBe("idle");
    expect(await forwarder.runLiveTick()).toBe("idle");
    db.getDb().prepare("INSERT INTO token_usage (session_id, model, updated_at) VALUES ('s', 'model', 1)").run();
    expect(await forwarder.runLiveTick()).toBe("idle");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("passes excluded Grok hook pages to deliver a later local event without an empty request", async () => {
    const grokDir = join(dir, "missing-grok", "project", "grok-hook");
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(join(grokDir, "events.jsonl"), "{}\n");
    db.createSession({ id: "local", status: "active", project: "test", cwd: dir, entrypoint: "cli", started_at: 1, ended_at: null, metadata: null });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    db.getDb().prepare("INSERT INTO sessions (id, provider, started_at, updated_at) VALUES ('grok-hook', 'anthropic', 1, 1)").run();
    const insertEvent = db.getDb().prepare("INSERT INTO agent_events (agent_id, session_id, source_id, event_type, timestamp, created_at) VALUES ('main', ?, ?, 'tool_call', 2, 2)");
    db.getDb().transaction(() => {
      for (let i = 0; i < MAX_BATCH_SIZE; i++) insertEvent.run("grok-hook", `grok-${i}`);
      insertEvent.run("local", "eligible");
    })();

    const sessionBefore = db.getSyncCursor("sessions");
    expect(await forwarder.runLiveTick()).toBe("sent");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(body(fetchImpl, 1).events.map((row: { source_id: string }) => row.source_id)).toEqual(["eligible"]);
    expect(body(fetchImpl, 1).sessions).toEqual([]);
    expect(db.getSyncCursor("sessions").seq).toBeGreaterThan(sessionBefore.seq);
    expect(forwarder.getCollectorStatus()?.live_requests_total).toBe(1);
  });

  it("keeps durable cursors unchanged when an eligible row behind excluded pages fails", async () => {
    const grokDir = join(dir, "missing-grok", "project", "grok-hook");
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(join(grokDir, "events.jsonl"), "{}\n");
    db.createSession({ id: "local", status: "active", project: "test", cwd: dir, entrypoint: "cli", started_at: 1, ended_at: null, metadata: null });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok()).mockRejectedValueOnce(new Error("offline"));
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    db.getDb().prepare("INSERT INTO sessions (id, provider, started_at, updated_at) VALUES ('grok-hook', 'anthropic', 1, 1)").run();
    const insertEvent = db.getDb().prepare("INSERT INTO agent_events (agent_id, session_id, source_id, event_type, timestamp, created_at) VALUES ('main', ?, ?, 'tool_call', 2, 2)");
    db.getDb().transaction(() => {
      for (let i = 0; i < MAX_BATCH_SIZE; i++) insertEvent.run("grok-hook", `grok-${i}`);
      insertEvent.run("local", "eligible");
    })();
    const before = { sessions: db.getSyncCursor("sessions"), events: db.getSyncCursor("events") };

    expect(await forwarder.runLiveTick()).toBe("failed");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(body(fetchImpl, 1).events.map((row: { source_id: string }) => row.source_id)).toEqual(["eligible"]);
    expect(db.getSyncCursor("sessions")).toEqual(before.sessions);
    expect(db.getSyncCursor("events")).toEqual(before.events);
  });

  it("leaves excluded-only pages uncommitted and makes no request", async () => {
    const grokDir = join(dir, "missing-grok", "project", "grok-hook");
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(join(grokDir, "events.jsonl"), "{}\n");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    db.getDb().prepare("INSERT INTO sessions (id, provider, started_at, updated_at) VALUES ('grok-hook', 'anthropic', 1, 1)").run();
    const insertEvent = db.getDb().prepare("INSERT INTO agent_events (agent_id, session_id, source_id, event_type, timestamp, created_at) VALUES ('main', 'grok-hook', ?, 'tool_call', 2, 2)");
    db.getDb().transaction(() => { for (let i = 0; i < MAX_BATCH_SIZE + 1; i++) insertEvent.run(`grok-${i}`); })();
    const before = { sessions: db.getSyncCursor("sessions"), events: db.getSyncCursor("events") };

    expect(await forwarder.runLiveTick()).toBe("idle");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(db.getSyncCursor("sessions")).toEqual(before.sessions);
    expect(db.getSyncCursor("events")).toEqual(before.events);
  });

  it("sends one backlog page per tick until drained without a new local change", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    db.createSession({ id: "local", status: "active", project: "test", cwd: dir, entrypoint: "cli", started_at: 1, ended_at: null, metadata: null });
    const insertEvent = db.getDb().prepare("INSERT INTO agent_events (agent_id, session_id, source_id, event_type, timestamp, created_at) VALUES ('main', 'local', ?, 'tool_call', 2, 2)");
    db.getDb().transaction(() => { for (let i = 0; i < MAX_BATCH_SIZE + 1; i++) insertEvent.run(`event-${i}`); })();

    expect(await forwarder.runLiveTick()).toBe("sent");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(body(fetchImpl, 1).events).toHaveLength(MAX_BATCH_SIZE);
    expect(await forwarder.runLiveTick()).toBe("sent");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(body(fetchImpl, 2).events).toHaveLength(1);
    expect(await forwarder.runLiveTick()).toBe("idle");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("retries a live 413 with a smaller page on the next tick", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(new Response(null, { status: 413 })).mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    db.createSession({ id: "local", status: "active", project: "test", cwd: dir, entrypoint: "cli", started_at: 1, ended_at: null, metadata: null });
    const insertEvent = db.getDb().prepare("INSERT INTO agent_events (agent_id, session_id, source_id, event_type, timestamp, created_at) VALUES ('main', 'local', ?, 'tool_call', 2, 2)");
    db.getDb().transaction(() => { for (let i = 0; i < MAX_BATCH_SIZE + 1; i++) insertEvent.run(`event-${i}`); })();
    const before = db.getSyncCursor("events");

    expect(await forwarder.runLiveTick()).toBe("skipped");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(db.getSyncCursor("events")).toEqual(before);
    expect(await forwarder.runLiveTick()).toBe("sent");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(body(fetchImpl, 2).events).toHaveLength(Math.floor(MAX_BATCH_SIZE / 2));
  });

  it("does not send again after calls merely age out", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    liveReaders.grok.mockReturnValue({ state: "ready", calls: [{ id: "done", sessionId: "g", model: "grok", kind: "completed", at: 1 }] });
    await forwarder.runLiveTick();
    expect(await forwarder.runLiveTick()).toBe("sent");
    liveReaders.grok.mockReturnValue({ state: "ready", calls: [] });
    await forwarder.runLiveTick();
    expect(await forwarder.runLiveTick()).toBe("idle");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("runs a scheduled sync after an in-flight live flush instead of sharing it", async () => {
    const timers = fakeTimers();
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok()).mockReturnValueOnce(pending).mockResolvedValue(ok());
    forwarder.startForwarder({ fetchImpl, now: () => 1000, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await settle();
    seedMonitor();
    const live = forwarder.runLiveTick();
    await settle();
    timers.active().find(job => job.ms !== 2000)!.fn();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    release(ok());
    await live;
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(body(fetchImpl, 2).token_usage).toEqual([]);
    expect(forwarder.getCollectorStatus()?.next_sync_at).toBe(601000);
  });

  it("queues Sync now behind a live flush without clearing its timer early", async () => {
    const timers = fakeTimers();
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok()).mockReturnValueOnce(pending).mockResolvedValueOnce(ok());
    forwarder.startForwarder({ fetchImpl, now: () => 1000, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await settle();
    seedMonitor();
    const live = forwarder.runLiveTick();
    const next = forwarder.getCollectorStatus()?.next_sync_at;
    const manual = forwarder.syncNow();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(forwarder.getCollectorStatus()?.next_sync_at).toBe(next);
    release(ok());
    await live;
    await manual;
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(forwarder.getCollectorStatus()?.next_sync_at).toBe(601000);
  });

  it("deduplicates live reader warnings in collector status", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    liveReaders.grok.mockImplementation(() => { throw new Error("private path"); });
    for (let i = 0; i < 4; i++) await forwarder.runLiveTick();
    expect(forwarder.getCollectorStatus()?.snapshot_warnings).toEqual(["grok live calls are unreadable"]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps live reader warnings after a full sync", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    liveReaders.grok.mockImplementation(() => { throw new Error("private path"); });
    await forwarder.runLiveTick();
    await forwarder.runLiveTick();
    expect(forwarder.getCollectorStatus()?.snapshot_warnings).toEqual(["grok live calls are unreadable"]);

    mkdirSync(process.env.ANTIGRAVITY_USAGE_DIR!);
    writeFileSync(join(process.env.ANTIGRAVITY_USAGE_DIR!, "analytics.json"), "{invalid");
    await forwarder.runSync("manual");
    expect(forwarder.getCollectorStatus()?.snapshot_warnings).toEqual([
      "antigravity analytics snapshot is unreadable", "grok live calls are unreadable",
    ]);
  });

  it("backs off on a failed live flush and stays quiet until a retry succeeds", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok()).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    seedMonitor();
    expect(await forwarder.runLiveTick()).toBe("failed");
    expect(forwarder.getCollectorStatus()?.state).toBe("backoff");
    seedMonitor("second");
    expect(await forwarder.runLiveTick()).toBe("skipped");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await forwarder.runSync("retry");
    expect(forwarder.getCollectorStatus()?.state).toBe("ok");
  });

  it("halts on 401 from a live flush", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok()).mockResolvedValueOnce(new Response(null, { status: 401 }));
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    seedMonitor();
    expect(await forwarder.runLiveTick()).toBe("failed");
    expect(forwarder.getCollectorStatus()).toMatchObject({ state: "halted", last_error: "hub rejected the ingest token" });
    expect(await forwarder.runLiveTick()).toBe("skipped");
  });

  it("follows the hub switch and keeps it when an older hub omits it", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok(10, [], false)).mockResolvedValueOnce(ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    expect(forwarder.getCollectorStatus()?.live_enabled).toBe(false);
    expect(db.getLiveMonitorEnabled("collector_live_monitor_enabled")).toBe(false);
    expect(await forwarder.runLiveTick()).toBe("skipped");
    await forwarder.runSync("manual");
    expect(forwarder.getCollectorStatus()?.live_enabled).toBe(false);
  });

  it("never logs the ingest token on a live failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok()).mockRejectedValueOnce(new Error("fake-test-token-123 network"));
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    seedMonitor();
    await forwarder.runLiveTick();
    const logs = warn.mock.calls.flat().map(String).join(" ");
    expect(logs).toContain("[REDACTED]");
    expect(logs).not.toContain("fake-test-token-123");
  });
  it("shares one forwarder across module copies", async () => {
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockReturnValueOnce(pending);
    const timers = fakeTimers();
    forwarder.startForwarder({ fetchImpl, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await forwarder.runSync("manual");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    vi.resetModules();
    const secondCopy = await import("@/lib/sync/forwarder");
    expect(secondCopy.getCollectorStatus()).toMatchObject({
      state: "backoff", last_error: expect.stringContaining("HTTP 404"),
    });
    const duplicateFetch = vi.fn<typeof fetch>();
    secondCopy.startForwarder({ fetchImpl: duplicateFetch, setTimer: timers.setTimer });
    expect(duplicateFetch).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const firstRun = forwarder.runSync("manual");
    const secondRun = secondCopy.syncNow();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    release(new Response(null, { status: 404 }));
    await Promise.all([firstRun, secondRun]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("advances cursors only on 2xx", async () => {
    seedRows(1);
    const before = db.getSyncCursor("token_usage");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await forwarder.runSync("manual");
    expect(db.getSyncCursor("token_usage")).toEqual(before);
    expect(forwarder.getCollectorStatus()?.state).toBe("backoff");
    await forwarder.syncNow();
    expect(db.getSyncCursor("token_usage").rowid).toBeGreaterThan(0);
  });

  it("drains a backlog in one run", async () => {
    seedRows(1200);
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await forwarder.runSync("manual");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(db.getSyncCursor("token_usage").rowid).toBeGreaterThan(0);
  });

  it("reduces a rejected page after 413 and restores the page size after success", async () => {
    seedRows(1200);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 413 })).mockImplementation(async () => ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await forwarder.runSync("manual");
    const lengths = fetchImpl.mock.calls.map(call => JSON.parse(String(call[1]?.body)).token_usage.length);
    expect(forwarder.getCollectorStatus()?.last_error).toBeNull();
    expect(lengths).toEqual([500, 250, 500, 450]);
    expect(db.getSyncCursor("token_usage").rowid).toBeGreaterThan(0);
  });

  it("backs off after a 413 on the minimum one-row page without advancing cursors", async () => {
    seedRows(1);
    const before = db.getSyncCursor("token_usage");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 413 }));
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await forwarder.runSync("manual");
    expect(fetchImpl.mock.calls.map(call => JSON.parse(String(call[1]?.body)).token_usage.length)).toEqual(Array(9).fill(1));
    expect(forwarder.getCollectorStatus()?.state).toBe("backoff");
    expect(db.getSyncCursor("token_usage")).toEqual(before);
  });

  it("builds snapshots once per backlog run and refreshes on the next run", async () => {
    seedRows(600);
    mkdirSync(process.env.GROK_SESSIONS_DIR!);
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
      if (fetchImpl.mock.calls.length === 1) {
        rmSync(process.env.GROK_SESSIONS_DIR!, { recursive: true });
        writeFileSync(process.env.GROK_SESSIONS_DIR!, "unreadable directory");
      }
      return ok();
    });
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await forwarder.runSync("manual");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const first = fetchImpl.mock.calls.map(call => JSON.parse(String(call[1]?.body)).snapshots);
    expect(first.map(snapshots => snapshots.length)).toEqual([1, 0]);
    expect(forwarder.getCollectorStatus()?.snapshot_warnings).toEqual([]);
    await forwarder.syncNow();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(forwarder.getCollectorStatus()?.snapshot_warnings).toContain("grok_sessions snapshot is unreadable");
  });

  it("shares one in-flight run across concurrent callers", async () => {
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    const fetchImpl = vi.fn<typeof fetch>().mockReturnValue(pending);
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    const first = forwarder.runSync("manual");
    const second = forwarder.runSync("manual");
    expect(first).toBe(second);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    release(ok());
    await first;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("acknowledges a snapshot only after a successful request", async () => {
    mkdirSync(process.env.GROK_SESSIONS_DIR!);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await forwarder.runSync("manual");
    await forwarder.syncNow();
    await forwarder.syncNow();
    const bodies = fetchImpl.mock.calls.map(call => JSON.parse(String(call[1]?.body)));
    expect(bodies.map(body => body.snapshots.length)).toEqual([1, 1, 0]);
  });

  it("exposes unreadable snapshot warnings in collector status", async () => {
    mkdirSync(process.env.ANTIGRAVITY_USAGE_DIR!);
    writeFileSync(join(process.env.ANTIGRAVITY_USAGE_DIR!, "analytics.json"), "{invalid");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(ok());
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await forwarder.runSync("manual");
    expect(forwarder.getCollectorStatus()?.snapshot_warnings).toContain("antigravity analytics snapshot is unreadable");
  });

  it("schedules the next run at the interval and learns a new interval", async () => {
    const timers = fakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok(30));
    forwarder.startForwarder({ fetchImpl, now: () => 1000, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await settle();
    expect(timers.active().filter(job => job.ms !== 2000).map(job => job.ms)).toEqual([600_000]);
    await forwarder.syncNow();
    expect(db.getSyncIntervalMinutes("collector_interval_minutes")).toBe(30);
    expect(timers.active().filter(job => job.ms !== 2000).map(job => job.ms)).toEqual([1_800_000]);
  });

  it("syncs with an empty batch to learn the interval", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(ok(15, [], undefined, {}));
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await forwarder.runSync("manual");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    for (const stream of ["sessions", "agents", "events", "token_usage", "daily_usage"]) expect(body[stream]).toEqual([]);
    expect(db.getSyncIntervalMinutes("collector_interval_minutes")).toBe(15);
  });

  it("halts on 401 until Sync now", async () => {
    const timers = fakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(ok());
    forwarder.startForwarder({ fetchImpl, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await settle();
    expect(forwarder.getCollectorStatus()).toMatchObject({ state: "halted", last_error: expect.stringContaining("ingest token") });
    expect(timers.active().filter(job => job.ms !== 2000)).toHaveLength(0);
    expect((await forwarder.syncNow()).state).toBe("ok");
  });

  it("sends the bearer token and never logs it", async () => {
    const logs = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})];
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok(10, [{ stream: "events", key: "x", reason: "fake-test-token-123" }]))
      .mockResolvedValueOnce(new Response(null, { status: 401 })).mockRejectedValueOnce(new Error("fake-test-token-123 network"));
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await forwarder.runSync("manual");
    await forwarder.runSync("manual");
    await forwarder.syncNow();
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get("Authorization")).toBe("Bearer fake-test-token-123");
    expect(logs.flatMap(spy => spy.mock.calls).flat().map(String).join(" ")).not.toContain("fake-test-token-123");
    expect(forwarder.getCollectorStatus()?.rejected_total).toBe(1);
  });

  it("backoff starts at 30 s and is capped at the interval", async () => {
    const timers = fakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    forwarder.startForwarder({ fetchImpl, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    for (let i = 0; i < 10; i++) {
      await forwarder.runSync("retry");
      const active = timers.active().filter(job => job.ms !== 2000);
      expect(active).toHaveLength(1);
      const base = Math.min(30_000 * 2 ** i, 600_000);
      expect(active[0].ms).toBeGreaterThanOrEqual(base * 0.8);
      expect(active[0].ms).toBeLessThanOrEqual(base * 1.2);
    }
  });

  it("does nothing outside collector mode", async () => {
    delete process.env.HUB_URL;
    const fetchImpl = vi.fn<typeof fetch>();
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(forwarder.getCollectorStatus()).toBeNull();
    const { POST } = await import("@/app/api/sync/run/route");
    const response = await POST();
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("NOT_A_COLLECTOR");
  });

  it("halts without a token and does not send unauthenticated requests", async () => {
    delete process.env.INGEST_TOKEN;
    const fetchImpl = vi.fn<typeof fetch>();
    forwarder.startForwarder({ fetchImpl, setTimer: fakeTimers().setTimer });
    await settle();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(forwarder.getCollectorStatus()).toMatchObject({ state: "halted", last_error: "INGEST_TOKEN is not set" });
  });
});
