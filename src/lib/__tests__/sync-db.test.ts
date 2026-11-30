import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import Database from "better-sqlite3";

let dataDir: string;
let db: typeof import("@/lib/db");

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "sync-db-test-"));
  process.env.LLM_DATA_DIR = dataDir;
  vi.resetModules();
  db = await import("@/lib/db");
});

afterEach(() => {
  db.getDb().close();
  delete process.env.LLM_DATA_DIR;
  delete process.env.LOCAL_MACHINE_LABEL;
  rmSync(dataDir, { recursive: true, force: true });
});

function seq(table: string, key: string): number {
  return (db.getDb().prepare(`SELECT sync_seq FROM ${table} WHERE ${key}`).get() as { sync_seq: number }).sync_seq;
}

function session(id = "session-1") {
  return {
    id, status: "active" as const, project: "test", cwd: "/tmp", entrypoint: "cli",
    started_at: Date.now(), ended_at: null, metadata: null,
  };
}

function agent(id = "agent-1") {
  return {
    id, session_id: "session-1", parent_agent_id: null, type: "main", subagent_type: null,
    description: "test", status: "idle" as const, current_tool: null,
    started_at: Date.now(), ended_at: null, metadata: null,
  };
}

describe("sync database foundation", () => {
  it("stamps a new sync_seq on insert and on every update path", () => {
    const seen: number[] = [];
    const record = (table: string, key: string) => {
      const value = seq(table, key);
      expect(value).toBeGreaterThan(seen.at(-1) ?? 0);
      seen.push(value);
    };

    db.createSession(session());
    record("sessions", "id = 'session-1'");
    db.updateSession("session-1", { status: "completed" });
    record("sessions", "id = 'session-1'");

    db.createAgent(agent());
    record("agents", "id = 'agent-1'");
    db.updateAgent("agent-1", { status: "working" });
    record("agents", "id = 'agent-1'");
    db.completeSessionAgents("session-1");
    record("agents", "id = 'agent-1'");
    db.updateAgent("agent-1", { ended_at: Date.now() - 31 * 60_000 });
    record("agents", "id = 'agent-1'");
    expect(db.archiveStaleAgents()).toBe(1);
    record("agents", "id = 'agent-1'");

    const usage = {
      session_id: "session-1", model: "test-model", input_tokens: 1,
      output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0,
      cost: 0, updated_at: Date.now(),
    };
    db.upsertTokenUsage(usage);
    record("token_usage", "model = 'test-model'");
    db.upsertTokenUsage({ ...usage, input_tokens: 3 });
    record("token_usage", "model = 'test-model'");

    db.getDb().prepare("INSERT INTO daily_usage (date, model) VALUES (?, ?)").run("2026-11-30", "test-model");
    record("daily_usage", "model = 'test-model'");
    db.getDb().prepare("UPDATE daily_usage SET input_tokens = 5 WHERE model = ?").run("test-model");
    record("daily_usage", "model = 'test-model'");
    expect(new Set(seen).size).toBe(seen.length);
    expect((db.getDb().prepare("SELECT seq FROM sync_counter WHERE id = 1").get() as { seq: number }).seq).toBe(seen.at(-1));
  });

  it("migrates an existing database", () => {
    const legacy = new Database(join(dataDir, "agent-monitor.db"));
    legacy.exec(`
      CREATE TABLE sessions (id TEXT NOT NULL, machine_id TEXT NOT NULL DEFAULT 'local', machine_label TEXT,
        status TEXT NOT NULL DEFAULT 'active', project TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '',
        entrypoint TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT 'anthropic', started_at INTEGER NOT NULL,
        ended_at INTEGER, updated_at INTEGER NOT NULL, metadata TEXT, PRIMARY KEY (machine_id, id));
      CREATE TABLE agents (id TEXT NOT NULL, machine_id TEXT NOT NULL DEFAULT 'local', session_id TEXT NOT NULL,
        parent_agent_id TEXT, type TEXT NOT NULL DEFAULT 'main', subagent_type TEXT, description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'idle', current_tool TEXT, started_at INTEGER NOT NULL, ended_at INTEGER,
        metadata TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (machine_id, id),
        FOREIGN KEY (machine_id, parent_agent_id) REFERENCES agents(machine_id, id) ON DELETE CASCADE);
      CREATE TABLE token_usage (machine_id TEXT NOT NULL DEFAULT 'local', session_id TEXT NOT NULL,
        model TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'anthropic', input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
        PRIMARY KEY (machine_id, session_id, model));
      CREATE TABLE daily_usage (machine_id TEXT NOT NULL DEFAULT 'local', date TEXT NOT NULL, model TEXT NOT NULL,
        project TEXT NOT NULL DEFAULT '', input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0, session_count INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0,
        tool_failures INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (machine_id, date, model, project));
      INSERT INTO sessions (id, started_at, updated_at) VALUES ('old', 1, 1);
      INSERT INTO agents (id, session_id, started_at, created_at) VALUES ('old-agent', 'old', 1, 1);
      INSERT INTO token_usage (session_id, model, updated_at) VALUES ('old', 'model', 1);
      INSERT INTO daily_usage (date, model) VALUES ('2026-11-29', 'model');
    `);
    legacy.close();

    expect(db.getDb().pragma("foreign_keys", { simple: true })).toBe(1);
    for (const [table, key] of [
      ["sessions", "id = 'old'"], ["agents", "id = 'old-agent'"],
      ["token_usage", "model = 'model'"], ["daily_usage", "model = 'model'"],
    ]) {
      expect(seq(table, key)).toBe(0);
    }
    db.updateSession("old", { status: "completed" });
    expect(seq("sessions", "id = 'old'")).toBeGreaterThan(0);
  });

  it("stores the latest snapshot per machine and kind", () => {
    const machine = { id: "auriga-macmini", label: "Auriga" };
    db.upsertMachineSnapshot(machine, "grok_sessions", 10, JSON.stringify({ count: 1 }));
    db.upsertMachineSnapshot(machine, "grok_sessions", 20, JSON.stringify({ count: 2 }));
    expect(db.listMachineSnapshots("grok_sessions", machine.id)).toMatchObject([
      { machine_id: machine.id, label: "Auriga", generated_at: 20, payload: { count: 2 } },
    ]);
  });

  it("round-trips cursors with defaults", () => {
    expect(db.getSyncCursor("agents")).toEqual({ seq: -1, rowid: 0 });
    db.setSyncCursor("agents", { seq: 7, rowid: 3 });
    expect(db.getSyncCursor("agents")).toEqual({ seq: 7, rowid: 3 });
    expect(db.getSyncCursor("events")).toEqual({ seq: -1, rowid: 0 });
  });

  it("labels local and lists snapshot-only and sync-only machines", () => {
    process.env.LOCAL_MACHINE_LABEL = " Henry's Mac mini ";
    db.createSession(session());
    db.upsertMachineSnapshot({ id: "snapshot-only" }, "antigravity", 1, "{}");
    db.touchMachineSync({ id: "sync-only", label: "Sync host" }, 100);
    db.upsertMachineSnapshot({ id: "both", label: "Snapshot label" }, "antigravity", 1, "{}");
    db.touchMachineSync({ id: "both", label: "Sync label" }, 200);
    const machines = db.listMachines();
    expect(machines).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "local", label: "Henry's Mac mini", last_sync_at: null }),
      expect.objectContaining({ id: "snapshot-only", last_sync_at: null }),
      expect.objectContaining({ id: "sync-only", label: "Sync host", last_sync_at: 100 }),
      expect.objectContaining({ id: "both", label: "Sync label", last_sync_at: 200 }),
    ]));
  });

  it("sync interval defaults to 10 and accepts only presets", () => {
    expect(db.getSyncIntervalMinutes("sync_interval_minutes")).toBe(10);
    db.setSyncIntervalMinutes("sync_interval_minutes", 30);
    expect(db.getSyncIntervalMinutes("sync_interval_minutes")).toBe(30);
    expect(() => db.setSyncIntervalMinutes("sync_interval_minutes", 7)).toThrow(RangeError);
    db.setSetting("sync_interval_minutes", "7");
    expect(db.getSyncIntervalMinutes("sync_interval_minutes")).toBe(10);
    expect(db.getSyncIntervalMinutes("collector_interval_minutes")).toBe(10);
  });
});
