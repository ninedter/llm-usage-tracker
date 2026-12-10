import type Database from "better-sqlite3";

const CREATE_TELEMETRY_TABLES = `
CREATE TABLE IF NOT EXISTS model_calls (
  machine_id          TEXT NOT NULL DEFAULT 'local',
  provider            TEXT NOT NULL,
  call_id             TEXT NOT NULL,
  session_id          TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  turn_id             TEXT,
  granularity         TEXT NOT NULL DEFAULT 'call',   -- 'call' | 'turn' (Grok)
  model               TEXT NOT NULL,
  started_at          INTEGER,
  ended_at            INTEGER NOT NULL,
  latency_ms          INTEGER,
  latency_source      TEXT,                           -- 'api_request' | 'turn_api_duration' | 'hook' | NULL
  input_tokens        INTEGER NOT NULL DEFAULT 0,     -- fresh input only, cache excluded (Codex: input - cached)
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_1h_tokens INTEGER,                      -- subset of cache_write_tokens written with 1-hour TTL (Claude); NULL = not reported
  reasoning_tokens    INTEGER NOT NULL DEFAULT 0,     -- subset of output_tokens, never added on top (see Token convention)
  usage_quality       TEXT NOT NULL DEFAULT 'exact',  -- 'exact' | 'delta' | 'none'
  request_count       INTEGER,                        -- API requests this row covers (Grok turn: modelCalls); NULL = 1
  model_usage         TEXT,                           -- JSON {model: {input,output,cache_read,cache_write,reasoning}} when one row spans several models (Grok mixed turns); NULL otherwise
  stop_reason         TEXT,
  skill               TEXT,                           -- only from this call's own row
  attribution_plugin  TEXT,                           -- Claude attributionPlugin, only from this call's own row
  service_tier        TEXT,                           -- as reported (Claude usage.service_tier); NULL = not reported
  speed               TEXT,                           -- as reported (Claude usage.speed, e.g. fast mode); NULL = not reported
  context_tokens      INTEGER,
  context_window      INTEGER,
  preview             TEXT,                           -- masked reply preview, ≤ 2000 chars
  source_ref          TEXT,                           -- JSON SourceRef
  origin              TEXT NOT NULL DEFAULT 'live',   -- 'live' | 'backfill'
  previews_cleared_at INTEGER,
  row_hash            TEXT NOT NULL,
  updated_at          INTEGER NOT NULL,
  sync_seq            INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, provider, call_id)
);
CREATE TABLE IF NOT EXISTS tool_steps (
  machine_id          TEXT NOT NULL DEFAULT 'local',
  provider            TEXT NOT NULL,
  step_id             TEXT NOT NULL,
  session_id          TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  call_id             TEXT,
  turn_id             TEXT,
  tool_name           TEXT NOT NULL,
  mcp_server          TEXT,
  skill               TEXT,                           -- the skill a Skill tool call loaded
  child_agent_id      TEXT,                           -- agent launched by this step
  started_at          INTEGER,
  ended_at            INTEGER,
  duration_ms         INTEGER,
  duration_source     TEXT,                           -- 'timestamps' | 'native' | 'hook' | NULL
  outcome             TEXT NOT NULL DEFAULT 'unknown',-- 'ok' | 'error' | 'cancelled' | 'running' | 'unknown'
  exit_code           INTEGER,
  input_preview       TEXT,
  result_preview      TEXT,
  input_bytes         INTEGER,
  result_bytes        INTEGER,
  files_affected      TEXT,                           -- JSON string[]
  source_ref          TEXT,
  origin              TEXT NOT NULL DEFAULT 'live',
  previews_cleared_at INTEGER,
  row_hash            TEXT NOT NULL,
  updated_at          INTEGER NOT NULL,
  sync_seq            INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, provider, step_id)
);
CREATE TABLE IF NOT EXISTS turns (
  machine_id          TEXT NOT NULL DEFAULT 'local',
  provider            TEXT NOT NULL,
  turn_id             TEXT NOT NULL,
  session_id          TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  started_at          INTEGER NOT NULL,
  ended_at            INTEGER,
  duration_ms         INTEGER,
  ttft_ms             INTEGER,
  outcome             TEXT NOT NULL DEFAULT 'running',-- 'running' | 'completed' | 'aborted' | 'error'
  compact_pre_tokens  INTEGER,
  compact_post_tokens INTEGER,
  hook_ms             INTEGER,                        -- all hooks in the turn
  tracker_hook_ms     INTEGER,                        -- our own hook only
  origin              TEXT NOT NULL DEFAULT 'live',
  row_hash            TEXT NOT NULL,
  updated_at          INTEGER NOT NULL,
  sync_seq            INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, provider, turn_id)
);
CREATE TABLE IF NOT EXISTS quota_samples (
  machine_id   TEXT NOT NULL DEFAULT 'local',          -- the observer
  provider     TEXT NOT NULL,
  account_key  TEXT NOT NULL DEFAULT 'default',
  window_key   TEXT NOT NULL,                          -- see Window keys
  used_percent REAL NOT NULL,                          -- 0–100, "used" (Antigravity remaining is inverted)
  resets_at    INTEGER,
  observed_at  INTEGER NOT NULL,                       -- the reading's own time
  source       TEXT NOT NULL,                          -- 'poll' | 'heartbeat' | 'rollout' | 'file'
  thread_id    TEXT,                                   -- Codex thread that carried the reading
  sync_seq     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, provider, account_key, window_key, observed_at)
);
CREATE TABLE IF NOT EXISTS model_prices (               -- hub setting, never synced; plan 6 owns contents
  model_pattern        TEXT PRIMARY KEY,                -- exact model id, or prefix ending in '*'
  input_per_mtok       REAL NOT NULL,
  output_per_mtok      REAL NOT NULL,
  cache_read_per_mtok  REAL NOT NULL,
  cache_write_per_mtok REAL NOT NULL,
  reasoning_per_mtok   REAL,                            -- NULL = priced as output
  source               TEXT NOT NULL,
  as_of                TEXT NOT NULL,                   -- YYYY-MM-DD
  updated_at           INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_deletions (            -- tombstones; synced
  machine_id  TEXT NOT NULL DEFAULT 'local',
  table_name  TEXT NOT NULL,                             -- 'token_usage' | 'model_calls' | 'tool_steps' | 'turns'
  row_key     TEXT NOT NULL,                             -- JSON array of the table's key columns, machine_id excluded, in PK order
  deleted_at  INTEGER NOT NULL,
  sync_seq    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, table_name, row_key)
);
CREATE TABLE IF NOT EXISTS file_ingest (                 -- local only, never synced
  provider     TEXT NOT NULL,
  file_path    TEXT NOT NULL,
  byte_offset  INTEGER NOT NULL DEFAULT 0,
  file_size    INTEGER NOT NULL DEFAULT 0,
  mtime_ms     INTEGER NOT NULL DEFAULT 0,
  state        TEXT,                                    -- JSON parser carry-over owned by the parser
  last_seen_at INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active',          -- 'active' | 'done' | 'missing'
  PRIMARY KEY (provider, file_path)
);
`;

