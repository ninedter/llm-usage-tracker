import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync } from "fs";
import { call, step, turn, sample } from "@/lib/telemetry/__tests__/fixtures/rows";
import { tmpdir } from "os";
import { join } from "path";

// Load db only after LLM_DATA_DIR points at an isolated temp DB, so getDb()
// (lazy) opens the throwaway file rather than the real .data DB.
let outbox: typeof import("@/lib/sync/outbox");
let store: typeof import("@/lib/telemetry/store");
let db: typeof import("@/lib/db");

beforeAll(async () => {
  process.env.LLM_DATA_DIR = mkdtempSync(join(tmpdir(), "purge-test-"));
  db = await import("@/lib/db");
  outbox = await import("@/lib/sync/outbox");
  store = await import("@/lib/telemetry/store");
});

function clearAll() {
  const d = db.getDb();
  for (const t of [
    "agent_events", "agents", "token_usage", "sessions", "daily_usage", "app_settings",
    "model_calls", "tool_steps", "turns", "quota_samples", "model_prices", "file_ingest", "sync_deletions",
  ]) {
    d.prepare(`DELETE FROM ${t}`).run();
  }
}

beforeEach(() => {
  vi.stubEnv("HUB_URL", "");
  clearAll();
});
afterEach(() => vi.unstubAllEnvs());

