import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { CodexIngestRow } from "@/types";

let tmpDir: string;
let db: typeof import("@/lib/db");

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "llm-usage-tracker-schema-"));
  process.env.LLM_DATA_DIR = tmpDir;
  db = await import("@/lib/db");
});

afterAll(() => {
  db.getDb().close();
  rmSync(tmpDir, { recursive: true, force: true });
});

function tableInfo(table: "sessions" | "agent_events" | "token_usage") {
  return db.getDb().prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
    notnull: number;
    dflt_value: string | null;
  }[];
}

describe("schema: provider column, source_id dedup, codex_ingest", () => {
  it("adds a NOT NULL provider column defaulting to 'anthropic' on sessions, agent_events, token_usage", () => {
    for (const table of ["sessions", "agent_events", "token_usage"] as const) {
      const col = tableInfo(table).find((c) => c.name === "provider");
      expect(col, `${table}.provider should exist`).toBeDefined();
      expect(col!.notnull, `${table}.provider should be NOT NULL`).toBe(1);
      expect(col!.dflt_value, `${table}.provider should default to 'anthropic'`).toBe("'anthropic'");
    }
  });

  it("createSession/createEvent/upsertTokenUsage default provider to 'anthropic' for existing callers (no new args passed)", () => {
    const { getDb, createSession, createEvent, upsertTokenUsage } = db;
    const now = Date.now();
    const d = getDb();

    createSession({ id: "sess-legacy", status: "active", project: "p", cwd: "/tmp", entrypoint: "cli", started_at: now, ended_at: null, metadata: null });
    const sessionRow = d.prepare("SELECT provider FROM sessions WHERE id = ?").get("sess-legacy") as { provider: string };
    expect(sessionRow.provider).toBe("anthropic");

    const event = createEvent({ agent_id: "agent-legacy", session_id: "sess-legacy", event_type: "tool_call", tool_name: "Bash", summary: null, content: null, files_affected: null, timestamp: now });
    expect(event.provider).toBe("anthropic");
    expect(event.source_id).toBeNull();
    const eventRow = d.prepare("SELECT provider, source_id FROM agent_events WHERE id = ?").get(event.id) as { provider: string; source_id: string | null };
    expect(eventRow.provider).toBe("anthropic");
    expect(eventRow.source_id).toBeNull();

    upsertTokenUsage({ session_id: "sess-legacy", model: "claude-opus", input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0.01, updated_at: now });
    const tokenRow = d.prepare("SELECT provider FROM token_usage WHERE session_id = ? AND model = ?").get("sess-legacy", "claude-opus") as { provider: string };
    expect(tokenRow.provider).toBe("anthropic");
  });

  it("accepts an explicit 'openai' provider via the new trailing argument", () => {
    const { getDb, createSession, upsertTokenUsage } = db;
    const now = Date.now();
    const d = getDb();

    createSession({ id: "codex:sess-1", status: "active", project: "p", cwd: "/tmp", entrypoint: "codex-cli", started_at: now, ended_at: null, metadata: null }, "openai");
    const sessionRow = d.prepare("SELECT provider FROM sessions WHERE id = ?").get("codex:sess-1") as { provider: string };
    expect(sessionRow.provider).toBe("openai");

    upsertTokenUsage({ session_id: "codex:sess-1", model: "gpt-5-codex", input_tokens: 100, output_tokens: 40, cache_read_tokens: 20, cache_write_tokens: 0, cost: 0, updated_at: now }, "openai");
    const tokenRow = d.prepare("SELECT provider FROM token_usage WHERE session_id = ? AND model = ?").get("codex:sess-1", "gpt-5-codex") as { provider: string };
    expect(tokenRow.provider).toBe("openai");
  });

  it("agent_events.source_id has a partial unique index: rejects a duplicate non-null value, allows repeated NULLs", () => {
    const d = db.getDb();
    const now = Date.now();
    const insertRaw = d.prepare(`
      INSERT INTO agent_events (agent_id, session_id, provider, source_id, event_type, tool_name, summary, content, files_affected, timestamp, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insertRaw.run("agent-raw", "sess-raw", "openai", "raw-dup-1", "tool_call", "exec", null, null, null, now, now);
    expect(() => insertRaw.run("agent-raw", "sess-raw", "openai", "raw-dup-1", "tool_call", "exec", null, null, null, now, now))
      .toThrow(/UNIQUE constraint failed/);

    // Multiple NULL source_id rows (the untouched Claude path) must remain allowed.
    expect(() => {
      insertRaw.run("agent-raw", "sess-raw", "anthropic", null, "tool_call", "Bash", null, null, null, now, now);
      insertRaw.run("agent-raw", "sess-raw", "anthropic", null, "tool_call", "Bash", null, null, null, now, now);
    }).not.toThrow();

    const nullCount = (d.prepare("SELECT COUNT(*) as n FROM agent_events WHERE agent_id = 'agent-raw' AND source_id IS NULL").get() as { n: number }).n;
    expect(nullCount).toBe(2);
  });

  it("createEvent uses INSERT OR IGNORE when sourceId is passed, so re-ingesting the same Codex record never duplicates", () => {
    const { getDb, createSession, createEvent } = db;
    const d = getDb();
    const now = Date.now();
    createSession({ id: "codex:sess-2", status: "active", project: "p", cwd: "/tmp", entrypoint: "codex-cli", started_at: now, ended_at: null, metadata: null }, "openai");

    const first = createEvent(
      { agent_id: "codex:agent-2", session_id: "codex:sess-2", event_type: "tool_call", tool_name: "exec", summary: null, content: null, files_affected: null, timestamp: now },
      "openai",
      "codex-call-1"
    );
    createEvent(
      { agent_id: "codex:agent-2", session_id: "codex:sess-2", event_type: "tool_call", tool_name: "exec", summary: null, content: null, files_affected: null, timestamp: now },
      "openai",
      "codex-call-1"
    );

    const rows = d.prepare("SELECT id, provider FROM agent_events WHERE source_id = ?").all("codex-call-1") as { id: number; provider: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].provider).toBe("openai");
    expect(first.source_id).toBe("codex-call-1");
  });

  it("upsertCodexIngest/getCodexIngest round-trips a per-file tail cursor and upserts in place", () => {
    const { getDb, getCodexIngest, upsertCodexIngest } = db;
    expect(getCodexIngest("/does/not/exist.jsonl")).toBeNull();

    const row: CodexIngestRow = {
      file_path: "/codex/sessions/2026/07/14/rollout-1.jsonl",
      byte_offset: 128,
      thread_id: "thread-abc",
      last_seen_at: Date.now(),
      status: "active",
    };
    upsertCodexIngest(row);
    expect(getCodexIngest(row.file_path)).toEqual(row);

    // Re-upsert with a new offset/status updates the existing row in place.
    const updated: CodexIngestRow = { ...row, byte_offset: 4096, status: "done", last_seen_at: row.last_seen_at + 1000 };
    upsertCodexIngest(updated);
    expect(getCodexIngest(row.file_path)).toEqual(updated);

    const count = (getDb().prepare("SELECT COUNT(*) as n FROM codex_ingest WHERE file_path = ?").get(row.file_path) as { n: number }).n;
    expect(count).toBe(1);
  });

  it("sets performance pragmas", () => {
    const d = db.getDb();
    expect(d.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(d.pragma("synchronous", { simple: true })).toBe(1); // NORMAL
  });

  it("has composite hot-path indexes", () => {
    const d = db.getDb();
    const names = (d.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]).map(r => r.name);
    expect(names).toContain("idx_events_agent_ts");
    expect(names).toContain("idx_events_session_ts");
    expect(names).toContain("idx_agents_parent");
  });

  it("re-running getDb()'s setup against an already-migrated file does not throw (simulates an app restart)", async () => {
    vi.resetModules();
    const fresh = await import("@/lib/db");
    expect(() => fresh.getDb()).not.toThrow();
    fresh.getDb().close();
  });
});

describe("fresh telemetry schema", () => {
  it("adds nullable call details and agent link columns", () => {
    const d = db.getDb();
    const callColumns = d.pragma("table_info(model_calls)") as { name: string }[];
    for (const [name, type] of [
      ["request_count", "INTEGER"], ["model_usage", "TEXT"], ["cache_write_1h_tokens", "INTEGER"],
      ["attribution_plugin", "TEXT"], ["service_tier", "TEXT"], ["speed", "TEXT"],
    ]) {
      expect(callColumns.filter(column => column.name === name)).toEqual([
        expect.objectContaining({ name, type, notnull: 0, dflt_value: null }),
      ]);
    }
    const agentColumns = d.pragma("table_info(agents)");
    for (const name of [
      "launch_method", "link_quality", "link_parent_session_id", "link_parent_agent_id",
      "transcript_agent_id", "herdr_terminal", "model", "kind",
    ]) {
      expect(agentColumns).toContainEqual(expect.objectContaining({ name, type: "TEXT", notnull: 0, dflt_value: null }));
    }
    const foreignKeyColumns = (d.pragma("foreign_key_list(agents)") as { from: string }[]).map(key => key.from);
    expect(foreignKeyColumns).toEqual(["machine_id", "parent_agent_id"]);
  });

  it("indexes synced tables and telemetry lookups in the contract's column order", () => {
    const d = db.getDb();
    const listIndexes = d.prepare("SELECT name FROM pragma_index_list(?) WHERE origin = 'c'").pluck();
    const indexColumns = d.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").pluck();
    for (const [table, ...lookupIndexes] of [
      ["sessions"],
      ["agents"],
      ["token_usage"],
      ["daily_usage"],
      ["model_calls", ["machine_id", "session_id"], ["ended_at"], ["agent_id"]],
      ["tool_steps", ["machine_id", "session_id"], ["call_id"]],
      ["turns", ["machine_id", "session_id"]],
      ["quota_samples", ["provider", "account_key", "window_key", "observed_at"]],
      ["sync_deletions"],
    ] as const) {
      const indexes = (listIndexes.all(table) as string[]).map(name => indexColumns.all(name));
      expect(indexes, table).toEqual(expect.arrayContaining([["machine_id", "sync_seq"], ...lookupIndexes]));
    }
  });

  it.each([
    {
      table: "model_calls",
      insert: `INSERT INTO model_calls (provider, call_id, session_id, agent_id, model, ended_at, preview, row_hash, updated_at)
        VALUES ('anthropic', 'seq-call', 'seq-session', 'seq-agent', 'claude-opus', 100, 'reply', 'call-hash', 100)`,
      content: "input_tokens = 10",
      clear: "preview = NULL, previews_cleared_at = 300",
    },
    {
      table: "tool_steps",
      insert: `INSERT INTO tool_steps (provider, step_id, session_id, agent_id, tool_name, input_preview, result_preview, row_hash, updated_at)
        VALUES ('anthropic', 'seq-step', 'seq-session', 'seq-agent', 'Read', 'input', 'result', 'step-hash', 100)`,
      content: "outcome = 'ok'",
      clear: "input_preview = NULL, result_preview = NULL, previews_cleared_at = 300",
    },
    {
      table: "turns",
      insert: `INSERT INTO turns (provider, turn_id, session_id, agent_id, started_at, row_hash, updated_at)
        VALUES ('anthropic', 'seq-turn', 'seq-session', 'seq-agent', 100, 'turn-hash', 100)`,
      content: "outcome = 'completed'",
    },
    {
      table: "quota_samples",
      insert: `INSERT INTO quota_samples (provider, window_key, used_percent, observed_at, source)
        VALUES ('anthropic', 'claude:5h', 10, 100, 'poll')`,
      content: "used_percent = 20",
    },
    {
      table: "sync_deletions",
      insert: `INSERT INTO sync_deletions (table_name, row_key, deleted_at)
        VALUES ('model_calls', '["anthropic","deleted-call"]', 100)`,
      content: "deleted_at = 200",
    },
    {
      table: "token_usage",
      insert: "INSERT INTO token_usage (session_id, model, updated_at) VALUES ('seq-session', 'claude-opus', 100)",
      content: "output_tokens = 12",
    },
    {
      table: "sessions",
      insert: "INSERT INTO sessions (id, started_at, updated_at) VALUES ('seq-session', 100, 100)",
      content: "project = 'project'",
    },
    {
      table: "agents",
      insert: "INSERT INTO agents (id, session_id, started_at, created_at) VALUES ('seq-agent', 'seq-session', 100, 100)",
      content: "kind = 'work'",
    },
    {
      table: "daily_usage",
      insert: "INSERT INTO daily_usage (date, model) VALUES ('2026-01-01', 'claude-opus')",
      content: "session_count = 1",
    },
  ])("sequences $table inserts and content edits without resending cleared previews", ({ table, insert, content, clear }) => {
    const d = db.getDb();
    const counter = d.prepare("SELECT seq FROM sync_counter WHERE id = 1").pluck();
    const rowSeq = d.prepare(`SELECT sync_seq FROM ${table} WHERE rowid = ?`).pluck();
    const startingSeq = counter.get() as number;
    const { lastInsertRowid } = d.prepare(insert).run();
    expect([rowSeq.get(lastInsertRowid), counter.get()]).toEqual([startingSeq + 1, startingSeq + 1]);

    d.prepare(`UPDATE ${table} SET ${content} WHERE rowid = ?`).run(lastInsertRowid);
    expect([rowSeq.get(lastInsertRowid), counter.get()]).toEqual([startingSeq + 2, startingSeq + 2]);

    if (clear) {
      d.prepare(`UPDATE ${table} SET ${clear} WHERE rowid = ?`).run(lastInsertRowid);
      expect([rowSeq.get(lastInsertRowid), counter.get()]).toEqual([startingSeq + 2, startingSeq + 2]);
      const previews = table === "model_calls" ? "preview" : "input_preview, result_preview";
      expect(d.prepare(`SELECT ${previews}, previews_cleared_at FROM ${table} WHERE rowid = ?`).raw().get(lastInsertRowid))
        .toEqual(table === "model_calls" ? [null, 300] : [null, null, 300]);
    }
  });

  it("leaves model_prices and file_ingest local-only", () => {
    const d = db.getDb();
    const triggers = d.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN ('model_prices', 'file_ingest')");
    expect(triggers.all()).toEqual([]);
  });
});
