import { grokHookSessionIds } from "@/lib/monitor/grok-live";
import { grokHookScope } from "@/lib/monitor/grok-hook-scope";
import Database from "better-sqlite3";
import { join } from "path";
import { existsSync, mkdirSync, statSync } from "fs";
import type { AgentRecord, AgentEvent, AgentSession, SessionRecord, TokenUsage, MonitorStats, DbProvider, CodexIngestRow, SyncStream, SyncCursor, SnapshotKind, StoredSnapshot } from "@/types";
import { extractExecCommand, classifyCommand } from "@/lib/exec-classify";
import { LOCAL_MACHINE_ID, LOCAL_MACHINE, type MachineCtx } from "@/lib/machine";
import { splitCumulativeSnapshots } from "@/lib/providers/codex-tokens";

let db: Database.Database | null = null;

// Compiled-statement cache. better-sqlite3 re-parses SQL on every .prepare(),
// which the event-ingest hot path hits ~8× per hook event. Keyed per open DB:
// getDb() re-creates the Map when it (re)opens, and vi.resetModules() in tests
// resets both together.
let stmtCache = new Map<string, Database.Statement>();

function prep(sql: string): Database.Statement {
  const d = getDb();
  let s = stmtCache.get(sql);
  if (!s) {
    s = d.prepare(sql);
    stmtCache.set(sql, s);
  }
  return s;
}

function getDbPath(): string {
  const dataDir = process.env.LLM_DATA_DIR || join(process.cwd(), ".data");
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  return join(dataDir, "agent-monitor.db");
}

// --- Canonical table DDL ---
//
// Shared by the fresh-install path and by migrateMachineColumns(): SQLite can't
// widen a PRIMARY KEY with ALTER TABLE, so the machine_id migration rebuilds
// these tables from the exact same text a new install gets. Keeping one copy is
// what stops migrated and fresh DBs from drifting apart.

const CREATE_SESSIONS = `
  CREATE TABLE IF NOT EXISTS sessions (
    id              TEXT NOT NULL,
    machine_id      TEXT NOT NULL DEFAULT 'local',
    machine_label   TEXT,
    status          TEXT NOT NULL DEFAULT 'active',
    project         TEXT NOT NULL DEFAULT '',
    cwd             TEXT NOT NULL DEFAULT '',
    entrypoint      TEXT NOT NULL DEFAULT '',
    provider        TEXT NOT NULL DEFAULT 'anthropic',
    started_at      INTEGER NOT NULL,
    ended_at        INTEGER,
    updated_at      INTEGER NOT NULL,
    metadata        TEXT,
    -- Session ids come from the provider and are only unique per machine:
    -- two edges can legitimately report the same session id string.
    PRIMARY KEY (machine_id, id)
  );
`;

const CREATE_AGENTS = `
  CREATE TABLE IF NOT EXISTS agents (
    id              TEXT NOT NULL,
    machine_id      TEXT NOT NULL DEFAULT 'local',
    session_id      TEXT NOT NULL,
    parent_agent_id TEXT,
    type            TEXT NOT NULL DEFAULT 'main',
    subagent_type   TEXT,
    description     TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'idle',
    current_tool    TEXT,
    started_at      INTEGER NOT NULL,
    ended_at        INTEGER,
    metadata        TEXT,
    created_at      INTEGER NOT NULL,
    PRIMARY KEY (machine_id, id),
    -- Parent lookups are machine-scoped for the same reason. CASCADE rather
    -- than the old SET NULL: the child key now includes machine_id, which is
    -- NOT NULL and so can't be nulled out. Every caller deletes a session's
    -- agents together anyway, so no row outlives its parent today.
    FOREIGN KEY (machine_id, parent_agent_id) REFERENCES agents(machine_id, id) ON DELETE CASCADE
  );
`;

const CREATE_TOKEN_USAGE = `
  CREATE TABLE IF NOT EXISTS token_usage (
    machine_id      TEXT NOT NULL DEFAULT 'local',
    session_id      TEXT NOT NULL,
    model           TEXT NOT NULL,
    provider        TEXT NOT NULL DEFAULT 'anthropic',
    input_tokens    INTEGER NOT NULL DEFAULT 0,
    output_tokens   INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost            REAL NOT NULL DEFAULT 0,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (machine_id, session_id, model)
  );
`;

const CREATE_DAILY_USAGE = `
  CREATE TABLE IF NOT EXISTS daily_usage (
    machine_id        TEXT NOT NULL DEFAULT 'local',
    date              TEXT NOT NULL,
    model             TEXT NOT NULL,
    project           TEXT NOT NULL DEFAULT '',
    input_tokens      INTEGER NOT NULL DEFAULT 0,
    output_tokens     INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost              REAL NOT NULL DEFAULT 0,
    session_count     INTEGER NOT NULL DEFAULT 0,
    tool_calls        INTEGER NOT NULL DEFAULT 0,
    tool_failures     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (machine_id, date, model, project)
  );
`;

// Columns carried over verbatim by the machine_id rebuild, in insert order.
// agent_events is absent on purpose: its PK is an AUTOINCREMENT rowid, so it
// only needs ALTER TABLE ADD COLUMN.
const REBUILD_COLUMNS: Record<string, string> = {
  sessions: "id, status, project, cwd, entrypoint, provider, started_at, ended_at, updated_at, metadata",
  agents: "id, session_id, parent_agent_id, type, subagent_type, description, status, current_tool, started_at, ended_at, metadata, created_at",
  token_usage: "session_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, updated_at",
  daily_usage: "date, model, project, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, session_count, tool_calls, tool_failures",
};

function hasColumn(d: Database.Database, table: string, column: string): boolean {
  const cols = d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some(c => c.name === column);
}

/**
 * Backfill `machine_id` onto every usage table of a pre-hub database.
 *
 * Existing rows become machine `'local'` — the same id the in-process watchers
 * and `POST /api/monitor/events` still write, so a single-machine install sees
 * no behaviour change. Tables whose PRIMARY KEY has to widen are rebuilt (old
 * table renamed aside, canonical DDL re-run, rows copied, old table dropped);
 * agent_events only swaps its global unique index on source_id for a
 * machine-scoped one.
 */
function migrateMachineColumns(d: Database.Database): void {
  const rebuilds = Object.keys(REBUILD_COLUMNS).filter(t => !hasColumn(d, t, "machine_id"));
  const eventsNeedsColumn = !hasColumn(d, "agent_events", "machine_id");
  if (rebuilds.length === 0 && !eventsNeedsColumn) return;

  const ddl: Record<string, string> = {
    sessions: CREATE_SESSIONS,
    agents: CREATE_AGENTS,
    token_usage: CREATE_TOKEN_USAGE,
    daily_usage: CREATE_DAILY_USAGE,
  };

  // Both pragmas are no-ops inside a transaction, so they toggle out here.
  // foreign_keys=OFF is the documented prelude to a table rebuild; legacy
  // alter-table keeps `ALTER TABLE ... RENAME` from rewriting the REFERENCES
  // clause we deliberately point at the about-to-be-recreated `agents`.
  d.pragma("foreign_keys = OFF");
  d.pragma("legacy_alter_table = ON");
  try {
    d.transaction(() => {
      for (const table of rebuilds) {
        const cols = REBUILD_COLUMNS[table];
        d.exec(`ALTER TABLE ${table} RENAME TO ${table}__pre_machine`);
        d.exec(ddl[table]);
        d.exec(`INSERT INTO ${table} (machine_id, ${cols}) SELECT 'local', ${cols} FROM ${table}__pre_machine`);
        d.exec(`DROP TABLE ${table}__pre_machine`);
      }
      if (eventsNeedsColumn) {
        d.exec("ALTER TABLE agent_events ADD COLUMN machine_id TEXT NOT NULL DEFAULT 'local'");
      }
    })();
  } finally {
    d.pragma("legacy_alter_table = OFF");
    d.pragma("foreign_keys = ON");
  }
}

