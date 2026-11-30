import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
let db: typeof import("@/lib/db");
let forwarder: typeof import("@/lib/sync/forwarder");
const forwarderKey = Symbol.for("llm-usage-tracker.sync-forwarder");

function ok(interval = 10, rejected: { stream: "events"; key: string; reason: string }[] = []) {
  return new Response(JSON.stringify({ success: true, data: {
    machine_id: "test-machine", accepted: {}, duplicates: 0, rejected,
    config: { sync_interval_minutes: interval },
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

describe("collector forwarder", () => {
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
    expect(timers.active().map(job => job.ms)).toEqual([600_000]);
    await forwarder.syncNow();
    expect(db.getSyncIntervalMinutes("collector_interval_minutes")).toBe(30);
    expect(timers.active().map(job => job.ms)).toEqual([1_800_000]);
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
    expect(timers.active()).toHaveLength(0);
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
      const active = timers.active();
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
