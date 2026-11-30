import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_BATCH_SIZE } from "@/lib/machine";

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
let forwarder: typeof import("@/lib/sync/forwarder");
const forwarderKey = Symbol.for("llm-usage-tracker.sync-forwarder");

function ok(interval = 10, rejected: { stream: "events"; key: string; reason: string }[] = [], live?: boolean) {
  return new Response(JSON.stringify({ success: true, data: {
    machine_id: "test-machine", accepted: {}, duplicates: 0, rejected,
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

describe("collector forwarder", () => {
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
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(ok(15));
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