function migrateSyncStorage(d: Database.Database): void {
  d.transaction(() => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS sync_counter (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        seq INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO sync_counter (id, seq) VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS machine_snapshots (
        machine_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        generated_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        label TEXT,
        payload TEXT NOT NULL,
        PRIMARY KEY (machine_id, kind)
      );
      CREATE TABLE IF NOT EXISTS machine_sync (
        machine_id TEXT PRIMARY KEY,
        label TEXT,
        last_sync_at INTEGER NOT NULL
      );
    `);

    for (const table of ["sessions", "agents", "token_usage", "daily_usage"]) {
      if (!hasColumn(d, table, "sync_seq")) {
        d.exec(`ALTER TABLE ${table} ADD COLUMN sync_seq INTEGER NOT NULL DEFAULT 0`);
      }
      d.exec(`
        CREATE TRIGGER IF NOT EXISTS ${table}_sync_ins AFTER INSERT ON ${table}
        BEGIN
          UPDATE sync_counter SET seq = seq + 1 WHERE id = 1;
          UPDATE ${table} SET sync_seq = (SELECT seq FROM sync_counter WHERE id = 1) WHERE rowid = NEW.rowid;
        END;
        CREATE TRIGGER IF NOT EXISTS ${table}_sync_upd AFTER UPDATE ON ${table}
        WHEN NEW.sync_seq = OLD.sync_seq
        BEGIN
          UPDATE sync_counter SET seq = seq + 1 WHERE id = 1;
          UPDATE ${table} SET sync_seq = (SELECT seq FROM sync_counter WHERE id = 1) WHERE rowid = NEW.rowid;
        END;
      `);
    }
  })();
}

const CODEX_TOKEN_REPAIR_KEY = "migration:codex_token_deltas_v1";

/**
 * One-time repair of Codex token rows written before the watcher tracked
 * per-model increments (see splitCumulativeSnapshots). Before, every chunk's
 * cumulative total was upserted under that chunk's model, or "codex" when the
 * chunk had no turn_context, so a session with more than one row counted the
 * same tokens several times. Rows are updated in place, never deleted: sync to
 * the hub is upsert-only, so an update is what carries the fix there.
 */
export function repairCodexTokenSnapshots(d: Database.Database): number {
  const done = d.prepare("SELECT 1 FROM app_settings WHERE key = ?").get(CODEX_TOKEN_REPAIR_KEY);
  if (done) return 0;

  type Row = { rowid: number; machine_id: string; session_id: string; model: string;
    input_tokens: number; output_tokens: number; cache_read_tokens: number; updated_at: number };
  let changed = 0;
  d.transaction(() => {
    const rows = d.prepare(`
      SELECT rowid, machine_id, session_id, model, input_tokens, output_tokens, cache_read_tokens, updated_at
      FROM token_usage t
      WHERE provider = 'openai' AND (
        SELECT COUNT(*) FROM token_usage u
        WHERE u.machine_id = t.machine_id AND u.session_id = t.session_id AND u.provider = 'openai'
      ) > 1
      ORDER BY machine_id, session_id, rowid
    `).all() as Row[];

    const groups = new Map<string, Row[]>();
    for (const r of rows) {
      const key = `${r.machine_id}\u0000${r.session_id}`;
      const g = groups.get(key);
      if (g) g.push(r); else groups.set(key, [r]);
    }

    const update = d.prepare(
      "UPDATE token_usage SET input_tokens = ?, output_tokens = ?, cache_read_tokens = ? WHERE rowid = ?"
    );
    for (const group of groups.values()) {
      for (const r of splitCumulativeSnapshots(group)) {
        update.run(r.input_tokens, r.output_tokens, r.cache_read_tokens, r.rowid);
        changed++;
      }
    }
    d.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run(CODEX_TOKEN_REPAIR_KEY, JSON.stringify({ rows: changed, sessions: groups.size }), Date.now());
  })();
  return changed;
}

export function getDb(): Database.Database {
  if (db) return db;

  db = new Database(getDbPath());
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  // WAL + NORMAL is durable against corruption (a crash can only lose the
  // last few commits, never corrupt); FULL fsyncs every commit for no benefit
  // in a usage tracker. busy_timeout covers writer overlap (events POST vs
  // codex watcher) instead of throwing SQLITE_BUSY.
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  stmtCache = new Map();

  // Create tables
  db.exec(CREATE_SESSIONS + CREATE_AGENTS + CREATE_TOKEN_USAGE + CREATE_DAILY_USAGE);
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_events (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id        TEXT NOT NULL,
      session_id      TEXT NOT NULL DEFAULT '',
      machine_id      TEXT NOT NULL DEFAULT 'local',
      provider        TEXT NOT NULL DEFAULT 'anthropic',
      source_id       TEXT,
      event_type      TEXT NOT NULL,
      tool_name       TEXT,
      summary         TEXT,
      content         TEXT,
      files_affected  TEXT,
      timestamp       INTEGER NOT NULL,
      created_at      INTEGER NOT NULL
    );

    -- Per-file tail cursor for the Codex rollout watcher (backfill + live poll).
    -- Local-only: the watchers run on the edge, never on the hub, so this table
    -- stays machine-agnostic.
    CREATE TABLE IF NOT EXISTS codex_ingest (
      file_path     TEXT PRIMARY KEY,
      byte_offset   INTEGER NOT NULL DEFAULT 0,
      thread_id     TEXT,
      last_seen_at  INTEGER NOT NULL,
      status        TEXT NOT NULL DEFAULT 'active'
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  // Forward-compatible migrations: add columns if they don't exist
  const agentCols = db.prepare("PRAGMA table_info(agents)").all() as { name: string }[];
  const colNames = new Set(agentCols.map(c => c.name));
  if (!colNames.has("subagent_type")) db.exec("ALTER TABLE agents ADD COLUMN subagent_type TEXT");
  if (!colNames.has("current_tool")) db.exec("ALTER TABLE agents ADD COLUMN current_tool TEXT");

  const eventCols = db.prepare("PRAGMA table_info(agent_events)").all() as { name: string }[];
  const eventColNames = new Set(eventCols.map(c => c.name));
  if (!eventColNames.has("session_id")) db.exec("ALTER TABLE agent_events ADD COLUMN session_id TEXT NOT NULL DEFAULT ''");
  if (!eventColNames.has("provider")) db.exec("ALTER TABLE agent_events ADD COLUMN provider TEXT NOT NULL DEFAULT 'anthropic'");
  if (!eventColNames.has("source_id")) db.exec("ALTER TABLE agent_events ADD COLUMN source_id TEXT");

  const sessionCols = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
  const sessionColNames = new Set(sessionCols.map(c => c.name));
  if (!sessionColNames.has("provider")) db.exec("ALTER TABLE sessions ADD COLUMN provider TEXT NOT NULL DEFAULT 'anthropic'");

  const tokenCols = db.prepare("PRAGMA table_info(token_usage)").all() as { name: string }[];
  const tokenColNames = new Set(tokenCols.map(c => c.name));
  if (!tokenColNames.has("provider")) db.exec("ALTER TABLE token_usage ADD COLUMN provider TEXT NOT NULL DEFAULT 'anthropic'");

  if (!hasColumn(db, "codex_ingest", "model")) db.exec("ALTER TABLE codex_ingest ADD COLUMN model TEXT");

  // Runs after the provider/source_id ALTERs above so the rebuild copies a
  // column set that's guaranteed to exist, and before the index block below so
  // the indexes land on the rebuilt tables rather than being dropped with the
  // old ones.
  migrateMachineColumns(db);
  migrateSyncStorage(db);
  // After the sync triggers exist, so every repaired row gets a new sync_seq
  // and a collector re-sends it to the hub.
  repairCodexTokenSnapshots(db);

  // Indexes run last: every column they reference is guaranteed to exist by
  // now, on fresh and migrated databases alike.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_events_agent_id ON agent_events(agent_id);
    CREATE INDEX IF NOT EXISTS idx_events_session_id ON agent_events(session_id);
    CREATE INDEX IF NOT EXISTS idx_events_timestamp ON agent_events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_events_type ON agent_events(event_type);
    CREATE INDEX IF NOT EXISTS idx_agents_session ON agents(session_id);
    CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
    CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
    CREATE INDEX IF NOT EXISTS idx_agents_session_type_status ON agents(session_id, type, status);
    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_agent_ts ON agent_events(agent_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_events_session_ts ON agent_events(session_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_agents_parent ON agents(parent_agent_id);
    CREATE INDEX IF NOT EXISTS idx_daily_usage_date ON daily_usage(date);
    CREATE INDEX IF NOT EXISTS idx_daily_usage_project ON daily_usage(project);
    CREATE INDEX IF NOT EXISTS idx_events_provider ON agent_events(provider);
    CREATE INDEX IF NOT EXISTS idx_sessions_provider ON sessions(provider);

    -- Machine scoping: the "which machines do we know about" query and the
    -- per-machine filters the UI will hang off /api/machines.
    CREATE INDEX IF NOT EXISTS idx_sessions_machine ON sessions(machine_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agents_machine_session ON agents(machine_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_events_machine_ts ON agent_events(machine_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_events_machine_session ON agent_events(machine_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_token_usage_machine ON token_usage(machine_id);
    CREATE INDEX IF NOT EXISTS idx_daily_usage_machine ON daily_usage(machine_id);

    -- source_id is only an idempotency key *within* a machine — two edges can
    -- mint the same key — so the old global unique index is replaced here.
    DROP INDEX IF EXISTS idx_events_source_id;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_events_machine_source_id ON agent_events(machine_id, source_id) WHERE source_id IS NOT NULL;
  `);

  return db;
}

// --- Session CRUD ---

export function createSession(
  session: Omit<SessionRecord, "updated_at" | "provider" | "machine_id" | "machine_label">,
  provider: DbProvider = "anthropic",
  machine: MachineCtx = LOCAL_MACHINE
): SessionRecord {
  const now = Date.now();
  const label = machine.label ?? null;
  prep(`
    INSERT OR IGNORE INTO sessions (id, machine_id, machine_label, status, project, cwd, entrypoint, provider, started_at, ended_at, updated_at, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(session.id, machine.id, label, session.status, session.project, session.cwd, session.entrypoint, provider, session.started_at, session.ended_at, now, session.metadata);
  return { ...session, machine_id: machine.id, machine_label: label, provider, updated_at: now };
}

// machineId omitted means "whichever machine owns this id" — the read-only UI
// routes are still machine-agnostic. Every lifecycle caller passes one.
export function getSession(id: string, machineId?: string): SessionRecord | null {
  return machineId === undefined
    ? prep("SELECT * FROM sessions WHERE id = ? ORDER BY updated_at DESC LIMIT 1").get(id) as SessionRecord | null
    : prep("SELECT * FROM sessions WHERE machine_id = ? AND id = ?").get(machineId, id) as SessionRecord | null;
}

export function updateSession(
  id: string,
  updates: Partial<Pick<SessionRecord, "status" | "ended_at" | "metadata">>,
  machineId?: string
): SessionRecord | null {
  const d = getDb();
  const fields: string[] = ["updated_at = ?"];
  const values: unknown[] = [Date.now()];

  if (updates.status !== undefined) { fields.push("status = ?"); values.push(updates.status); }
  if (updates.ended_at !== undefined) { fields.push("ended_at = ?"); values.push(updates.ended_at); }
  if (updates.metadata !== undefined) { fields.push("metadata = ?"); values.push(updates.metadata); }

  const scope = machineId === undefined ? "" : " AND machine_id = ?";
  values.push(id);
  if (machineId !== undefined) values.push(machineId);
  d.prepare(`UPDATE sessions SET ${fields.join(", ")} WHERE id = ?${scope}`).run(...values);
  return getSession(id, machineId);
}

export function ensureSession(
  sessionId: string,
  project?: string,
  cwd?: string,
  entrypoint?: string,
  machine: MachineCtx = LOCAL_MACHINE,
  provider: DbProvider = "anthropic"
): SessionRecord {
  const existing = getSession(sessionId, machine.id);
  if (existing) {
    // A machine can rename itself between batches; the touch below is already
    // a write, so carrying the newest label costs nothing extra.
    const label = machine.label ?? existing.machine_label ?? null;
    if (existing.status !== "active") {
      const reactivated = updateSession(sessionId, { status: "active" }, machine.id) || existing;
      if (label !== existing.machine_label) {
        prep("UPDATE sessions SET machine_label = ? WHERE machine_id = ? AND id = ?").run(label, machine.id, sessionId);
        return { ...reactivated, machine_label: label };
      }
      return reactivated;
    }
    const now = Date.now();
    prep("UPDATE sessions SET updated_at = ?, machine_label = ? WHERE machine_id = ? AND id = ?").run(now, label, machine.id, sessionId);
    return { ...existing, machine_label: label, updated_at: now };
  }

  return createSession({
    id: sessionId,
    status: "active",
    project: project || "",
    cwd: cwd || "",
    entrypoint: entrypoint || "",
    started_at: Date.now(),
    ended_at: null,
    metadata: null,
  }, provider, machine);
}

// --- Agent CRUD ---

export function createAgent(
  agent: Omit<AgentRecord, "created_at" | "machine_id">,
  machineId: string = LOCAL_MACHINE_ID
): AgentRecord {
  const now = Date.now();
  prep(`
    INSERT OR IGNORE INTO agents (id, machine_id, session_id, parent_agent_id, type, subagent_type, description, status, current_tool, started_at, ended_at, metadata, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    agent.id, machineId, agent.session_id, agent.parent_agent_id, agent.type, agent.subagent_type,
    agent.description, agent.status, agent.current_tool, agent.started_at, agent.ended_at, agent.metadata, now
  );
  // Re-read so the returned row (which gets broadcast over SSE) carries the
  // session's provider like every other agent read.
  return getAgent(agent.id, machineId) ?? { ...agent, machine_id: machineId, created_at: now };
}

export function updateAgent(
  id: string,
  updates: Partial<Pick<AgentRecord, "status" | "ended_at" | "description" | "metadata" | "current_tool" | "subagent_type">>,
  machineId?: string
): AgentRecord | null {
  const d = getDb();
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.status !== undefined) { fields.push("status = ?"); values.push(updates.status); }
  if (updates.ended_at !== undefined) { fields.push("ended_at = ?"); values.push(updates.ended_at); }
  if (updates.description !== undefined) { fields.push("description = ?"); values.push(updates.description); }
  if (updates.metadata !== undefined) { fields.push("metadata = ?"); values.push(updates.metadata); }
  if (updates.current_tool !== undefined) { fields.push("current_tool = ?"); values.push(updates.current_tool); }
  if (updates.subagent_type !== undefined) { fields.push("subagent_type = ?"); values.push(updates.subagent_type); }

  if (fields.length === 0) return getAgent(id, machineId);

  const scope = machineId === undefined ? "" : " AND machine_id = ?";
  values.push(id);
  if (machineId !== undefined) values.push(machineId);
  d.prepare(`UPDATE agents SET ${fields.join(", ")} WHERE id = ?${scope}`).run(...values);
  return getAgent(id, machineId);
}

export function getAgent(id: string, machineId?: string): AgentRecord | null {
  // Carry the session's provider on every single-agent read: these rows are
  // broadcast over SSE, and the monitor's provider tabs drop agents whose
  // provider is missing. The session join is machine-scoped — two machines can
  // report the same session id.
  return prep(`
    SELECT a.*, COALESCE(s.provider, 'anthropic') AS provider
    FROM agents a
    LEFT JOIN sessions s ON s.id = a.session_id AND s.machine_id = a.machine_id
    WHERE a.id = ?${machineId === undefined ? "" : " AND a.machine_id = ?"}
    ORDER BY a.started_at DESC
    LIMIT 1
  `).get(...(machineId === undefined ? [id] : [id, machineId])) as AgentRecord | null;
}

export function listAgents(filters?: {
  session_id?: string;
  status?: string;
  type?: string;
  provider?: DbProvider;
  machine_id?: string;
  limit?: number;
  offset?: number;
  /** Live monitoring only: working/idle agents of active, non-stale sessions (see STALE_SESSION_MS). */
  current?: boolean;
}): AgentRecord[] {
  const clauses: string[] = [];
  const values: unknown[] = [];

  if (filters?.current) {
    clauses.push("a.status IN ('working', 'idle') AND s.status = 'active' AND s.updated_at >= ?");
    values.push(Date.now() - STALE_SESSION_MS);
  }
  if (filters?.machine_id) { clauses.push("a.machine_id = ?"); values.push(filters.machine_id); }
  if (filters?.session_id) { clauses.push("a.session_id = ?"); values.push(filters.session_id); }
  if (filters?.status) { clauses.push("a.status = ?"); values.push(filters.status); }
  if (filters?.type) { clauses.push("a.type = ?"); values.push(filters.type); }
  if (filters?.provider) { clauses.push("s.provider = ?"); values.push(filters.provider); }

  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const grok = filters?.current ? grokHookScope(filters.provider, filters.machine_id) : { sql: "", args: [] };
  const limit = filters?.limit ?? 100;
  const offset = filters?.offset ?? 0;

  // agents carries no provider column of its own — it inherits its session's.
  // Selecting it here is what lets the monitor badge and filter agents by
  // provider without a schema change.
  return getDb().prepare(`
    SELECT a.*, COALESCE(s.provider, 'anthropic') AS provider
    FROM agents a
    LEFT JOIN sessions s ON s.id = a.session_id AND s.machine_id = a.machine_id
    ${where}${grok.sql}
    ORDER BY a.started_at DESC
    LIMIT ? OFFSET ?
  `).all(...values, ...grok.args, limit, offset) as AgentRecord[];
}

export function getAgentChildren(parentId: string, machineId?: string): AgentRecord[] {
  return machineId === undefined
    ? prep("SELECT * FROM agents WHERE parent_agent_id = ? ORDER BY started_at ASC").all(parentId) as AgentRecord[]
    : prep("SELECT * FROM agents WHERE machine_id = ? AND parent_agent_id = ? ORDER BY started_at ASC").all(machineId, parentId) as AgentRecord[];
}

// Find main agent for a session. Machine-scoped by default: session ids are
// only unique per machine, so an unscoped lookup could hand a remote batch the
// local machine's main agent.
export function getMainAgent(sessionId: string, machineId: string = LOCAL_MACHINE_ID): AgentRecord | null {
  return prep(
    "SELECT * FROM agents WHERE machine_id = ? AND session_id = ? AND type = 'main' LIMIT 1"
  ).get(machineId, sessionId) as AgentRecord | null;
}

// Find working subagents for matching on SubagentStop
export function getWorkingSubagents(sessionId: string, machineId: string = LOCAL_MACHINE_ID): AgentRecord[] {
  return prep(
    "SELECT * FROM agents WHERE machine_id = ? AND session_id = ? AND type = 'subagent' AND status = 'working' ORDER BY started_at ASC"
  ).all(machineId, sessionId) as AgentRecord[];
}

// --- Auto-register agent if not exists ---

export function ensureAgent(
  agentId: string,
  sessionId?: string,
  project?: string,
  entrypoint?: string,
  machine: MachineCtx = LOCAL_MACHINE,
  provider: DbProvider = "anthropic"
): AgentRecord {
  const existing = getAgent(agentId, machine.id);
  if (existing) return existing;

  const projectName = project || "unknown-project";
  const source = entrypoint === "claude-desktop" ? "Desktop" : entrypoint === "cli" ? "Terminal" : entrypoint || "Agent";
  const description = `${projectName} (${source})`;

  // Also ensure session exists
  if (sessionId) {
    ensureSession(sessionId, projectName, undefined, entrypoint, machine, provider);
  }

  return createAgent({
    id: agentId,
    session_id: sessionId || agentId,
    parent_agent_id: null,
    type: "main",
    subagent_type: null,
    description,
    status: "working",
    current_tool: null,
    started_at: Date.now(),
    ended_at: null,
    metadata: project ? JSON.stringify({ project, entrypoint }) : null,
  }, machine.id);
}

// --- Event CRUD ---

export function createEvent(
  event: Omit<AgentEvent, "id" | "created_at" | "provider" | "source_id" | "machine_id">,
  provider: DbProvider = "anthropic",
  sourceId: string | null = null,
  machineId: string = LOCAL_MACHINE_ID
): AgentEvent & { inserted: boolean } {
  const now = Date.now();
  // Codex re-ingest and hub retries pass the same sourceId for an already-seen
  // record, so OR IGNORE lets the partial unique index on (machine_id,
  // source_id) silently dedup it. Claude events never pass sourceId, so their
  // insert path is unchanged.
  const insertVerb = sourceId !== null ? "INSERT OR IGNORE" : "INSERT";
  // insertVerb has exactly two possible values, so prep()'s cache holds two
  // compiled statements for this call site — never re-parses on every event.
  const result = prep(`
    ${insertVerb} INTO agent_events (agent_id, session_id, machine_id, provider, source_id, event_type, tool_name, summary, content, files_affected, timestamp, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.agent_id, event.session_id, machineId, provider, sourceId, event.event_type,
    event.tool_name, event.summary, event.content, event.files_affected,
    event.timestamp, now
  );
  // `inserted` is the honest answer to "did this write" — an OR IGNORE that
  // dedups reports 0 changes but still returns the previous lastInsertRowid.
  return {
    ...event,
    id: Number(result.lastInsertRowid),
    machine_id: machineId,
    provider,
    source_id: sourceId,
    created_at: now,
    inserted: result.changes > 0,
  };
}

// Has this machine already delivered this idempotency key? The hub checks
// before replaying an event so a retried batch doesn't re-run lifecycle side
// effects (spawning a second subagent row, re-completing a session).
export function hasEventSource(machineId: string, sourceId: string): boolean {
  return prep(
    "SELECT 1 AS x FROM agent_events WHERE machine_id = ? AND source_id = ? LIMIT 1"
  ).get(machineId, sourceId) !== undefined;
}

export function listEvents(agentId: string, filters?: {
  event_type?: string;
  machine_id?: string;
  limit?: number;
  offset?: number;
  order?: "asc" | "desc";
}): AgentEvent[] {
  const clauses: string[] = ["agent_id = ?"];
  const values: unknown[] = [agentId];

  if (filters?.machine_id) { clauses.push("machine_id = ?"); values.push(filters.machine_id); }
  if (filters?.event_type) { clauses.push("event_type = ?"); values.push(filters.event_type); }

  const limit = filters?.limit ?? 500;
  const offset = filters?.offset ?? 0;
  const order = filters?.order === "desc" ? "DESC" : "ASC";

  return getDb().prepare(
    `SELECT * FROM agent_events WHERE ${clauses.join(" AND ")} ORDER BY timestamp ${order} LIMIT ? OFFSET ?`
  ).all(...values, limit, offset) as AgentEvent[];
}

// Newest events across every agent — hydrates the Activity feed, which would
// otherwise show only events broadcast over SSE while the page happens to be
// open (Codex backfill, for one, is never broadcast).
export function listRecentEvents(limit = 100, provider?: DbProvider, machineId?: string, current = false): AgentEvent[] {
  if (current) {
    const grok = grokHookScope(provider, machineId);
    // Session-first, so the plan starts from a sessions index (status, or machine
    // when scoped) and reads each live session's events through
    // idx_events_machine_session. A correlated EXISTS walked idx_events_timestamp
    // across the entire event history instead, even when no session was active.
    // CROSS JOIN pins that join order in SQLite. Scope filters go on the session
    // row (equal to the event's through the join, as in listSessions): a constant
    // e.machine_id would steer SQLite onto idx_events_machine_ts and every event
    // that machine ever sent.
    return getDb().prepare(`
      SELECT e.* FROM sessions s
      CROSS JOIN agent_events e ON e.machine_id = s.machine_id AND e.session_id = s.id
      WHERE s.status = 'active' AND s.updated_at >= ?${pSql("s.", provider, machineId)}${grok.sql}
      ORDER BY e.timestamp DESC, e.id DESC
      LIMIT ?
    `).all(Date.now() - STALE_SESSION_MS, ...pArg(provider, machineId), ...grok.args, limit) as AgentEvent[];
  }
  return getDb().prepare(
    `SELECT * FROM agent_events WHERE 1=1${pSql("", provider, machineId)} ORDER BY timestamp DESC, id DESC LIMIT ?`
  ).all(...pArg(provider, machineId), limit) as AgentEvent[];
}

// "Current" for live monitoring = a session still marked active and updated within
// the stale cutoff. abandonStaleSessions() later marks the same sessions abandoned
// (from the stats sweep) and session_end completes them; the updated_at check keeps
// a stale session out even before that sweep has run. Persisted history is
// untouched; only the monitor's opt-in `scope=current` reads use this. Rows match
// on machine_id too: session ids are only unique per machine.
const STALE_SESSION_MS = 5 * 60 * 1000;

export function listSessionEvents(sessionId: string, filters?: {
  event_type?: string;
  limit?: number;
  offset?: number;
}): AgentEvent[] {
  const clauses: string[] = ["session_id = ?"];
  const values: unknown[] = [sessionId];

  if (filters?.event_type) { clauses.push("event_type = ?"); values.push(filters.event_type); }

  const limit = filters?.limit ?? 500;
  const offset = filters?.offset ?? 0;

  return getDb().prepare(
    `SELECT * FROM agent_events WHERE ${clauses.join(" AND ")} ORDER BY timestamp DESC LIMIT ? OFFSET ?`
  ).all(...values, limit, offset) as AgentEvent[];
}

export function getRecentEvents(limit = 50): AgentEvent[] {
  return prep(
    "SELECT * FROM agent_events ORDER BY timestamp DESC LIMIT ?"
  ).all(limit) as AgentEvent[];
}

export function getLatestEvent(agentId: string): AgentEvent | null {
  return prep(
    "SELECT * FROM agent_events WHERE agent_id = ? ORDER BY timestamp DESC LIMIT 1"
  ).get(agentId) as AgentEvent | null;
}

// --- Token Usage ---

export function upsertTokenUsage(
  usage: Omit<TokenUsage, "provider" | "machine_id">,
  provider: DbProvider = "anthropic",
  machineId: string = LOCAL_MACHINE_ID
): void {
  prep(`
    INSERT INTO token_usage (machine_id, session_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(machine_id, session_id, model) DO UPDATE SET
      provider = excluded.provider,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      cache_write_tokens = excluded.cache_write_tokens,
      cost = excluded.cost,
      updated_at = excluded.updated_at
  `).run(machineId, usage.session_id, usage.model, provider, usage.input_tokens, usage.output_tokens, usage.cache_read_tokens, usage.cache_write_tokens, usage.cost, usage.updated_at);
}

export function getSessionTokenUsage(sessionId: string, machineId?: string): TokenUsage[] {
  return machineId === undefined
    ? prep("SELECT * FROM token_usage WHERE session_id = ?").all(sessionId) as TokenUsage[]
    : prep("SELECT * FROM token_usage WHERE machine_id = ? AND session_id = ?").all(machineId, sessionId) as TokenUsage[];
}

export function getTotalCost(): number {
  const row = prep("SELECT COALESCE(SUM(cost), 0) as total FROM token_usage").get() as { total: number };
  return row.total;
}

// --- Codex Ingest Cursor ---

export function getCodexIngest(filePath: string): CodexIngestRow | null {
  const row = prep("SELECT * FROM codex_ingest WHERE file_path = ?").get(filePath) as CodexIngestRow | undefined;
  return row ?? null;
}

export function upsertCodexIngest(row: CodexIngestRow): void {
  prep(`
    INSERT INTO codex_ingest (file_path, byte_offset, thread_id, last_seen_at, status, model)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      byte_offset = excluded.byte_offset,
      thread_id = excluded.thread_id,
      last_seen_at = excluded.last_seen_at,
      status = excluded.status,
      model = excluded.model
  `).run(row.file_path, row.byte_offset, row.thread_id, row.last_seen_at, row.status, row.model ?? null);
}

// --- Sessions with aggregated data ---

export function listSessions(limit = 50, provider?: DbProvider, machineId?: string, current = false): AgentSession[] {
  const clauses: string[] = [];
  const values: unknown[] = [];
  if (current) { clauses.push("s.status = 'active' AND s.updated_at >= ?"); values.push(Date.now() - STALE_SESSION_MS); }
  if (provider) { clauses.push("s.provider = ?"); values.push(provider); }
  if (machineId) { clauses.push("s.machine_id = ?"); values.push(machineId); }
  const grok = current ? grokHookScope(provider, machineId) : { sql: "", args: [] };
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

  // Every correlated read below matches machine_id as well as the id: session
  // ids only need to be unique per machine, so an id-only match would fold two
  // machines' rows into one row of counts.
  return getDb().prepare(`
    SELECT
      s.id as session_id,
      s.machine_id,
      s.machine_label,
      s.status,
      s.project,
      s.entrypoint,
      s.provider,
      COUNT(DISTINCT a.id) as agent_count,
      COALESCE(SUM(CASE WHEN a.status = 'working' THEN 1 ELSE 0 END), 0) as working_count,
      COALESCE(SUM(CASE WHEN a.type = 'subagent' THEN 1 ELSE 0 END), 0) as subagent_count,
      (SELECT COUNT(*) FROM agent_events e WHERE e.session_id = s.id AND e.machine_id = s.machine_id) as event_count,
      COALESCE((SELECT SUM(cost) FROM token_usage t WHERE t.session_id = s.id AND t.machine_id = s.machine_id), 0) as total_cost,
      s.started_at as first_started,
      s.updated_at as last_activity
    FROM sessions s
    LEFT JOIN agents a ON a.session_id = s.id AND a.machine_id = s.machine_id
    ${where}${grok.sql}
    GROUP BY s.machine_id, s.id
    ORDER BY s.updated_at DESC
    LIMIT ?
  `).all(...values, ...grok.args, limit) as AgentSession[];
}

export function getSessionAgents(sessionId: string, machineId?: string): AgentRecord[] {
  return machineId === undefined
    ? prep("SELECT * FROM agents WHERE session_id = ? ORDER BY started_at ASC").all(sessionId) as AgentRecord[]
    : prep("SELECT * FROM agents WHERE machine_id = ? AND session_id = ? ORDER BY started_at ASC").all(machineId, sessionId) as AgentRecord[];
}

// --- Machines ---

// Distinct machines seen in raw records, snapshots, or successful syncs.
export function listMachines(): import("@/types").MachineSummary[] {
  return getDb().prepare(`
    SELECT
      m.machine_id AS id,
      COALESCE(ms.label, (
        SELECT s.machine_label FROM sessions s
        WHERE s.machine_id = m.machine_id AND s.machine_label IS NOT NULL
        ORDER BY s.updated_at DESC LIMIT 1
      ), (
        SELECT sn.label FROM machine_snapshots sn
        WHERE sn.machine_id = m.machine_id AND sn.label IS NOT NULL
        ORDER BY sn.received_at DESC LIMIT 1
      ), CASE WHEN m.machine_id = 'local' THEN NULLIF(TRIM(?), '') END) AS label,
      MAX(m.last_seen_at) AS last_seen_at,
      ms.last_sync_at
    FROM (
      SELECT machine_id, MAX(updated_at) AS last_seen_at FROM sessions GROUP BY machine_id
      UNION ALL
      SELECT machine_id, MAX(timestamp) AS last_seen_at FROM agent_events GROUP BY machine_id
      UNION ALL
      SELECT machine_id, MAX(received_at) AS last_seen_at FROM machine_snapshots GROUP BY machine_id
      UNION ALL
      SELECT machine_id, last_sync_at AS last_seen_at FROM machine_sync
    ) m
    LEFT JOIN machine_sync ms ON ms.machine_id = m.machine_id
    GROUP BY m.machine_id
    ORDER BY last_seen_at DESC
  `).all(process.env.LOCAL_MACHINE_LABEL ?? "") as import("@/types").MachineSummary[];
}

export function upsertMachineSnapshot(machine: MachineCtx, kind: SnapshotKind, generatedAt: number, payloadJson: string): void {
  prep(`
    INSERT INTO machine_snapshots (machine_id, kind, generated_at, received_at, label, payload)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(machine_id, kind) DO UPDATE SET
      generated_at = excluded.generated_at,
      received_at = excluded.received_at,
      label = excluded.label,
      payload = excluded.payload
  `).run(machine.id, kind, generatedAt, Date.now(), machine.label ?? null, payloadJson);
}

export function listMachineSnapshots(kind: SnapshotKind, machineId?: string): StoredSnapshot[] {
  const rows = (machineId === undefined
    ? prep("SELECT * FROM machine_snapshots WHERE kind = ? ORDER BY received_at DESC").all(kind)
    : prep("SELECT * FROM machine_snapshots WHERE kind = ? AND machine_id = ? ORDER BY received_at DESC").all(kind, machineId)
  ) as (Omit<StoredSnapshot, "payload"> & { payload: string })[];
  return rows.flatMap(row => {
    try {
      return [{ ...row, payload: JSON.parse(row.payload) as unknown }];
    } catch (error) {
      // One corrupt stored payload must not hide other machines of this kind.
      if (error instanceof SyntaxError) return [];
      throw error;
    }
  });
}

export function touchMachineSync(machine: MachineCtx, now: number): void {
  prep(`
    INSERT INTO machine_sync (machine_id, label, last_sync_at) VALUES (?, ?, ?)
    ON CONFLICT(machine_id) DO UPDATE SET
      label = excluded.label,
      last_sync_at = excluded.last_sync_at
  `).run(machine.id, machine.label ?? null, now);
}

// --- Stats ---

export function getMonitorStats(provider?: DbProvider, machineId?: string): MonitorStats {
  const d = getDb();
  const pa = pArg(provider, machineId);
  const eP = pSql("", provider, machineId);

  const sessions = d.prepare(
    `SELECT COUNT(*) as total, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active FROM sessions WHERE 1=1${eP}`
  ).get(...pa) as { total: number; active: number };

  // agents inherits provider from its session, so provider scoping needs the
  // join — machine_id it owns, so that one filters the agent row directly and
  // survives an agent whose session row was purged. Emitted provider-then-
  // machine to match the order pArg spreads them in.
  const agents = d.prepare(`
    SELECT COUNT(*) as total, SUM(CASE WHEN a.status = 'working' THEN 1 ELSE 0 END) as working
    FROM agents a
    LEFT JOIN sessions s ON s.id = a.session_id AND s.machine_id = a.machine_id
    WHERE 1=1${pSql("s.", provider)}${pSql("a.", undefined, machineId)}
  `).get(...pa) as { total: number; working: number };

  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
  const events = d.prepare(`SELECT COUNT(*) as total FROM agent_events WHERE 1=1${eP}`).get(...pa) as { total: number };
  const eventsToday = d.prepare(
    `SELECT COUNT(*) as total FROM agent_events WHERE timestamp >= ?${eP}`
  ).get(todayStart.getTime(), ...pa) as { total: number };

  const cost = (d.prepare(
    `SELECT COALESCE(SUM(cost), 0) as total FROM token_usage WHERE 1=1${eP}`
  ).get(...pa) as { total: number }).total;

  return {
    total_sessions: sessions.total,
    active_sessions: sessions.active,
    total_agents: agents.total,
    working_agents: agents.working,
    total_events: events.total,
    events_today: eventsToday.total,
    total_cost: cost,
  };
}

// --- App settings (key-value) ---

export function getSetting(key: string): string | null {
  const row = prep("SELECT value FROM app_settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  prep(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, Date.now());
}

export function getSyncCursor(stream: SyncStream): SyncCursor {
  const value = getSetting(`sync_cursor:${stream}`);
  return value === null ? { seq: -1, rowid: 0 } : JSON.parse(value) as SyncCursor;
}

export function setSyncCursor(stream: SyncStream, cursor: SyncCursor): void {
  setSetting(`sync_cursor:${stream}`, JSON.stringify(cursor));
}

export const SYNC_INTERVAL_PRESETS = [1, 5, 10, 15, 30, 60] as const;
export const DEFAULT_SYNC_INTERVAL_MINUTES = 10;

type SyncIntervalKey = "sync_interval_minutes" | "collector_interval_minutes";

export function getSyncIntervalMinutes(key: SyncIntervalKey): number {
  const value = Number(getSetting(key));
  return SYNC_INTERVAL_PRESETS.includes(value as typeof SYNC_INTERVAL_PRESETS[number])
    ? value
    : DEFAULT_SYNC_INTERVAL_MINUTES;
}

export function setSyncIntervalMinutes(key: SyncIntervalKey, minutes: number): void {
  if (!SYNC_INTERVAL_PRESETS.includes(minutes as typeof SYNC_INTERVAL_PRESETS[number])) {
    throw new RangeError("Sync interval must be one of the supported presets");
  }
  setSetting(key, String(minutes));
}

// --- Cleanup ---

export function completeSessionAgents(sessionId: string, machineId: string = LOCAL_MACHINE_ID): void {
  const now = Date.now();
  prep("UPDATE agents SET status = 'completed', ended_at = ? WHERE machine_id = ? AND session_id = ? AND status IN ('working', 'idle')").run(now, machineId, sessionId);
}

// Delete every raw row tied to a session started before an absolute epoch-ms
// cutoff. Runs in one transaction. Leaves daily_usage intact.
// Rows belong to a session only when the machine matches too, so the old
// `session_id IN (SELECT id FROM sessions ...)` becomes a machine-aware EXISTS.
const OLD_SESSION_EXISTS = (table: string) =>
  `EXISTS (SELECT 1 FROM sessions s WHERE s.id = ${table}.session_id AND s.machine_id = ${table}.machine_id AND s.started_at < ?)`;

function collectorRetentionScope(table: string, stream: SyncStream): { sql: string; args: number[] } {
  if (!process.env.HUB_URL || !process.env.MACHINE_ID) return { sql: "", args: [] };
  const cursor = getSyncCursor(stream);
  return stream === "events"
    ? { sql: ` AND ${table}.machine_id = 'local' AND ${table}.id <= ?`, args: [cursor.seq] }
    : { sql: ` AND ${table}.machine_id = 'local' AND (${table}.sync_seq < ? OR (${table}.sync_seq = ? AND ${table}.rowid <= ?))`, args: [cursor.seq, cursor.seq, cursor.rowid] };
}

export function deleteBefore(cutoffMs: number): import("@/types").PurgeCounts {
  const d = getDb();
  const run = d.transaction((): import("@/types").PurgeCounts => {
    const eventScope = collectorRetentionScope("agent_events", "events");
    const agentScope = collectorRetentionScope("agents", "agents");
    const tokenScope = collectorRetentionScope("token_usage", "token_usage");
    const sessionScope = collectorRetentionScope("sessions", "sessions");
    const collector = Boolean(process.env.HUB_URL && process.env.MACHINE_ID);
    const events = prep(`DELETE FROM agent_events WHERE ${OLD_SESSION_EXISTS("agent_events")}${eventScope.sql}`).run(cutoffMs, ...eventScope.args).changes;
    // Counted before the delete: the parent/child FK cascades, and rows removed
    // by a cascade don't show up in .changes.
    let agents: number;
    if (collector) {
      // Delete leaves first so a shipped parent cannot cascade into an
      // unshipped child. Repeat to clear fully shipped parent chains now.
      agents = 0;
      let removed: number;
      do {
        removed = prep(`DELETE FROM agents WHERE ${OLD_SESSION_EXISTS("agents")}${agentScope.sql}
          AND NOT EXISTS (SELECT 1 FROM agents child WHERE child.machine_id = agents.machine_id AND child.parent_agent_id = agents.id)`)
          .run(cutoffMs, ...agentScope.args).changes;
        agents += removed;
      } while (removed > 0);
    } else {
      agents = (prep(`SELECT COUNT(*) n FROM agents WHERE ${OLD_SESSION_EXISTS("agents")}`).get(cutoffMs) as { n: number }).n;
      prep(`DELETE FROM agents WHERE ${OLD_SESSION_EXISTS("agents")}`).run(cutoffMs);
    }
    const token_usage = prep(`DELETE FROM token_usage WHERE ${OLD_SESSION_EXISTS("token_usage")}${tokenScope.sql}`).run(cutoffMs, ...tokenScope.args).changes;
    const remaining = collector ? ` AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.machine_id = sessions.machine_id AND a.session_id = sessions.id)
      AND NOT EXISTS (SELECT 1 FROM agent_events e WHERE e.machine_id = sessions.machine_id AND e.session_id = sessions.id)
      AND NOT EXISTS (SELECT 1 FROM token_usage t WHERE t.machine_id = sessions.machine_id AND t.session_id = sessions.id)` : "";
    const sessions = prep(`DELETE FROM sessions WHERE started_at < ?${sessionScope.sql}${remaining}`).run(cutoffMs, ...sessionScope.args).changes;
    return { sessions, agents, events, token_usage };
  });
  return run();
}

// Back-compat wrapper: existing callers pass a duration, not an absolute time.
export function deleteOldSessions(olderThanMs: number): number {
  return deleteBefore(Date.now() - olderThanMs).sessions;
}

// Count the rows deleteBefore(cutoffMs) will remove without writing.
export function previewPurge(cutoffMs: number): import("@/types").PurgeCounts {
  return getDb().transaction(() => previewPurgeAtSnapshot(cutoffMs))();
}

function previewPurgeAtSnapshot(cutoffMs: number): import("@/types").PurgeCounts {
  const one = (sql: string) => (prep(sql).get(cutoffMs) as { n: number }).n;
  if (!process.env.HUB_URL || !process.env.MACHINE_ID) {
    return {
      sessions: one("SELECT COUNT(*) n FROM sessions WHERE started_at < ?"),
      agents: one(`SELECT COUNT(*) n FROM agents WHERE ${OLD_SESSION_EXISTS("agents")}`),
      events: one(`SELECT COUNT(*) n FROM agent_events WHERE ${OLD_SESSION_EXISTS("agent_events")}`),
      token_usage: one(`SELECT COUNT(*) n FROM token_usage WHERE ${OLD_SESSION_EXISTS("token_usage")}`),
    };
  }

  // These eligibility predicates are the same ones used by deleteBefore.
  // Simulate the agent leaf pass so a shipped parent with an unshipped child
  // is not counted, then keep sessions that still have any related rows.
  const eventScope = collectorRetentionScope("agent_events", "events");
  const agentScope = collectorRetentionScope("agents", "agents");
  const tokenScope = collectorRetentionScope("token_usage", "token_usage");
  const sessionScope = collectorRetentionScope("sessions", "sessions");
  const eventWhere = `${OLD_SESSION_EXISTS("agent_events")}${eventScope.sql}`;
  const agentWhere = `${OLD_SESSION_EXISTS("agents")}${agentScope.sql}`;
  const tokenWhere = `${OLD_SESSION_EXISTS("token_usage")}${tokenScope.sql}`;
  const key = (machineId: string, id: string) => JSON.stringify([machineId, id]);
  const count = (table: string, where: string, args: number[]) =>
    (prep(`SELECT COUNT(*) n FROM ${table} WHERE ${where}`).get(cutoffMs, ...args) as { n: number }).n;

  const events = count("agent_events", eventWhere, eventScope.args);
  const token_usage = count("token_usage", tokenWhere, tokenScope.args);
  type AgentPreview = { rowid: number; id: string; machine_id: string; session_id: string; parent_agent_id: string | null };
  const allAgents = prep("SELECT rowid, id, machine_id, session_id, parent_agent_id FROM agents").all() as AgentPreview[];
  const eligible = new Set((prep(`SELECT rowid FROM agents WHERE ${agentWhere}`).all(cutoffMs, ...agentScope.args) as { rowid: number }[]).map(row => row.rowid));
  const byKey = new Map(allAgents.map(row => [key(row.machine_id, row.id), row]));
  const childCount = new Map(allAgents.map(row => [row.rowid, 0]));
  for (const row of allAgents) {
    if (row.parent_agent_id) {
      const parent = byKey.get(key(row.machine_id, row.parent_agent_id));
      if (parent) childCount.set(parent.rowid, (childCount.get(parent.rowid) ?? 0) + 1);
    }
  }
  const queue = allAgents.filter(row => eligible.has(row.rowid) && childCount.get(row.rowid) === 0);
  const deletedAgents = new Set<number>();
  for (let i = 0; i < queue.length; i++) {
    const row = queue[i];
    deletedAgents.add(row.rowid);
    if (!row.parent_agent_id) continue;
    const parent = byKey.get(key(row.machine_id, row.parent_agent_id));
    if (!parent) continue;
    const remaining = (childCount.get(parent.rowid) ?? 0) - 1;
    childCount.set(parent.rowid, remaining);
    if (remaining === 0 && eligible.has(parent.rowid)) queue.push(parent);
  }

  const retainedSessions = new Set(allAgents.filter(row => !deletedAgents.has(row.rowid)).map(row => key(row.machine_id, row.session_id)));
  type SessionRef = { machine_id: string; session_id: string };
  for (const [table, where, args] of [
    ["agent_events", eventWhere, eventScope.args],
    ["token_usage", tokenWhere, tokenScope.args],
  ] as const) {
    const remaining = prep(`SELECT DISTINCT machine_id, session_id FROM ${table} WHERE NOT (${where})`).all(cutoffMs, ...args) as SessionRef[];
    for (const row of remaining) retainedSessions.add(key(row.machine_id, row.session_id));
  }
  const sessionCandidates = prep(`SELECT id, machine_id FROM sessions WHERE started_at < ?${sessionScope.sql}`)
    .all(cutoffMs, ...sessionScope.args) as { id: string; machine_id: string }[];
  const sessions = sessionCandidates.filter(row => !retainedSessions.has(key(row.machine_id, row.id))).length;
  return { sessions, agents: deletedAgents.size, events, token_usage };
}

// Clear all monitor data
export function clearAllMonitorData(): { sessions: number; agents: number; events: number; token_usage: number } {
  const events = prep("DELETE FROM agent_events").run().changes;
  // Counted first: the agents self-FK cascades, and cascaded deletes don't
  // count towards .changes.
  const agents = (prep("SELECT COUNT(*) n FROM agents").get() as { n: number }).n;
  prep("DELETE FROM agents").run();
  const tokenUsage = prep("DELETE FROM token_usage").run().changes;
  const sessions = prep("DELETE FROM sessions").run().changes;
  return { sessions, agents, events, token_usage: tokenUsage };
}

function dbFileBytes(): number {
  try { return statSync(getDbPath()).size; } catch { return 0; }
}

// Roll up [from, to) into daily_usage in <=92-day chunks. rollupDailyUsageRange
// caps its own scan at 92 days, so a single call over a longer span would skip
// the oldest slice — chunking guarantees the whole deleted span is summarized.
function rollupRangeChunked(from: number, to: number): void {
  const CHUNK = 92 * 86400000;
  let cursor = from;
  while (cursor < to) {
    const end = Math.min(cursor + CHUNK, to);
    rollupDailyUsageRange(cursor, end);
    cursor = end;
  }
}

// Analytics routes call this once per request; identical ranges within the
// same minute collapse to one real rollup (the 60s cadence matches the SWR
// refresh interval that generates them).
const rollupSeen = new Map<string, number>();

export function maybeRollupRange(from: number, to: number, nowMs = Date.now()): boolean {
  const key = `${from}|${Math.floor(to / 60_000)}`;
  const last = rollupSeen.get(key) ?? 0;
  if (nowMs - last < 60_000) return false;
  rollupRangeChunked(from, to);
  // Record AFTER the rollup so a thrown rollup isn't marked done — a retry
  // within the window must be allowed to fill the gap.
  rollupSeen.set(key, nowMs);
  if (rollupSeen.size > 256) {
    // Hard bound: drop oldest entries down to 256. Losing a live key only
    // costs one extra rollup later; unbounded growth costs memory forever.
    const byAge = [...rollupSeen.entries()].sort((a, b) => a[1] - b[1]);
    for (let i = 0; i < byAge.length - 256; i++) rollupSeen.delete(byAge[i][0]);
  }
  return true;
}

// Age-based purge: summarize the deleted span into daily_usage (preserved),
// delete raw rows before cutoffMs, optionally VACUUM to reclaim file space.
export function purgeOlderThan(cutoffMs: number, opts?: { vacuum?: boolean }): import("@/types").PurgeResult {
  const d = getDb();
  const oldest = (d.prepare("SELECT MIN(started_at) m FROM sessions WHERE started_at < ?").get(cutoffMs) as { m: number | null }).m;
  if (oldest != null) rollupRangeChunked(oldest, cutoffMs);

  const before = dbFileBytes();
  const deleted = deleteBefore(cutoffMs);
  if (opts?.vacuum) d.exec("VACUUM");
  const after = dbFileBytes();
  return { deleted, bytes_freed: Math.max(0, before - after) };
}

// Full wipe: all raw tables plus daily_usage. Keeps app_settings (config).
export function purgeEverything(opts?: { vacuum?: boolean }): import("@/types").PurgeResult {
  const d = getDb();
  const before = dbFileBytes();
  const raw = clearAllMonitorData();
  const daily = d.prepare("DELETE FROM daily_usage").run().changes;
  if (opts?.vacuum) d.exec("VACUUM");
  const after = dbFileBytes();
  return {
    deleted: { sessions: raw.sessions, agents: raw.agents, events: raw.events, token_usage: raw.token_usage },
    bytes_freed: Math.max(0, before - after),
    daily_usage_cleared: daily,
  };
}

export function getStorageInfo(): import("@/types").StorageInfo {
  const d = getDb();
  const count = (t: string) => (d.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;
  const range = d.prepare("SELECT MIN(started_at) oldest, MAX(started_at) newest FROM sessions").get() as { oldest: number | null; newest: number | null };
  let walBytes = 0;
  try { walBytes = statSync(getDbPath() + "-wal").size; } catch { /* no WAL file yet */ }
  return {
    db_bytes: dbFileBytes(),
    wal_bytes: walBytes,
    counts: {
      sessions: count("sessions"),
      agents: count("agents"),
      agent_events: count("agent_events"),
      token_usage: count("token_usage"),
      daily_usage: count("daily_usage"),
    },
    oldest_ms: range.oldest,
    newest_ms: range.newest,
  };
}

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Runs the retention purge at most once per 24h. Returns the purge result when
// it ran, or null when disabled/throttled/misconfigured. Called from the stats
// maintenance path; skips VACUUM to stay off the hot path's lock.
export function runRetentionIfDue(nowMs: number): import("@/types").PurgeResult | null {
  if (getSetting("retention_enabled") !== "1") return null;
  const days = parseInt(getSetting("retention_days") || "30", 10);
  if (!Number.isFinite(days) || days <= 0) return null;
  const last = parseInt(getSetting("last_purge_at") || "0", 10);
  if (nowMs - last < RETENTION_INTERVAL_MS) return null;

  const result = purgeOlderThan(nowMs - days * 86400000, { vacuum: false });
  setSetting("last_purge_at", String(nowMs));
  return result;
}

// Abandon stale sessions (idle > 5 minutes)
export function abandonStaleSessions(): number {
  const cutoff = Date.now() - STALE_SESSION_MS;
  const result = prep("UPDATE sessions SET status = 'abandoned', ended_at = ? WHERE status = 'active' AND updated_at < ?").run(Date.now(), cutoff);
  // Also complete their agents
  if (result.changes > 0) {
    prep(`UPDATE agents SET status = 'completed', ended_at = ? WHERE status IN ('working', 'idle') AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = agents.session_id AND s.machine_id = agents.machine_id AND s.status = 'abandoned')`).run(Date.now());
  }
  return result.changes;
}

export function archiveStaleAgents(): number {
  const cutoff = Date.now() - 30 * 60 * 1000;
  const result = prep(
    "UPDATE agents SET status = 'archived' WHERE status IN ('completed', 'failed', 'cancelled') AND ended_at IS NOT NULL AND ended_at < ?"
  ).run(cutoff);
  return result.changes;
}

function localDateStr(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function rollupDailyUsage(dateStr?: string): void {
  const date = dateStr || localDateStr(Date.now());
  const dayStart = new Date(date + "T00:00:00").getTime();
  rollupDailyUsageRange(dayStart, dayStart + 86400000);
}

// Upserts daily_usage for every local calendar day in [from, to). Grouped in a
// single pass so analytics routes can backfill days the app wasn't running.
export function rollupDailyUsageRange(from: number, to: number): void {
  const d = getDb();
  // Bound the scan: daily_usage older than the cap is already immutable history
  const minFrom = Math.max(from, to - 92 * 86400000);

  // Rolled up per machine: daily_usage is keyed by machine_id, and summing two
  // machines into one row would make the per-machine filter impossible later.
  const tokenRows = prep(`
    SELECT
      s.machine_id,
      strftime('%Y-%m-%d', s.started_at / 1000, 'unixepoch', 'localtime') as date,
      t.model,
      COALESCE(s.project, '') as project,
      SUM(t.input_tokens) as input_tokens,
      SUM(t.output_tokens) as output_tokens,
      SUM(t.cache_read_tokens) as cache_read_tokens,
      SUM(t.cache_write_tokens) as cache_write_tokens,
      SUM(t.cost) as cost,
      COUNT(DISTINCT t.session_id) as session_count
    FROM token_usage t
    JOIN sessions s ON s.id = t.session_id AND s.machine_id = t.machine_id
    WHERE s.started_at >= ? AND s.started_at < ?
    GROUP BY s.machine_id, date, t.model, s.project
  `).all(minFrom, to) as {
    machine_id: string;
    date: string; model: string; project: string;
    input_tokens: number; output_tokens: number;
    cache_read_tokens: number; cache_write_tokens: number;
    cost: number; session_count: number;
  }[];

  if (tokenRows.length === 0) return;

  const toolStats = prep(`
    SELECT
      ae.machine_id,
      strftime('%Y-%m-%d', ae.timestamp / 1000, 'unixepoch', 'localtime') as date,
      COALESCE(s.project, '') as project,
      COUNT(*) as tool_calls,
      SUM(CASE WHEN ae.event_type = 'tool_result' AND ae.content LIKE '%error%' THEN 1 ELSE 0 END) as tool_failures
    FROM agent_events ae
    JOIN sessions s ON s.id = ae.session_id AND s.machine_id = ae.machine_id
    WHERE ae.event_type IN ('tool_call', 'tool_result')
      AND ae.timestamp >= ? AND ae.timestamp < ?
    GROUP BY ae.machine_id, date, s.project
  `).all(minFrom, to) as { machine_id: string; date: string; project: string; tool_calls: number; tool_failures: number }[];

  const toolMap = new Map(toolStats.map(r => [`${r.machine_id}|${r.date}|${r.project}`, r]));

  const upsert = prep(`
    INSERT INTO daily_usage (machine_id, date, model, project, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, session_count, tool_calls, tool_failures)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(machine_id, date, model, project) DO UPDATE SET
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      cache_write_tokens = excluded.cache_write_tokens,
      cost = excluded.cost,
      session_count = excluded.session_count,
      tool_calls = excluded.tool_calls,
      tool_failures = excluded.tool_failures
  `);

  const runAll = d.transaction(() => {
    for (const row of tokenRows) {
      const tools = toolMap.get(`${row.machine_id}|${row.date}|${row.project}`) || { tool_calls: 0, tool_failures: 0 };
      upsert.run(row.machine_id, row.date, row.model, row.project, row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens, row.cost, row.session_count, tools.tool_calls, tools.tool_failures);
    }
  });
  runAll();
}

// --- Analytics Queries ---

// --- Provider / machine scoping ---
//
// Every analytics query below takes an optional provider and machine. Both
// `provider` and `machine_id` live on sessions / agent_events / token_usage, so
// scoping is one extra clause each; `prefix` is the table alias they hang off
// ("" or "s." / "ae."). pSql and pArg emit the two filters in the same order,
// so a call site only has to interpolate the fragment and spread the args.
//
// daily_usage is the exception: it carries machine_id but no provider column,
// so the two queries that read it fall back to a live token_usage join when a
// provider is selected (see providerCostRows) and filter machine_id directly.
const pSql = (prefix: string, provider?: DbProvider, machineId?: string) =>
  `${provider ? ` AND ${prefix}provider = ?` : ""}${machineId ? ` AND ${prefix}machine_id = ?` : ""}`;
const pArg = (provider?: DbProvider, machineId?: string): unknown[] =>
  [...(provider ? [provider] : []), ...(machineId ? [machineId] : [])];

// machine_id filter for daily_usage, which has no alias and no provider column.
const mSql = (machineId?: string) => (machineId ? " AND machine_id = ?" : "");

// Per-day cost/tokens for a single provider, derived live from token_usage
// because the daily_usage rollup isn't provider-aware.
const analyticsRosters = new WeakMap<Database.Database, string>();

/** Read views keep Grok's Claude-compatible hook copies out of Claude and combined session analysis. */
export function getAnalyticsDb(): Database.Database {
  const connection = getDb();
  if (!analyticsRosters.has(connection)) {
    connection.exec(`
      CREATE TEMP TABLE analytics_grok_ids (id TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP VIEW analytics_sessions AS SELECT * FROM main.sessions
        WHERE machine_id <> 'local' OR provider <> 'anthropic' OR id NOT IN (SELECT id FROM analytics_grok_ids);
      CREATE TEMP VIEW analytics_events AS SELECT * FROM main.agent_events
        WHERE machine_id <> 'local' OR provider <> 'anthropic' OR session_id NOT IN (SELECT id FROM analytics_grok_ids);
    `);
    analyticsRosters.set(connection, "[]");
  }
  const roster = JSON.stringify(grokHookSessionIds());
  if (analyticsRosters.get(connection) !== roster) {
    connection.transaction(() => {
      connection.prepare("DELETE FROM analytics_grok_ids").run();
      connection.prepare("INSERT OR IGNORE INTO analytics_grok_ids SELECT value FROM json_each(?)").run(roster);
    })();
    analyticsRosters.set(connection, roster);
  }
  return connection;
}

function providerCostRows(from: number, to: number, provider: DbProvider, machineId?: string) {
  return getAnalyticsDb().prepare(`
    SELECT
      strftime('%Y-%m-%d', s.started_at / 1000, 'unixepoch', 'localtime') as date,
      SUM(t.cost) as cost,
      SUM(t.input_tokens + t.output_tokens) as tokens
    FROM token_usage t
    JOIN analytics_sessions s ON s.id = t.session_id AND s.machine_id = t.machine_id
    WHERE s.started_at >= ? AND s.started_at < ?${pSql("s.", provider, machineId)}
    GROUP BY date
  `).all(from, to, ...pArg(provider, machineId)) as { date: string; cost: number; tokens: number }[];
}

export function getAnalyticsOverview(from: number, to: number, provider?: DbProvider, machineId?: string): import("@/types").AnalyticsOverview {
  const d = getAnalyticsDb();
  const periodLength = to - from;
  const prevFrom = from - periodLength;
  const prevTo = from;
  const sP = pSql("s.", provider, machineId);
  const eP = pSql("", provider, machineId);
  const pa = pArg(provider, machineId);

  // Token/cost data (may be empty if no API usage tracking)
  const tokenData = d.prepare(`
    SELECT
      COALESCE(SUM(cost), 0) as total_cost,
      COALESCE(SUM(input_tokens), 0) as total_input_tokens,
      COALESCE(SUM(output_tokens), 0) as total_output_tokens
    FROM token_usage t
    JOIN analytics_sessions s ON s.id = t.session_id AND s.machine_id = t.machine_id
    WHERE s.started_at >= ? AND s.started_at < ?${sP}
  `).get(from, to, ...pa) as { total_cost: number; total_input_tokens: number; total_output_tokens: number };

  // Session count from sessions table directly (independent of token data)
  const sessionData = d.prepare(`
    SELECT COUNT(*) as session_count
    FROM analytics_sessions
    WHERE started_at >= ? AND started_at < ?${eP}
  `).get(from, to, ...pa) as { session_count: number };

  const prev = d.prepare(`
    SELECT COALESCE(SUM(cost), 0) as total_cost
    FROM token_usage t
    JOIN analytics_sessions s ON s.id = t.session_id AND s.machine_id = t.machine_id
    WHERE s.started_at >= ? AND s.started_at < ?${sP}
  `).get(prevFrom, prevTo, ...pa) as { total_cost: number };

  const costChangePct = prev.total_cost > 0
    ? ((tokenData.total_cost - prev.total_cost) / prev.total_cost) * 100
    : 0;

  const avgDuration = d.prepare(`
    SELECT COALESCE(AVG(COALESCE(ended_at, ?) - started_at), 0) as avg_ms
    FROM analytics_sessions
    WHERE started_at >= ? AND started_at < ?${eP}
  `).get(Date.now(), from, to, ...pa) as { avg_ms: number };

  // "Top" = the model that dominated the period: by cost when cost is tracked,
  // by token volume otherwise — both providers here run flat subscriptions, so
  // cost is usually 0 and tokens are the real signal.
  const topModel = d.prepare(`
    SELECT model,
           SUM(cost) as model_cost,
           SUM(input_tokens + output_tokens) as model_tokens
    FROM token_usage t
    JOIN analytics_sessions s ON s.id = t.session_id AND s.machine_id = t.machine_id
    WHERE s.started_at >= ? AND s.started_at < ?${sP}
    GROUP BY model ORDER BY model_cost DESC, model_tokens DESC LIMIT 1
  `).get(from, to, ...pa) as { model: string; model_cost: number; model_tokens: number } | undefined;

  const toolStats = d.prepare(`
    SELECT
      COUNT(CASE WHEN event_type = 'tool_call' THEN 1 END) as calls,
      COUNT(CASE WHEN event_type = 'tool_result' THEN 1 END) as results
    FROM analytics_events
    WHERE timestamp >= ? AND timestamp < ?${eP}
  `).get(from, to, ...pa) as { calls: number; results: number };

  const toolFailures = d.prepare(`
    SELECT COUNT(*) as failures
    FROM analytics_events
    WHERE event_type = 'tool_result' AND timestamp >= ? AND timestamp < ?${eP}
      AND (summary LIKE '%error%' OR summary LIKE '%fail%' OR summary LIKE '%Error%')
  `).get(from, to, ...pa) as { failures: number };

  const successRate = toolStats.calls > 0
    ? ((toolStats.calls - toolFailures.failures) / toolStats.calls) * 100
    : 100;

  // Share on the same axis the ranking used: cost share when cost exists,
  // token share otherwise.
  const totalTokens = tokenData.total_input_tokens + tokenData.total_output_tokens;
  const topModelPct = !topModel ? 0
    : tokenData.total_cost > 0 ? Math.round((topModel.model_cost / tokenData.total_cost) * 100)
    : totalTokens > 0 ? Math.round((topModel.model_tokens / totalTokens) * 100)
    : 0;

  return {
    total_cost: tokenData.total_cost,
    cost_change_pct: Math.round(costChangePct * 10) / 10,
    session_count: sessionData.session_count,
    avg_session_duration_ms: Math.round(avgDuration.avg_ms),
    total_input_tokens: tokenData.total_input_tokens,
    total_output_tokens: tokenData.total_output_tokens,
    top_model: topModel?.model || "N/A",
    top_model_pct: topModelPct,
    tool_call_count: toolStats.calls,
    tool_success_rate: Math.round(successRate * 10) / 10,
  };
}

export function getAnalyticsTrends(from: number, to: number, granularity: "hourly" | "daily", provider?: DbProvider, machineId?: string): import("@/types").TrendPoint[] {
  const d = getAnalyticsDb();
  const bucketExpr = granularity === "daily" ? "%Y-%m-%d" : "%Y-%m-%dT%H:00";
  const eP = pSql("", provider, machineId);
  const pa = pArg(provider, machineId);

  // Sessions counted from the sessions table directly — a day with sessions
  // must show even when no token/cost data was captured for it.
  const sessionRows = d.prepare(`
    SELECT strftime('${bucketExpr}', started_at / 1000, 'unixepoch', 'localtime') as date, COUNT(*) as n
    FROM analytics_sessions
    WHERE started_at >= ? AND started_at < ?${eP}
    GROUP BY date
  `).all(from, to, ...pa) as { date: string; n: number }[];

  const eventRows = d.prepare(`
    SELECT strftime('${bucketExpr}', timestamp / 1000, 'unixepoch', 'localtime') as date, COUNT(*) as n
    FROM analytics_events
    WHERE timestamp >= ? AND timestamp < ?${eP}
    GROUP BY date
  `).all(from, to, ...pa) as { date: string; n: number }[];

  // daily_usage has no provider column, so a provider-scoped request reads
  // token_usage live instead of the rollup. machine_id it does have, so a
  // machine-only scope still gets the cheap rollup path.
  const costRows = granularity !== "daily"
    ? []
    : provider
      ? providerCostRows(from, to, provider, machineId)
      : d.prepare(`
          SELECT date, SUM(cost) as cost, SUM(input_tokens + output_tokens) as tokens
          FROM daily_usage
          WHERE date >= ? AND date <= ?${mSql(machineId)}
          GROUP BY date
        `).all(localDateStr(from), localDateStr(to), ...pArg(undefined, machineId)) as { date: string; cost: number; tokens: number }[];

  const sessions = new Map(sessionRows.map(r => [r.date, r.n]));
  const events = new Map(eventRows.map(r => [r.date, r.n]));
  const costs = new Map(costRows.map(r => [r.date, r]));

  // Gap-fill every bucket in the range so sparse data doesn't collapse into a
  // single full-width bar. For open-ended ranges (from=0) start at the first
  // bucket that has data.
  const stepMs = granularity === "daily" ? 86400000 : 3600000;
  const allDates = [...sessions.keys(), ...events.keys(), ...costs.keys()].sort();
  const maxBuckets = granularity === "daily" ? 366 : 168;
  let start = new Date(Math.max(from, to - maxBuckets * stepMs));
  if (from === 0 && allDates.length > 0) {
    const firstMs = new Date(granularity === "daily" ? allDates[0] + "T00:00:00" : allDates[0]).getTime();
    start = new Date(Math.max(firstMs, start.getTime()));
  }
  if (granularity === "daily") start.setHours(0, 0, 0, 0);
  else start.setMinutes(0, 0, 0);

  const points: import("@/types").TrendPoint[] = [];
  const cursor = start;
  while (cursor.getTime() <= to && points.length <= maxBuckets) {
    const key = granularity === "daily"
      ? localDateStr(cursor.getTime())
      : `${localDateStr(cursor.getTime())}T${String(cursor.getHours()).padStart(2, "0")}:00`;
    const cost = costs.get(key);
    points.push({
      date: key,
      cost: cost?.cost || 0,
      tokens: cost?.tokens || 0,
      events: events.get(key) || 0,
      sessions: sessions.get(key) || 0,
    });
    if (granularity === "daily") cursor.setDate(cursor.getDate() + 1);
    else cursor.setHours(cursor.getHours() + 1);
  }

  return points;
}

export function getSessionAnalytics(from: number, to: number, sort = "started_at", order = "desc", limit = 20, offset = 0, provider?: DbProvider, machineId?: string): import("@/types").SessionAnalyticRow[] {
  const d = getAnalyticsDb();
  const validSorts: Record<string, string> = {
    started_at: "s.started_at",
    cost: "cost",
    duration: "duration_ms",
    tokens: "total_tokens",
  };
  const sortCol = validSorts[sort] || "s.started_at";
  const sortOrder = order === "asc" ? "ASC" : "DESC";

  return d.prepare(`
    SELECT
      s.id as session_id,
      s.machine_id,
      s.project,
      s.entrypoint,
      s.status,
      s.provider,
      (COALESCE(s.ended_at, ?) - s.started_at) as duration_ms,
      COALESCE(tu.total_tokens, 0) as total_tokens,
      COALESCE(tu.cost, 0) as cost,
      COALESCE(ec.tool_count, 0) as tool_count,
      s.started_at
    FROM analytics_sessions s
    LEFT JOIN (
      SELECT machine_id, session_id, SUM(input_tokens + output_tokens) AS total_tokens, SUM(cost) AS cost
      FROM token_usage GROUP BY machine_id, session_id
    ) tu ON tu.session_id = s.id AND tu.machine_id = s.machine_id
    LEFT JOIN (
      SELECT machine_id, session_id, COUNT(*) AS tool_count
      FROM analytics_events WHERE event_type = 'tool_call' GROUP BY machine_id, session_id
    ) ec ON ec.session_id = s.id AND ec.machine_id = s.machine_id
    WHERE s.started_at >= ? AND s.started_at < ?${pSql("s.", provider, machineId)}
    ORDER BY ${sortCol} ${sortOrder}
    LIMIT ? OFFSET ?
  `).all(Date.now(), from, to, ...pArg(provider, machineId), limit, offset) as import("@/types").SessionAnalyticRow[];
}

export function getToolAnalytics(from: number, to: number, provider?: DbProvider, machineId?: string): import("@/types").ToolAnalytics {
  const d = getAnalyticsDb();
  const eP = pSql("", provider, machineId);
  const pa = pArg(provider, machineId);

  const tools = d.prepare(`
    SELECT
      tool_name,
      COUNT(*) as call_count,
      COUNT(*) as success_count,
      0 as failure_count,
      100.0 as success_rate,
      0 as avg_duration_ms
    FROM analytics_events
    WHERE event_type = 'tool_call' AND tool_name IS NOT NULL
      AND timestamp >= ? AND timestamp < ?${eP}
    GROUP BY tool_name
    ORDER BY call_count DESC
  `).all(from, to, ...pa) as import("@/types").ToolAnalyticEntry[];

  // One grouped scan for failures (SQLite LIKE is already case-insensitive
  // for ASCII, so two patterns cover error/Error/FAIL/fail).
  const failureRows = d.prepare(`
    SELECT tool_name, COUNT(*) as cnt FROM analytics_events
    WHERE event_type = 'tool_result' AND tool_name IS NOT NULL
      AND timestamp >= ? AND timestamp < ?${eP}
      AND (summary LIKE '%error%' OR summary LIKE '%fail%')
    GROUP BY tool_name
  `).all(from, to, ...pa) as { tool_name: string; cnt: number }[];
  const failures = new Map(failureRows.map(r => [r.tool_name, r.cnt]));

  // One window-function pass for durations: pair each tool_result with the
  // NEAREST PRECEDING tool_call of the same (agent, tool) within 300s — a
  // running MAX over prior rows, so back-to-back results from parallel
  // same-tool calls all pair with the latest call instead of being dropped.
  // The old per-tool self-join was O(n²) per tool (6.1s at 58K events); this
  // is a single ordered scan (~80ms).
  const durationRows = d.prepare(`
    WITH seq AS (
      SELECT tool_name, event_type, timestamp,
        MAX(CASE WHEN event_type = 'tool_call' THEN timestamp END) OVER (
          PARTITION BY agent_id, tool_name ORDER BY timestamp
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS last_call_ts
      FROM analytics_events
      WHERE event_type IN ('tool_call','tool_result') AND tool_name IS NOT NULL
        AND timestamp >= ? AND timestamp < ?${eP}
    )
    SELECT tool_name, AVG(timestamp - last_call_ts) AS avg_ms
    FROM seq
    WHERE event_type = 'tool_result' AND last_call_ts IS NOT NULL
      AND timestamp - last_call_ts BETWEEN 0 AND 300000
    GROUP BY tool_name
  `).all(from, to, ...pa) as { tool_name: string; avg_ms: number | null }[];
  const durations = new Map(durationRows.map(r => [r.tool_name, r.avg_ms]));

  for (const tool of tools) {
    tool.failure_count = failures.get(tool.tool_name) ?? 0;
    tool.success_count = tool.call_count - tool.failure_count;
    tool.success_rate = tool.call_count > 0
      ? Math.round((tool.success_count / tool.call_count) * 1000) / 10
      : 100;
    tool.avg_duration_ms = Math.round(durations.get(tool.tool_name) ?? 0);
  }

  const timeline = d.prepare(`
    SELECT
      tool_name,
      timestamp,
      1 as success,
      0 as duration_ms
    FROM analytics_events
    WHERE event_type = 'tool_call' AND tool_name IS NOT NULL
      AND timestamp >= ? AND timestamp < ?${eP}
    ORDER BY timestamp DESC
    LIMIT 500
  `).all(from, to, ...pa) as import("@/types").ToolTimelinePoint[];

  return { tools, timeline: timeline.reverse() };
}

export function getFileAnalytics(from: number, to: number, provider?: DbProvider, machineId?: string): import("@/types").FileAnalytics {
  const d = getAnalyticsDb();

  const rows = d.prepare(`
    SELECT files_affected, tool_name
    FROM analytics_events
    WHERE files_affected IS NOT NULL AND files_affected != ''
      AND timestamp >= ? AND timestamp < ?${pSql("", provider, machineId)}
  `).all(from, to, ...pArg(provider, machineId)) as { files_affected: string; tool_name: string | null }[];

  const fileMap = new Map<string, { count: number; tools: Map<string, number> }>();

  for (const row of rows) {
    let files: string[];
    try { files = JSON.parse(row.files_affected); } catch { continue; }
    if (!Array.isArray(files)) continue;
    for (const f of files) {
      if (!f || typeof f !== "string") continue;
      const entry = fileMap.get(f) || { count: 0, tools: new Map() };
      entry.count++;
      if (row.tool_name) {
        entry.tools.set(row.tool_name, (entry.tools.get(row.tool_name) || 0) + 1);
      }
      fileMap.set(f, entry);
    }
  }

  const files: import("@/types").FileEntry[] = Array.from(fileMap.entries())
    .map(([filePath, data]) => {
      const parts = filePath.split("/");
      const fileName = parts.pop() || filePath;
      const directory = parts.join("/") || ".";
      return {
        file_path: filePath,
        directory,
        file_name: fileName,
        modification_count: data.count,
        tools_used: Array.from(data.tools.keys()),
        tool_breakdown: Object.fromEntries(data.tools),
      };
    })
    .sort((a, b) => b.modification_count - a.modification_count)
    .slice(0, 50);

  const dirMap = new Map<string, number>();
  for (const f of files) {
    dirMap.set(f.directory, (dirMap.get(f.directory) || 0) + f.modification_count);
  }
  const directories = Array.from(dirMap.entries())
    .map(([directory, total_modifications]) => ({ directory, total_modifications }))
    .sort((a, b) => b.total_modifications - a.total_modifications);

  return { files, directories };
}

export function getModelAnalytics(from: number, to: number, provider?: DbProvider, machineId?: string): import("@/types").ModelAnalytics {
  const d = getAnalyticsDb();

  const models = d.prepare(`
    SELECT
      t.model,
      SUM(t.cost) as cost,
      SUM(t.input_tokens) as input_tokens,
      SUM(t.output_tokens) as output_tokens,
      SUM(t.cache_read_tokens) as cache_read_tokens,
      SUM(t.cache_write_tokens) as cache_write_tokens
    FROM token_usage t
    JOIN analytics_sessions s ON s.id = t.session_id AND s.machine_id = t.machine_id
    WHERE s.started_at >= ? AND s.started_at < ?${pSql("s.", provider, machineId)}
    GROUP BY t.model
    ORDER BY cost DESC
  `).all(from, to, ...pArg(provider, machineId)) as import("@/types").ModelEntry[];

  // Same daily_usage limitation as getAnalyticsTrends: no provider column, so a
  // scoped request bucket-sums token_usage live instead.
  const trend = provider
    ? d.prepare(`
        SELECT
          strftime('%Y-%m-%d', s.started_at / 1000, 'unixepoch', 'localtime') as date,
          t.model,
          SUM(t.cost) as cost,
          SUM(t.input_tokens + t.output_tokens) as tokens
        FROM token_usage t
        JOIN analytics_sessions s ON s.id = t.session_id AND s.machine_id = t.machine_id
        WHERE s.started_at >= ? AND s.started_at < ?${pSql("s.", provider, machineId)}
        GROUP BY date, t.model
        ORDER BY date ASC
      `).all(from, to, ...pArg(provider, machineId)) as import("@/types").ModelTrendPoint[]
    : d.prepare(`
        SELECT date, model, SUM(cost) as cost, SUM(input_tokens + output_tokens) as tokens
        FROM daily_usage
        WHERE date >= ? AND date <= ?${mSql(machineId)}
        GROUP BY date, model
        ORDER BY date ASC
      `).all(localDateStr(from), localDateStr(to), ...pArg(undefined, machineId)) as import("@/types").ModelTrendPoint[];

  return { models, trend };
}

// Tool names with one unambiguous intent, across BOTH providers (Claude's
// dedicated tools + Codex's web_search / apply_patch). Codex's `exec` fits
// neither bucket by name — it's a shell that both reads and writes — so exec
// calls are classified per-command by verb (see classifyCommand) in
// getUsageInsights instead.
const EXPLORE_TOOLS = "('Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'web_search')";
const MODIFY_TOOLS = "('Edit', 'Write', 'NotebookEdit', 'apply_patch')";

export function getUsageInsights(from: number, to: number, provider?: DbProvider, machineId?: string): import("@/types").UsageInsights {
  const d = getAnalyticsDb();
  const eP = pSql("", provider, machineId);
  const aeP = pSql("ae.", provider, machineId);
  const sP = pSql("s.", provider, machineId);
  const pa = pArg(provider, machineId);

  const heatmap = d.prepare(`
    SELECT
      CAST(strftime('%w', timestamp / 1000, 'unixepoch', 'localtime') AS INTEGER) as dow,
      CAST(strftime('%H', timestamp / 1000, 'unixepoch', 'localtime') AS INTEGER) as hour,
      COUNT(*) as events
    FROM analytics_events
    WHERE timestamp >= ? AND timestamp < ?${eP}
    GROUP BY dow, hour
  `).all(from, to, ...pa) as import("@/types").HeatmapCell[];

  const projects = d.prepare(`
    SELECT
      s.project,
      COUNT(DISTINCT s.machine_id || '|' || s.id) as sessions,
      COUNT(ae.id) as events,
      SUM(CASE WHEN ae.event_type = 'tool_call' THEN 1 ELSE 0 END) as tool_calls,
      COUNT(DISTINCT strftime('%Y-%m-%d', ae.timestamp / 1000, 'unixepoch', 'localtime')) as active_days,
      MAX(s.updated_at) as last_active
    FROM analytics_sessions s
    LEFT JOIN analytics_events ae ON ae.session_id = s.id AND ae.machine_id = s.machine_id AND ae.timestamp >= ? AND ae.timestamp < ?${aeP}
    WHERE s.started_at >= ? AND s.started_at < ?${sP}
    GROUP BY s.project
    ORDER BY events DESC
    LIMIT 12
  `).all(from, to, ...pa, from, to, ...pa) as import("@/types").ProjectUsage[];

  const dayRows = d.prepare(`
    SELECT strftime('%Y-%m-%d', timestamp / 1000, 'unixepoch', 'localtime') as date, COUNT(*) as events
    FROM analytics_events
    WHERE timestamp >= ? AND timestamp < ?${eP}
    GROUP BY date
    ORDER BY events DESC
  `).all(from, to, ...pa) as { date: string; events: number }[];

  const peakHourRow = d.prepare(`
    SELECT CAST(strftime('%H', timestamp / 1000, 'unixepoch', 'localtime') AS INTEGER) as hour, COUNT(*) as events
    FROM analytics_events
    WHERE timestamp >= ? AND timestamp < ?${eP}
    GROUP BY hour
    ORDER BY events DESC
    LIMIT 1
  `).get(from, to, ...pa) as { hour: number; events: number } | undefined;

  // Sessions that never received a SessionEnd hook have ended_at NULL — clamp
  // their duration to the last observed event instead of "still running"
  const sessionAgg = d.prepare(`
    SELECT
      COUNT(*) as n,
      COALESCE(MAX(
        COALESCE(
          s.ended_at,
          (SELECT MAX(ae.timestamp) FROM analytics_events ae WHERE ae.session_id = s.id AND ae.machine_id = s.machine_id),
          s.started_at
        ) - s.started_at
      ), 0) as longest_ms
    FROM analytics_sessions s
    WHERE s.started_at >= ? AND s.started_at < ?${sP}
  `).get(from, to, ...pa) as { n: number; longest_ms: number };

  const eventCount = d.prepare(
    `SELECT COUNT(*) as n FROM analytics_events WHERE timestamp >= ? AND timestamp < ?${eP}`
  ).get(from, to, ...pa) as { n: number };

  const toolMix = d.prepare(`
    SELECT
      SUM(CASE WHEN tool_name IN ${EXPLORE_TOOLS} THEN 1 ELSE 0 END) as explore_calls,
      SUM(CASE WHEN tool_name IN ${MODIFY_TOOLS} THEN 1 ELSE 0 END) as modify_calls
    FROM analytics_events
    WHERE event_type = 'tool_call' AND timestamp >= ? AND timestamp < ?${eP}
  `).get(from, to, ...pa) as { explore_calls: number | null; modify_calls: number | null };

  // Codex `exec` is a shell that both reads and writes, so bucketing it by
  // tool name would be a lie. Classify each call by its command verb instead;
  // unrecognised verbs (node, npm, docker …) deliberately count as neither.
  // substr keeps the scan light — the verb lives in the first bytes of the
  // stored exec_command input.
  let execExplore = 0;
  let execModify = 0;
  const execHeads = d.prepare(`
    SELECT substr(content, 1, 300) as head
    FROM analytics_events
    WHERE event_type = 'tool_call' AND tool_name = 'exec' AND content IS NOT NULL
      AND timestamp >= ? AND timestamp < ?${eP}
  `).all(from, to, ...pa) as { head: string }[];
  for (const row of execHeads) {
    const cmd = extractExecCommand(row.head);
    const cls = cmd ? classifyCommand(cmd) : null;
    if (cls === "explore") execExplore++;
    else if (cls === "modify") execModify++;
  }

  const topTool = d.prepare(`
    SELECT tool_name, COUNT(*) as n
    FROM analytics_events
    WHERE event_type = 'tool_call' AND tool_name IS NOT NULL AND timestamp >= ? AND timestamp < ?${eP}
    GROUP BY tool_name ORDER BY n DESC LIMIT 1
  `).get(from, to, ...pa) as { tool_name: string; n: number } | undefined;

  // Streak: consecutive local days with activity, counting back from today
  // (independent of the selected range so it reads as "as of now")
  const recentDays = d.prepare(`
    SELECT DISTINCT strftime('%Y-%m-%d', timestamp / 1000, 'unixepoch', 'localtime') as date
    FROM analytics_events
    WHERE timestamp >= ?${eP}
  `).all(Date.now() - 60 * 86400000, ...pa) as { date: string }[];
  const daySet = new Set(recentDays.map(r => r.date));
  let streak = 0;
  const cursor = new Date();
  // A day without activity yet (early morning) shouldn't zero the streak
  if (!daySet.has(localDateStr(cursor.getTime()))) cursor.setDate(cursor.getDate() - 1);
  while (daySet.has(localDateStr(cursor.getTime()))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }

  const effectiveFrom = from > 0
    ? from
    : (dayRows.length > 0
        ? Math.min(...dayRows.map(r => new Date(r.date + "T00:00:00").getTime()))
        : to);
  const totalDays = Math.max(1, Math.ceil((to - effectiveFrom) / 86400000));

  return {
    heatmap,
    projects,
    stats: {
      active_days: dayRows.length,
      total_days: totalDays,
      current_streak: streak,
      busiest_day: dayRows.length > 0 ? { date: dayRows[0].date, events: dayRows[0].events } : null,
      peak_hour: peakHourRow ?? null,
      longest_session_ms: sessionAgg.longest_ms,
      avg_events_per_session: sessionAgg.n > 0 ? Math.round(eventCount.n / sessionAgg.n) : 0,
      explore_calls: (toolMix.explore_calls || 0) + execExplore,
      modify_calls: (toolMix.modify_calls || 0) + execModify,
      top_tool: topTool?.tool_name ?? null,
    },
  };
}