// --- shared seed helpers (reused by later tasks) ---
function seedSession(id: string, startedAt: number, machineId = "local") {
  db.getDb()
    .prepare("INSERT INTO sessions (machine_id,id,status,project,cwd,entrypoint,started_at,ended_at,updated_at,metadata) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(machineId, id, "completed", "proj", "", "cli", startedAt, startedAt + 1000, startedAt + 1000, null);
}
function seedAgent(id: string, sessionId: string) {
  db.getDb()
    .prepare("INSERT INTO agents (id,session_id,parent_agent_id,type,subagent_type,description,status,current_tool,started_at,ended_at,metadata,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, sessionId, null, "main", null, "d", "completed", null, 0, null, null, 0);
}
function seedEvent(sessionId: string, ts: number) {
  db.getDb()
    .prepare("INSERT INTO agent_events (agent_id,session_id,event_type,tool_name,summary,content,files_affected,timestamp,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("a1", sessionId, "tool_call", "Read", null, null, null, ts, ts);
}
function seedTokenUsage(sessionId: string, model = "claude", cost = 1) {
  db.getDb()
    .prepare("INSERT INTO token_usage (session_id,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(sessionId, model, 100, 50, 0, 0, cost, 0);
}
const recordTables = ["model_calls", "tool_steps", "turns"] as const;

function seedRecords(machineId = "local") {
  store.upsertModelCall(call(), machineId);
  store.upsertToolStep(step({ origin: "backfill" }), machineId);
  store.upsertTurn(turn({ origin: "backfill" }), machineId);
}

function expectRecordOwners(machines: string[]) {
  for (const table of recordTables) {
    expect(db.getDb().prepare(`SELECT machine_id FROM ${table} ORDER BY machine_id`).pluck().all()).toEqual(machines);
  }
}

function seedTombstone() {
  db.getDb().prepare(`INSERT INTO sync_deletions (table_name, row_key, deleted_at)
    VALUES ('turns', '["anthropic","unrelated"]', 10)`).run();
  const page = outbox.readOutboxPage(1, ["deletions"]);
  expect(page.batch.deletions).toHaveLength(1);
  outbox.commitOutboxPage(page);
}

function tombstones() {
  return db.getDb().prepare("SELECT * FROM sync_deletions ORDER BY machine_id, table_name, row_key").all();
}

function expectTombstonesPreserved(snapshot: unknown[]) {
  expect(tombstones()).toEqual(snapshot);
  const page = outbox.readOutboxPage(1, ["deletions"]);
  expect(page.batch.deletions).toEqual([]);
  expect(page.next.deletions).toBeUndefined();
}

describe("app_settings", () => {
  it("round-trips a setting", () => {
    db.setSetting("retention_days", "30");
    expect(db.getSetting("retention_days")).toBe("30");
  });
  it("returns null for a missing key", () => {
    expect(db.getSetting("does_not_exist")).toBeNull();
  });
  it("overwrites an existing key", () => {
    db.setSetting("k", "1");
    db.setSetting("k", "2");
    expect(db.getSetting("k")).toBe("2");
  });
});

describe("previewPurge / deleteBefore", () => {
  it("purges telemetry only with its eligible session", () => {
    vi.stubEnv("HUB_URL", "https://hub.example");
    vi.stubEnv("MACHINE_ID", "collector-1");
    const cutoff = 1000;
    seedSession("s", cutoff - 1);
    seedSession("s", cutoff, "remote");
    seedRecords();
    seedRecords("remote");
    store.recordQuotaSample(sample());
    const d = db.getDb();
    d.prepare("INSERT INTO model_prices VALUES ('m',1,2,3,4,NULL,'fixture','2026-01-01',100)").run();
    d.prepare("INSERT INTO file_ingest (provider,file_path,byte_offset,last_seen_at) VALUES ('openai','session.jsonl',42,100)").run();
    const unrelated = () => ["quota_samples", "model_prices", "file_ingest"].map(table => d.prepare(`SELECT * FROM ${table}`).all());
    const original = unrelated();
    seedTombstone();

    outbox.commitOutboxPage(outbox.readOutboxPage(10, ["sessions", "model_calls", "tool_steps_backfill"]));
    const lastTurnCursor = outbox.readOutboxPage(1, ["turns_backfill"]).next.turns_backfill!;
    db.setSyncCursor("turns", lastTurnCursor);
    db.setSyncCursor("turns_backfill", { seq: lastTurnCursor.seq, rowid: lastTurnCursor.rowid - 1 });
    const pending = { sessions: 0, model_calls: 0, tool_steps: 0, turns: 0 };
    expect(db.previewPurge(cutoff)).toMatchObject(pending);
    expect(db.deleteBefore(cutoff)).toMatchObject(pending);
    expectRecordOwners(["local", "remote"]);

    db.setSyncCursor("turns_backfill", lastTurnCursor);
    const beforePreview = tombstones();
    const preview = db.previewPurge(cutoff);
    expect(preview).toMatchObject({ sessions: 1, model_calls: 1, tool_steps: 1, turns: 1 });
    expectRecordOwners(["local", "remote"]);
    expectTombstonesPreserved(beforePreview);
    const beforeDelete = tombstones();
    expect(db.deleteBefore(cutoff)).toEqual(preview);
    expectTombstonesPreserved(beforeDelete);
    expectRecordOwners(["remote"]);
    expect(db.getSession("s", "local")).toBeFalsy();
    expect(db.getSession("s", "remote")).toBeTruthy();
    expect(unrelated()).toEqual(original);
    expect(db.getSyncCursor("turns_backfill")).toEqual(lastTurnCursor);
  });

  it("requires each origin cursor independently while an unrelated deletion is pending", () => {
    vi.stubEnv("HUB_URL", "https://hub.example");
    vi.stubEnv("MACHINE_ID", "collector-1");
    seedSession("s", 1);
    seedRecords();
    store.upsertModelCall(call({ call_id: "history", origin: "backfill" }));
    store.upsertToolStep(step({ step_id: "live" }));
    store.upsertTurn(turn({ turn_id: "live" }));
    const streams = ["model_calls", "model_calls_backfill", "tool_steps", "tool_steps_backfill", "turns", "turns_backfill"] as const;
    outbox.commitOutboxPage(outbox.readOutboxPage(10, ["sessions", ...streams]));
    seedTombstone();
    db.setSyncCursor("deletions", { seq: -1, rowid: 0 });
    const pendingDeletion = outbox.readOutboxPage(10, ["deletions"]);
    expect(pendingDeletion.batch.deletions).toHaveLength(1);

    for (const stream of streams) {
      const cursor = db.getSyncCursor(stream);
      db.setSyncCursor(stream, { seq: cursor.seq, rowid: cursor.rowid - 1 });
      const preview = db.previewPurge(2);
      expect(preview).toMatchObject({ sessions: 0, model_calls: 0, tool_steps: 0, turns: 0 });
      expect(db.deleteBefore(2)).toEqual(preview);
      expectRecordOwners(["local", "local"]);
      db.setSyncCursor(stream, cursor);
    }
    const preview = db.previewPurge(2);
    expect(preview).toMatchObject({ sessions: 1, model_calls: 2, tool_steps: 2, turns: 2 });
    expect(db.deleteBefore(2)).toEqual(preview);
    expectRecordOwners([]);
    expect(outbox.readOutboxPage(10, ["deletions"])).toEqual(pendingDeletion);
  });

  it("purges hub session records across machines using the strict cutoff", () => {
    seedSession("s", 999, "remote");
    seedSession("s", 1000);
    seedRecords("remote");
    seedRecords();
    seedTombstone();
    const before = tombstones();
    const preview = db.previewPurge(1000);
    expect(preview).toMatchObject({ sessions: 1, model_calls: 1, tool_steps: 1, turns: 1 });
    expect(db.purgeOlderThan(1000, { vacuum: false }).deleted).toEqual(preview);
    expectRecordOwners(["local"]);
    expectTombstonesPreserved(before);
  });

  it("counts and deletes only rows strictly before the cutoff, keeping the boundary row", () => {
    const cutoff = 1_000_000;
    seedSession("old", cutoff - 1);
    seedAgent("ag-old", "old");
    seedEvent("old", cutoff - 1);
    seedTokenUsage("old"); // old token_usage row → should be deleted
    seedSession("edge", cutoff); // exactly at cutoff → kept
    seedAgent("ag-edge", "edge"); // agent on the boundary session → must be KEPT
    seedEvent("edge", cutoff);
    seedTokenUsage("edge"); // token_usage on the boundary session → must be KEPT
    seedSession("new", cutoff + 1); // newer → kept
    seedEvent("new", cutoff + 1);

    expect(db.previewPurge(cutoff)).toEqual({ sessions: 1, agents: 1, events: 1, token_usage: 1, model_calls: 0, tool_steps: 0, turns: 0 });

    const deleted = db.deleteBefore(cutoff);
    expect(deleted).toEqual({ sessions: 1, agents: 1, events: 1, token_usage: 1, model_calls: 0, tool_steps: 0, turns: 0 });

    // preview is now empty and boundary + newer rows survive
    expect(db.previewPurge(cutoff)).toEqual({ sessions: 0, agents: 0, events: 0, token_usage: 0, model_calls: 0, tool_steps: 0, turns: 0 });
    const d = db.getDb();
    expect((d.prepare("SELECT COUNT(*) n FROM sessions").get() as { n: number }).n).toBe(2);
    expect((d.prepare("SELECT COUNT(*) n FROM agents").get() as { n: number }).n).toBe(1);
    expect((d.prepare("SELECT COUNT(*) n FROM token_usage").get() as { n: number }).n).toBe(1);
  });
});

describe("purgeOlderThan / purgeEverything", () => {
  it("commits each rollup chunk before starting the purge", () => {
    const day = 86400000;
    seedSession("first", 0);
    seedTokenUsage("first", "first-model");
    seedSession("later", 93 * day);
    seedTokenUsage("later", "later-model");
    const d = db.getDb();
    d.exec(`CREATE TEMP TRIGGER fail_later BEFORE INSERT ON daily_usage WHEN NEW.model = 'later-model'
      BEGIN SELECT RAISE(ABORT, 'later chunk failed'); END`);
    try {
      expect(() => db.purgeOlderThan(94 * day)).toThrow("later chunk failed");
      expect(d.prepare("SELECT model FROM daily_usage").pluck().all()).toEqual(["first-model"]);
      expect(d.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(2);
    } finally {
      d.exec("DROP TRIGGER fail_later");
    }
  });

  it("rolls a >92-day-old span into daily_usage before deleting, and keeps the summary", () => {
    const oldDay = new Date("2026-01-01T12:00:00").getTime();
    seedSession("old", oldDay);
    seedTokenUsage("old"); // gives the rollup something to summarize
    const cutoff = new Date("2026-06-01T00:00:00").getTime(); // ~5 months later (> 92d)

    const res = db.purgeOlderThan(cutoff, { vacuum: false });

    expect(res.deleted.sessions).toBe(1);
    expect(res.deleted.token_usage).toBe(1);
    const d = db.getDb();
    expect((d.prepare("SELECT COUNT(*) n FROM daily_usage").get() as { n: number }).n).toBeGreaterThan(0);
    expect((d.prepare("SELECT COUNT(*) n FROM sessions").get() as { n: number }).n).toBe(0);
  });

  it("clears all monitor records locally and reports their counts", () => {
    seedSession("s", 100);
    seedRecords();
    seedTombstone();
    const before = tombstones();
    expect(db.clearAllMonitorData()).toEqual({
      sessions: 1, agents: 0, events: 0, token_usage: 0, model_calls: 1, tool_steps: 1, turns: 1,
    });
    expectRecordOwners([]);
    expectTombstonesPreserved(before);
  });

  it("drops local parked launches in the clear transaction and keeps other machines", () => {
    seedSession("s", 100);
    const d = db.getDb();
    d.exec(`CREATE TABLE IF NOT EXISTS launch_pending (
      machine_id TEXT NOT NULL, session_id TEXT NOT NULL, provider TEXT NOT NULL,
      launches TEXT NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY (machine_id, session_id))`);
    const insert = d.prepare(
      "INSERT INTO launch_pending (machine_id, session_id, provider, launches, received_at) VALUES (?, ?, 'openai', '[]', 1)",
    );
    insert.run("local", "parked-local");
    insert.run("other", "parked-remote");
    const parked = () => d.prepare("SELECT machine_id, session_id FROM launch_pending ORDER BY session_id").all();
    d.exec(`CREATE TEMP TRIGGER fail_clear BEFORE DELETE ON sessions
      BEGIN SELECT RAISE(ABORT, 'clear aborted'); END`);
    try {
      expect(() => db.clearAllMonitorData()).toThrow("clear aborted");
      expect(parked()).toEqual([
        { machine_id: "local", session_id: "parked-local" },
        { machine_id: "other", session_id: "parked-remote" },
      ]);
    } finally {
      d.exec("DROP TRIGGER fail_clear");
    }
    db.clearAllMonitorData();
    expect(parked()).toEqual([{ machine_id: "other", session_id: "parked-remote" }]);
  });

  it("purgeEverything clears raw tables AND daily_usage but keeps app_settings", () => {
    seedSession("s", 100);
    db.getDb().prepare("INSERT INTO daily_usage (date,model,project,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost,session_count,tool_calls,tool_failures) VALUES ('2026-01-01','m','',0,0,0,0,0,0,0,0)").run();
    db.setSetting("retention_enabled", "1");

    seedRecords();
    seedTombstone();
    const before = tombstones();
    const res = db.purgeEverything({ vacuum: false });

    expect(res.deleted.sessions).toBe(1);
    expect(res.deleted).toMatchObject({ model_calls: 1, tool_steps: 1, turns: 1 });
    expectRecordOwners([]);
    expectTombstonesPreserved(before);
    expect(res.daily_usage_cleared).toBeGreaterThan(0);
    const d = db.getDb();
    expect((d.prepare("SELECT COUNT(*) n FROM daily_usage").get() as { n: number }).n).toBe(0);
    expect(db.getSetting("retention_enabled")).toBe("1"); // config survives
  });
});

describe("getStorageInfo", () => {
  it("reports per-table counts and the session time range", () => {
    seedSession("a", 1000);
    seedSession("b", 5000);
    seedEvent("a", 1200);

    const info = db.getStorageInfo();
    expect(info.counts.sessions).toBe(2);
    expect(info.counts.agent_events).toBe(1);
    expect(info.oldest_ms).toBe(1000);
    expect(info.newest_ms).toBe(5000);
    expect(info.db_bytes).toBeGreaterThan(0);
  });
});

describe("runRetentionIfDue", () => {
  it("no-ops when the policy is disabled", () => {
    seedSession("old", 0);
    expect(db.runRetentionIfDue(Date.now())).toBeNull();
  });

  it("purges when enabled and due, then throttles for 24h", () => {
    const now = 100 * 86400000; // arbitrary "day 100"
    seedSession("old", now - 40 * 86400000); // 40 days old
    db.setSetting("retention_enabled", "1");
    db.setSetting("retention_days", "30");

    const first = db.runRetentionIfDue(now);
    expect(first).not.toBeNull();
    expect(first!.deleted.sessions).toBe(1);

    // within 24h → throttled no-op even though new old data exists
    seedSession("old2", now - 40 * 86400000);
    expect(db.runRetentionIfDue(now + 3_600_000)).toBeNull();

    // after 24h → runs again
    const third = db.runRetentionIfDue(now + 25 * 3_600_000);
    expect(third).not.toBeNull();
    expect(third!.deleted.sessions).toBe(1);
  });
});
