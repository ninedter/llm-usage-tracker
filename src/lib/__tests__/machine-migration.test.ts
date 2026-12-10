import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Builds a database in the pre-multi-machine shape (single-column session PK,
// global unique index on source_id, no machine_id anywhere), then lets getDb()
// migrate it — the upgrade path every existing install will take.
let tmpDir: string;
let db: typeof import("@/lib/db");

function seedLegacyDb(path: string) {
  const d = new Database(path);
  d.pragma("journal_mode = WAL");
  d.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', project TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '', entrypoint TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT 'anthropic', started_at INTEGER NOT NULL, ended_at INTEGER,
      updated_at INTEGER NOT NULL, metadata TEXT
    );
    CREATE TABLE agents (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_agent_id TEXT, type TEXT NOT NULL DEFAULT 'main',
      subagent_type TEXT, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'idle',
      current_tool TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, metadata TEXT, created_at INTEGER NOT NULL,
      FOREIGN KEY (parent_agent_id) REFERENCES agents(id) ON DELETE SET NULL
    );
    CREATE TABLE agent_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT 'anthropic', source_id TEXT, event_type TEXT NOT NULL, tool_name TEXT,
      summary TEXT, content TEXT, files_affected TEXT, timestamp INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX idx_events_source_id ON agent_events(source_id) WHERE source_id IS NOT NULL;
    CREATE TABLE token_usage (
      session_id TEXT NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'anthropic',
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (session_id, model)
    );
    CREATE TABLE daily_usage (
      date TEXT NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0, session_count INTEGER NOT NULL DEFAULT 0,
      tool_calls INTEGER NOT NULL DEFAULT 0, tool_failures INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, model, project)
    );
  `);

  d.prepare("INSERT INTO sessions (id,status,project,cwd,entrypoint,provider,started_at,ended_at,updated_at,metadata) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run("legacy-session", "completed", "proj", "/tmp", "cli", "anthropic", 1000, 2000, 2000, null);
  d.prepare("INSERT INTO agents (id,session_id,parent_agent_id,type,subagent_type,description,status,current_tool,started_at,ended_at,metadata,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("legacy-main", "legacy-session", null, "main", null, "d", "completed", null, 1000, 2000, null, 1000);
  d.prepare("INSERT INTO agents (id,session_id,parent_agent_id,type,subagent_type,description,status,current_tool,started_at,ended_at,metadata,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("legacy-sub", "legacy-session", "legacy-main", "subagent", "Explore", "d", "completed", null, 1100, 1900, null, 1100);
  d.prepare("INSERT INTO agent_events (agent_id,session_id,provider,source_id,event_type,tool_name,summary,content,files_affected,timestamp,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run("legacy-main", "legacy-session", "anthropic", "codex:1", "tool_call", "Read", null, null, null, 1500, 1500);
  d.prepare("INSERT INTO token_usage (session_id,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("legacy-session", "claude-opus", "anthropic", 10, 5, 0, 0, 0.25, 2000);
  d.prepare("INSERT INTO daily_usage (date,model,project,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost,session_count,tool_calls,tool_failures) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run("2026-01-01", "claude-opus", "proj", 10, 5, 0, 0, 0.25, 1, 1, 0);
  d.close();
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "machine-migration-"));
  seedLegacyDb(join(tmpDir, "agent-monitor.db"));
  process.env.LLM_DATA_DIR = tmpDir;
  db = await import("@/lib/db");
});

afterAll(() => {
  db.getDb().close();
  rmSync(tmpDir, { recursive: true, force: true });
});

function pk(table: string, d = db.getDb()): string[] {
  return d.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").pluck().all(table) as string[];
}

describe("machine_id migration of a pre-hub database", () => {
  it("widens the primary keys to include machine_id", () => {
    expect(pk("sessions")).toEqual(["machine_id", "id"]);
    expect(pk("agents")).toEqual(["machine_id", "id"]);
    expect(pk("token_usage")).toEqual(["machine_id", "session_id", "model"]);
    expect(pk("daily_usage")).toEqual(["machine_id", "date", "model", "project"]);
  });

  it("adds a NOT NULL machine_id defaulting to 'local' on every usage table", () => {
    for (const table of ["sessions", "agents", "agent_events", "token_usage", "daily_usage"]) {
      const col = (db.getDb().prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number; dflt_value: string | null }[])
        .find(c => c.name === "machine_id");
      expect(col, `${table}.machine_id should exist`).toBeDefined();
      expect(col!.notnull, `${table}.machine_id should be NOT NULL`).toBe(1);
      expect(col!.dflt_value).toBe("'local'");
    }
  });

  it("backfills every existing row to machine 'local' without losing data", () => {
    const d = db.getDb();
    const counts = (sql: string) => (d.prepare(sql).get() as { n: number }).n;
    expect(counts("SELECT COUNT(*) n FROM sessions WHERE machine_id = 'local'")).toBe(1);
    expect(counts("SELECT COUNT(*) n FROM agents WHERE machine_id = 'local'")).toBe(2);
    expect(counts("SELECT COUNT(*) n FROM agent_events WHERE machine_id = 'local'")).toBe(1);
    expect(counts("SELECT COUNT(*) n FROM token_usage WHERE machine_id = 'local'")).toBe(1);
    expect(counts("SELECT COUNT(*) n FROM daily_usage WHERE machine_id = 'local'")).toBe(1);

    const session = d.prepare("SELECT * FROM sessions WHERE id = 'legacy-session'").get() as Record<string, unknown>;
    expect(session).toMatchObject({ status: "completed", project: "proj", provider: "anthropic", started_at: 1000, ended_at: 2000 });
    expect(session.machine_label).toBeNull();

    // The parent/child link survives the rebuild
    const sub = d.prepare("SELECT parent_agent_id, machine_id FROM agents WHERE id = 'legacy-sub'").get() as Record<string, unknown>;
    expect(sub).toEqual({ parent_agent_id: "legacy-main", machine_id: "local" });
  });

  it("replaces the global unique index on source_id with a machine-scoped one", () => {
    const d = db.getDb();
    const indexes = (d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_events'").all() as { name: string }[])
      .map(i => i.name);
    expect(indexes).toContain("idx_events_machine_source_id");
    expect(indexes).not.toContain("idx_events_source_id");

    // The same key from another machine is now a distinct event...
    d.prepare("INSERT INTO agent_events (agent_id,session_id,machine_id,provider,source_id,event_type,tool_name,summary,content,files_affected,timestamp,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .run("remote-main", "legacy-session", "laptop", "anthropic", "codex:1", "tool_call", "Read", null, null, null, 1500, 1500);
    expect((d.prepare("SELECT COUNT(*) n FROM agent_events WHERE source_id = 'codex:1'").get() as { n: number }).n).toBe(2);

    // ...while a replay within one machine is still rejected
    expect(() =>
      d.prepare("INSERT INTO agent_events (agent_id,session_id,machine_id,provider,source_id,event_type,tool_name,summary,content,files_affected,timestamp,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
        .run("legacy-main", "legacy-session", "local", "anthropic", "codex:1", "tool_call", "Read", null, null, null, 1500, 1500)
    ).toThrow(/UNIQUE/);
  });

  it("is idempotent — a second open of an already-migrated DB changes nothing", () => {
    const before = db.getDb().prepare("SELECT COUNT(*) n FROM sessions").get() as { n: number };
    const reopened = new Database(join(tmpDir, "agent-monitor.db"));
    const after = reopened.prepare("SELECT COUNT(*) n FROM sessions").get() as { n: number };
    reopened.close();
    expect(after.n).toBe(before.n);
    expect(pk("sessions")).toEqual(["machine_id", "id"]);
  });
});

const modelCallColumns = [
  ["request_count", "INTEGER"],
  ["model_usage", "TEXT"],
  ["cache_write_1h_tokens", "INTEGER"],
  ["attribution_plugin", "TEXT"],
  ["service_tier", "TEXT"],
  ["speed", "TEXT"],
] as const;

async function withDatabaseFixture(
  seed: (path: string) => void,
  verify: (databasePath: string) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), "telemetry-migration-"));
  const path = join(directory, "agent-monitor.db");
  const previousDataDir = process.env.LLM_DATA_DIR;
  try {
    seed(path);
    process.env.LLM_DATA_DIR = directory;
    vi.resetModules();
    await verify(path);
  } finally {
    if (previousDataDir === undefined) delete process.env.LLM_DATA_DIR;
    else process.env.LLM_DATA_DIR = previousDataDir;
    vi.resetModules();
    rmSync(directory, { recursive: true, force: true });
  }
}

function seedModelCalls(path: string, hasServiceTier: boolean) {
  const d = new Database(path);
  try {
    d.exec(`
      CREATE TABLE model_calls (
        machine_id TEXT NOT NULL DEFAULT 'local', provider TEXT NOT NULL,
        call_id TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL, turn_id TEXT,
        granularity TEXT NOT NULL DEFAULT 'call', model TEXT NOT NULL, started_at INTEGER,
        ended_at INTEGER NOT NULL, latency_ms INTEGER, latency_source TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0, usage_quality TEXT NOT NULL DEFAULT 'exact',
        stop_reason TEXT, skill TEXT, ${hasServiceTier ? "service_tier TEXT," : ""}
        context_tokens INTEGER, context_window INTEGER, preview TEXT, source_ref TEXT,
        origin TEXT NOT NULL DEFAULT 'live', previews_cleared_at INTEGER,
        row_hash TEXT NOT NULL, updated_at INTEGER NOT NULL, sync_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (machine_id, provider, call_id)
      );
    `);
    d.prepare(`
      INSERT INTO model_calls (provider, call_id, session_id, agent_id, model, ended_at, row_hash, updated_at, sync_seq)
      VALUES ('anthropic', 'legacy-call', 'legacy-session', 'legacy-main', 'claude-opus', 2000, 'synthetic-hash', 2001, 11)
    `).run();
    if (hasServiceTier) {
      d.prepare("UPDATE model_calls SET service_tier = 'standard' WHERE call_id = 'legacy-call'").run();
    }
  } finally {
    d.close();
  }
}

function seedMachineAwareDb(path: string) {
  const d = new Database(path);
  try {
    d.exec(`
      CREATE TABLE agents (
        id TEXT NOT NULL, machine_id TEXT NOT NULL DEFAULT 'local', session_id TEXT NOT NULL,
        parent_agent_id TEXT, type TEXT NOT NULL DEFAULT 'main', subagent_type TEXT,
        description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'idle', current_tool TEXT,
        started_at INTEGER NOT NULL, ended_at INTEGER, metadata TEXT, created_at INTEGER NOT NULL,
        sync_seq INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (machine_id, id),
        FOREIGN KEY (machine_id, parent_agent_id) REFERENCES agents(machine_id, id) ON DELETE CASCADE
      );
      CREATE TABLE sync_counter (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL);
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO sync_counter VALUES (1, 30);
      INSERT INTO app_settings VALUES ('sync_cursor:agents', '{"seq":17,"rowid":4}', 100);
      INSERT INTO agents (id, machine_id, session_id, started_at, created_at, sync_seq)
      VALUES ('existing-agent', 'laptop', 'existing-session', 100, 100, 26);
    `);
  } finally {
    d.close();
  }
}

describe("telemetry storage migration", () => {
  it("upgrades a populated database twice", async () => {
    await withDatabaseFixture(seedLegacyDb, async () => {
      const first = await import("@/lib/db");
      const initial = first.getDb();
      try {
        first.setSyncCursor("agents", { seq: 17, rowid: 4 });
      } finally {
        initial.close();
      }

      vi.resetModules();
      const reopened = await import("@/lib/db");
      const d = reopened.getDb();
      try {
        expect(pk("model_calls", d)).toEqual(["machine_id", "provider", "call_id"]);
        expect(pk("tool_steps", d)).toEqual(["machine_id", "provider", "step_id"]);
        expect(pk("turns", d)).toEqual(["machine_id", "provider", "turn_id"]);
        expect(pk("quota_samples", d)).toEqual(["machine_id", "provider", "account_key", "window_key", "observed_at"]);
        expect(pk("sync_deletions", d)).toEqual(["machine_id", "table_name", "row_key"]);
        const columns = d.pragma("table_info(model_calls)") as { name: string }[];
        for (const [name, type] of modelCallColumns) {
          expect(columns.filter(column => column.name === name)).toEqual([
            expect.objectContaining({ name, type, notnull: 0, dflt_value: null }),
          ]);
        }
        expect(pk("model_prices", d)).toEqual(["model_pattern"]);
        expect(pk("file_ingest", d)).toEqual(["provider", "file_path"]);
        expect(d.prepare("SELECT parent_agent_id, kind FROM agents WHERE id='legacy-sub'").get())
          .toEqual({ parent_agent_id: "legacy-main", kind: null });
        expect(d.prepare("SELECT input_tokens, cost FROM token_usage WHERE session_id='legacy-session'").get())
          .toEqual({ input_tokens: 10, cost: 0.25 });
        expect(reopened.getSyncCursor("agents")).toEqual({ seq: 17, rowid: 4 });
        expect(d.pragma("foreign_key_check")).toEqual([]);
      } finally {
        d.close();
      }
    });
  });

  it.each([false, true])("preserves populated model_calls with existing service_tier = %s", async (hasServiceTier) => {
    await withDatabaseFixture(path => seedModelCalls(path, hasServiceTier), async () => {
      const { getDb } = await import("@/lib/db");
      const d = getDb();
      try {
        const columns = d.pragma("table_info(model_calls)") as { name: string }[];
        expect(columns.filter(column => column.name === "service_tier")).toHaveLength(1);
        expect(d.prepare("SELECT * FROM model_calls WHERE call_id = 'legacy-call'").get()).toMatchObject({
          machine_id: "local", provider: "anthropic", model: "claude-opus", row_hash: "synthetic-hash",
          updated_at: 2001, sync_seq: 11, request_count: null, model_usage: null,
          cache_write_1h_tokens: null, attribution_plugin: null,
          service_tier: hasServiceTier ? "standard" : null, speed: null,
        });
      } finally {
        d.close();
      }
    });
  });

  it("preserves existing sync state on the first telemetry migration of a machine-aware database", async () => {
    await withDatabaseFixture(seedMachineAwareDb, async () => {
      const current = await import("@/lib/db");
      const d = current.getDb();
      try {
        expect(pk("model_calls", d)).toEqual(["machine_id", "provider", "call_id"]);
        expect(d.prepare("SELECT seq FROM sync_counter WHERE id = 1").pluck().get()).toBe(30);
        expect(current.getSyncCursor("agents")).toEqual({ seq: 17, rowid: 4 });
        expect(d.prepare("SELECT machine_id, session_id, sync_seq FROM agents WHERE id = 'existing-agent'").get())
          .toEqual({ machine_id: "laptop", session_id: "existing-session", sync_seq: 26 });
      } finally {
        d.close();
      }
    });
  });

  it.each([
    { label: "fresh", seed: () => {} },
    { label: "upgraded", seed: seedLegacyDb },
  ])("keeps version-only updates off the sync sequence on $label databases", async ({ seed }) => {
    await withDatabaseFixture(seed, async () => {
      const { getDb } = await import("@/lib/db");
      const d = getDb();
      try {
        const counter = d.prepare("SELECT seq FROM sync_counter WHERE id = 1").pluck();
        for (const { table, columns, values, content } of [
          { table: "model_calls", columns: "provider, call_id, session_id, agent_id, model, ended_at, row_hash",
            values: "'anthropic', 'version-call', 'version-session', 'agent', 'claude-opus', 100, 'hash'", content: "input_tokens = 1" },
          { table: "tool_steps", columns: "provider, step_id, session_id, agent_id, tool_name, row_hash",
            values: "'anthropic', 'version-step', 'version-session', 'agent', 'Read', 'hash'", content: "outcome = 'ok'" },
          { table: "turns", columns: "provider, turn_id, session_id, agent_id, started_at, row_hash",
            values: "'anthropic', 'version-turn', 'version-session', 'agent', 100, 'hash'", content: "outcome = 'completed'" },
          { table: "token_usage", columns: "session_id, model",
            values: "'version-session', 'claude-opus'", content: "cost = 0.25" },
        ]) {
          const insert = d.prepare(`INSERT INTO ${table} (machine_id, updated_at, ${columns}) VALUES (?, 100, ${values})`);
          const row = d.prepare(`SELECT updated_at, sync_seq FROM ${table} WHERE rowid = ?`).raw();
          const versionOnly = d.prepare(`UPDATE ${table} SET updated_at = 201 WHERE rowid = ?`);
          const editContent = d.prepare(`UPDATE ${table} SET updated_at = 202, ${content} WHERE rowid = ?`);
          for (const machineId of ["laptop", "local"]) {
            const { lastInsertRowid } = insert.run(machineId);
            const [, originalSeq] = row.get(lastInsertRowid) as [number, number];
            const originalCounter = counter.get() as number;
            versionOnly.run(lastInsertRowid);
            expect([...(row.get(lastInsertRowid) as number[]), counter.get()], `${table} on ${machineId}`)
              .toEqual([201, originalSeq, originalCounter]);
            editContent.run(lastInsertRowid);
            expect([...(row.get(lastInsertRowid) as number[]), counter.get()], `${table} on ${machineId}`)
              .toEqual([202, originalCounter + 1, originalCounter + 1]);
          }
        }
      } finally {
        d.close();
      }
    });
  });
});