const MODEL_CALL_COLUMNS = {
  request_count: "INTEGER",
  model_usage: "TEXT",
  cache_write_1h_tokens: "INTEGER",
  attribution_plugin: "TEXT",
  service_tier: "TEXT",
  speed: "TEXT",
};

const AGENT_LINK_COLUMNS = [
  "launch_method",
  "link_quality",
  "link_parent_session_id",
  "link_parent_agent_id",
  "transcript_agent_id",
  "herdr_terminal",
  "model",
  "kind",
];

function tableColumns(d: Database.Database, table: string): string[] {
  return d.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid").pluck().all(table) as string[];
}

export function hasColumn(d: Database.Database, table: string, column: string): boolean {
  return tableColumns(d, table).includes(column);
}

export function migrateTelemetryStorage(d: Database.Database): void {
  d.transaction(() => {
    d.exec(CREATE_TELEMETRY_TABLES);

    for (const [column, type] of Object.entries(MODEL_CALL_COLUMNS)) {
      if (!hasColumn(d, "model_calls", column)) {
        d.exec(`ALTER TABLE model_calls ADD COLUMN ${column} ${type}`);
      }
    }
    for (const column of AGENT_LINK_COLUMNS) {
      if (!hasColumn(d, "agents", column)) {
        d.exec(`ALTER TABLE agents ADD COLUMN ${column} TEXT`);
      }
    }

    d.exec(`
      CREATE INDEX IF NOT EXISTS idx_model_calls_origin_sync ON model_calls(machine_id, origin, sync_seq);
      CREATE INDEX IF NOT EXISTS idx_tool_steps_origin_sync ON tool_steps(machine_id, origin, sync_seq);
      CREATE INDEX IF NOT EXISTS idx_turns_origin_sync ON turns(machine_id, origin, sync_seq);
      CREATE INDEX IF NOT EXISTS idx_model_calls_machine_session ON model_calls(machine_id, session_id);
      CREATE INDEX IF NOT EXISTS idx_model_calls_ended_at ON model_calls(ended_at);
      CREATE INDEX IF NOT EXISTS idx_model_calls_agent_id ON model_calls(agent_id);
      CREATE INDEX IF NOT EXISTS idx_tool_steps_machine_session ON tool_steps(machine_id, session_id);
      CREATE INDEX IF NOT EXISTS idx_tool_steps_call_id ON tool_steps(call_id);
      CREATE INDEX IF NOT EXISTS idx_tool_steps_child ON tool_steps(machine_id, child_agent_id) WHERE child_agent_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_turns_machine_session ON turns(machine_id, session_id);
      CREATE INDEX IF NOT EXISTS idx_quota_samples_series ON quota_samples(provider, account_key, window_key, observed_at);
    `);

    for (const table of ["model_calls", "tool_steps", "turns", "token_usage", "quota_samples", "sync_deletions"]) {
      const conditions = ["NEW.sync_seq = OLD.sync_seq"];
      if (table === "model_calls" || table === "tool_steps") {
        conditions.push("NEW.previews_cleared_at IS OLD.previews_cleared_at");
      }
      if (table !== "quota_samples" && table !== "sync_deletions") {
        // An identical row with a new version still wins over older updates and
        // tombstones, but needs no new sync sequence. Compare nullable content
        // after all ALTERs so every stored field participates.
        const sameContent = tableColumns(d, table)
          .filter(column => column !== "sync_seq" && column !== "updated_at")
          .map(column => {
            const identifier = `"${column.replaceAll('"', '""')}"`;
            return `NEW.${identifier} IS OLD.${identifier}`;
          });
        conditions.push(`NOT (NEW.updated_at IS NOT OLD.updated_at
          AND NEW.rowid IS OLD.rowid
          AND ${sameContent.join("\n          AND ")})`);
      }

      d.exec(`
        CREATE INDEX IF NOT EXISTS idx_${table}_sync ON ${table}(machine_id, sync_seq);
        CREATE TRIGGER IF NOT EXISTS ${table}_sync_ins AFTER INSERT ON ${table}
        BEGIN
          UPDATE sync_counter SET seq = seq + 1 WHERE id = 1;
          UPDATE ${table} SET sync_seq = (SELECT seq FROM sync_counter WHERE id = 1) WHERE rowid = NEW.rowid;
        END;
        DROP TRIGGER IF EXISTS ${table}_sync_upd;
        CREATE TRIGGER ${table}_sync_upd AFTER UPDATE ON ${table}
        WHEN ${conditions.join("\n          AND ")}
        BEGIN
          UPDATE sync_counter SET seq = seq + 1 WHERE id = 1;
          UPDATE ${table} SET sync_seq = (SELECT seq FROM sync_counter WHERE id = 1) WHERE rowid = NEW.rowid;
        END;
      `);
    }
  }).immediate();
}
