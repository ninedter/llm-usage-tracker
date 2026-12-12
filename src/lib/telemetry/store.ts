import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { getDb, getSessionTokenUsage, setSetting, upsertTokenUsage } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { grokHookSessionIds } from "@/lib/monitor/grok-live";
import { broadcastEvent } from "@/lib/ws";
import type { AgentLink, AgentRecord, DbProvider, FileIngestRow, ModelCallRow, QuotaSampleRow, ToolStepRow, TurnRow } from "@/types";
import { deletionKeyColumns, encodeDeletionKey, type DeletionTable } from "./deletion-key";

type RecordRow = ModelCallRow | ToolStepRow | TurnRow;
type ContentColumn<R> = Exclude<keyof R & string, "origin" | "updated_at">;
type WriteOutcome = "written" | "version_only" | "stale" | "unchanged";

const statements = new WeakMap<Database.Database, Map<string, Database.Statement>>();

function prepare(db: Database.Database, sql: string) {
  let cache = statements.get(db);
  if (!cache) {
    cache = new Map();
    statements.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}

function capPreview(text: string): string {
  if (text.length <= 2000) return text;
  let end = 0;
  let count = 0;
  for (const char of text) {
    end += char.length;
    if (++count === 2000) break;
  }
  return text.slice(0, end);
}

export const PREVIEW_MAX_AGE_MS = 30 * 86_400_000;

function contentHash(values: readonly unknown[]): string {
  return createHash("sha1").update(JSON.stringify(values)).digest("hex");
}

interface LiveNote {
  machineId: string;
  sessions: Set<string>;
  confirm: () => boolean;
}

const liveNotes = new Map<string, LiveNote>();
let liveFlushScheduled = false;

function rememberLive(key: string, machineId: string, sessions: readonly string[], confirm: () => boolean) {
  const existing = liveNotes.get(key);
  if (existing) {
    for (const sessionId of sessions) if (sessionId) existing.sessions.add(sessionId);
    existing.confirm = confirm;
  } else {
    const set = new Set<string>();
    for (const sessionId of sessions) if (sessionId) set.add(sessionId);
    liveNotes.set(key, { machineId, sessions: set, confirm });
  }
  if (liveFlushScheduled) return;
  liveFlushScheduled = true;
  queueMicrotask(flushLiveNotes);
}

function flushLiveNotes() {
  let database: Database.Database;
  try {
    database = getDb();
    if (!database.open) throw new Error("closed");
  } catch {
    liveFlushScheduled = false;
    liveNotes.clear();
    return;
  }
  if (database.inTransaction) {
    queueMicrotask(flushLiveNotes);
    return;
  }
  liveFlushScheduled = false;
  const notes = [...liveNotes.values()];
  liveNotes.clear();
  const byMachine = new Map<string, Set<string>>();
  for (const note of notes) {
    let committed = false;
    try { committed = note.confirm(); } catch { committed = false; }
    if (!committed) continue;
    const sessions = byMachine.get(note.machineId) ?? new Set<string>();
    for (const sessionId of note.sessions) sessions.add(sessionId);
    byMachine.set(note.machineId, sessions);
  }
  for (const [machine_id, sessions] of byMachine) {
    if (sessions.size === 0) continue;
    broadcastEvent({ type: "telemetry_updated", data: { machine_id, session_ids: [...sessions].sort() } });
  }
}

function noteLiveRow(
  table: string, idColumn: string, machineId: string, provider: string, id: string, sessionId: string, hash: string,
) {
  rememberLive(`row\0${table}\0${machineId}\0${provider}\0${id}`, machineId, [sessionId], () => {
    const found = prepare(getDb(),
      `SELECT row_hash FROM ${table} WHERE machine_id = ? AND provider = ? AND ${idColumn} = ?`,
    ).get(machineId, provider, id) as { row_hash: string } | undefined;
    return found?.row_hash === hash;
  });
}

function noteLiveRemoval(
  table: string, idColumn: string, machineId: string, provider: string, id: string, sessionId: string,
) {
  rememberLive(`row\0${table}\0${machineId}\0${provider}\0${id}`, machineId, [sessionId], () => {
    const found = prepare(getDb(),
      `SELECT 1 AS present FROM ${table} WHERE machine_id = ? AND provider = ? AND ${idColumn} = ?`,
    ).get(machineId, provider, id);
    return found === undefined;
  });
}

function agentSessions(machineId: string, agent: {
  session_id: string;
  parent_agent_id?: string | null;
  link_parent_session_id?: string | null;
  link_parent_agent_id?: string | null;
}): string[] {
  const sessions = new Set<string>();
  if (agent.session_id) sessions.add(agent.session_id);
  if (agent.link_parent_session_id) sessions.add(agent.link_parent_session_id);
  for (const parentId of [agent.parent_agent_id, agent.link_parent_agent_id]) {
    if (!parentId) continue;
    const parent = prepare(getDb(), "SELECT session_id FROM agents WHERE machine_id = ? AND id = ?")
      .get(machineId, parentId) as { session_id: string } | undefined;
    if (parent?.session_id) sessions.add(parent.session_id);
  }
  return [...sessions];
}

function noteAgent(machineId: string, agentId: string, sessions: readonly string[], confirm: () => boolean) {
  rememberLive(`agent\0${machineId}\0${agentId}`, machineId, sessions, confirm);
}

// Columns follow the canonical DDL order even on databases upgraded via ALTER TABLE.
function recordTable<R extends RecordRow>(
  table: string, id: ContentColumn<R>, fields: readonly ContentColumn<R>[],
  previews: readonly ContentColumn<R>[], ageSql = "NULL",
) {
  const keys = ["machine_id", "provider", id];
  const content = ["machine_id", "provider", id, ...fields];
  const projection = ["provider", id, ...fields, "origin", "updated_at"].join(", ");
  const columns = [...content, "origin", "updated_at", "row_hash"];
  if (previews.length) columns.push("previews_cleared_at");
  const whereKey = keys.map(key => `${key} = ?`).join(" AND ");
  const clearance = previews.length ? "previews_cleared_at" : "NULL AS previews_cleared_at";
  const lookupSql = `SELECT rowid, row_hash, updated_at, ${ageSql} AS preview_time, ${clearance} FROM ${table} WHERE ${whereKey}`;
  const versionSql = `UPDATE ${table} SET updated_at = ? WHERE ${whereKey}`;
  const assignments = [...fields, "updated_at", "row_hash"].map(name => `${name} = excluded.${name}`);
  assignments.push(`origin = CASE WHEN ${table}.origin = 'live' THEN 'live' ELSE excluded.origin END`);
  const upsertSql = `
    INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
    ON CONFLICT (${keys.join(", ")}) DO UPDATE SET ${assignments.join(", ")}
    WHERE ${table}.row_hash IS NOT excluded.row_hash`;

  type StoredRow = R & { rowid: number; machine_id: string };
  function contentValues(row: R, machineId: string, cleared: boolean) {
    return [machineId, row.provider, row[id], ...fields.map(field => {
      const value = row[field];
      if (!previews.includes(field)) return value;
      if (cleared) return null;
      return typeof value === "string" ? capPreview(value) : value;
    })];
  }

  const nullPreviews = previews.map(column => `${column} = NULL`);
  const clearSql = `UPDATE ${table} SET ${[...nullPreviews, "previews_cleared_at = ?", "row_hash = ?"].join(", ")}
    WHERE rowid = ?`;
  function clearRow(db: Database.Database, stored: StoredRow, nowMs: number) {
    const hash = contentHash(contentValues(stored, stored.machine_id, true));
    prepare(db, clearSql).run(nowMs, hash, stored.rowid);
    return hash;
  }

  function clearExpired(db: Database.Database, nowMs: number, cutoff: number): number {
    const page = prepare(db, `SELECT rowid, * FROM ${table}
      WHERE rowid > ? AND previews_cleared_at IS NULL AND ${ageSql} < ? ORDER BY rowid LIMIT 500`);
    let after = 0;
    let count = 0;
    for (;;) {
      const rows = page.all(after, cutoff) as StoredRow[];
      if (!rows.length) return count;
      for (const row of rows) clearRow(db, row, nowMs);
      count += rows.length;
      after = rows[rows.length - 1].rowid;
    }
  }

  function write(row: R, machineId: string, inbound: boolean): WriteOutcome {
    const db = getDb();
    return db.transaction((): WriteOutcome => {
      const key = [machineId, row.provider, row[id]];
      const previous = prepare(db, lookupSql).get(...key) as {
        rowid: number; preview_time: number | null; updated_at: number; row_hash: string; previews_cleared_at: number | null;
      } | undefined;
      if (inbound && previous && row.updated_at < previous.updated_at) return "stale";

      const nowMs = Date.now();
      const cutoff = nowMs - PREVIEW_MAX_AGE_MS;
      const incomingExpired = previews.length > 0 && (row.ended_at ?? row.started_at ?? row.updated_at) < cutoff;
      let clearedAt = previous?.previews_cleared_at ?? (incomingExpired ? nowMs : null);
      if (previous && previous.previews_cleared_at === null && previous.preview_time !== null &&
          (previous.preview_time < cutoff || incomingExpired)) {
        // Only changing the marker suppresses the sync trigger. Apply real edits afterward.
        const stored = prepare(db, `SELECT rowid, * FROM ${table} WHERE rowid = ?`).get(previous.rowid) as StoredRow;
        previous.row_hash = clearRow(db, stored, nowMs);
        clearedAt = nowMs;
      }

      const values = contentValues(row, machineId, clearedAt !== null);
      const hash = contentHash(values);
      if (hash === previous?.row_hash) {
        if (inbound && row.updated_at > previous.updated_at) {
          prepare(db, versionSql).run(row.updated_at, ...key);
          return "version_only";
        }
        return "unchanged";
      }
      prepare(db, upsertSql).run(...values, row.origin, row.updated_at, hash, ...(previews.length ? [clearedAt] : []));
      if (!inbound && row.origin === "live") {
        noteLiveRow(table, id, machineId, row.provider, String(row[id]), row.session_id, hash);
      }
      return "written";
    }).immediate();
  }

  return {
    clearExpired,
    projection,
    upsert: (row: R, machineId = LOCAL_MACHINE_ID): boolean => write(row, machineId, false) === "written",
    applyInbound: (row: R, machineId: string): WriteOutcome => write(row, machineId, true),
  };
}

const calls = recordTable<ModelCallRow>("model_calls", "call_id", [
  "session_id", "agent_id", "turn_id", "granularity", "model", "started_at", "ended_at",
  "latency_ms", "latency_source", "input_tokens", "output_tokens", "cache_read_tokens",
  "cache_write_tokens", "cache_write_1h_tokens", "reasoning_tokens", "usage_quality",
  "request_count", "model_usage", "stop_reason", "skill", "attribution_plugin", "service_tier",
  "speed", "context_tokens", "context_window", "preview", "source_ref",
], ["preview"], "ended_at");

const steps = recordTable<ToolStepRow>("tool_steps", "step_id", [
  "session_id", "agent_id", "call_id", "turn_id", "tool_name", "mcp_server", "skill",
  "child_agent_id", "started_at", "ended_at", "duration_ms", "duration_source", "outcome",
  "exit_code", "input_preview", "result_preview", "input_bytes", "result_bytes",
  "files_affected", "source_ref",
], ["input_preview", "result_preview"], "COALESCE(ended_at, started_at, updated_at)");

const turns = recordTable<TurnRow>("turns", "turn_id", [
  "session_id", "agent_id", "started_at", "ended_at", "duration_ms", "ttft_ms", "outcome",
  "compact_pre_tokens", "compact_post_tokens", "hook_ms", "tracker_hook_ms",
], []);

export const clearExpiredCallPreviews = calls.clearExpired;
export const clearExpiredStepPreviews = steps.clearExpired;

export const upsertModelCall = calls.upsert;
export const upsertToolStep = steps.upsert;
export const upsertTurn = turns.upsert;
export const applyInboundModelCall = calls.applyInbound;
export const applyInboundToolStep = steps.applyInbound;
export const applyInboundTurn = turns.applyInbound;

// The outbox and session reads use the same public row shape.
export const recordProjections = {
  model_calls: calls.projection, tool_steps: steps.projection, turns: turns.projection,
} as const;

function resetMinute(resetsAt: number | null): number | null {
  return resetsAt === null ? null : Math.round(resetsAt / 60_000);
}

export function recordQuotaSample(
  s: QuotaSampleRow, opts?: { heartbeatMs?: number }, machineId = LOCAL_MACHINE_ID,
): boolean {
  const db = getDb();
  return db.transaction(() => {
    const predecessor = prepare(db, `
      SELECT used_percent, resets_at, observed_at FROM quota_samples
      WHERE provider = @provider AND account_key = @account_key AND window_key = @window_key
        AND observed_at <= @observed_at
      ORDER BY observed_at DESC, machine_id ASC LIMIT 1
    `).get(s) as Pick<QuotaSampleRow, "used_percent" | "resets_at" | "observed_at"> | undefined;

    let source = s.source;
    if (predecessor && predecessor.used_percent === s.used_percent && resetMinute(predecessor.resets_at) === resetMinute(s.resets_at)) {
      const heartbeatMs = opts?.heartbeatMs;
      const isHeartbeat = s.source === "poll" && (s.provider === "anthropic" || s.provider === "openai") &&
        heartbeatMs !== undefined && s.observed_at - predecessor.observed_at > heartbeatMs;
      if (!isHeartbeat) return false;
      source = "heartbeat";
    }

    return prepare(db, `
      INSERT INTO quota_samples (machine_id, provider, account_key, window_key, used_percent,
        resets_at, observed_at, source, thread_id)
      VALUES (@machineId, @provider, @account_key, @window_key, @used_percent,
        @resets_at, @observed_at, @source, @thread_id)
      ON CONFLICT (machine_id, provider, account_key, window_key, observed_at) DO NOTHING
    `).run({ ...s, machineId, source }).changes > 0;
  }).immediate();
}

function deleteTargetSql(table: DeletionTable): string {
  const [first, second] = deletionKeyColumns[table];
  return `DELETE FROM ${table} WHERE machine_id = ? AND ${first} = ? AND ${second} = ?`;
}

const insertTombstone = `INSERT INTO sync_deletions (machine_id, table_name, row_key, deleted_at)
  VALUES (?, ?, ?, ?) ON CONFLICT (machine_id, table_name, row_key) DO UPDATE SET`;

export function deleteSyncedRows(table: DeletionTable, keys: unknown[][], machineId = LOCAL_MACHINE_ID): number {
  if (!keys.length) return 0;
  const needsRoster = machineId === LOCAL_MACHINE_ID &&
    (table === "token_usage" || keys.some(key => key?.[0] === "anthropic"));
  const hookSessions = needsRoster ? new Set(grokHookSessionIds()) : undefined;
  const db = getDb();
  return db.transaction(() => {
    return deleteRowsWithRoster(db, table, keys, machineId, hookSessions);
  }).immediate();
}

function deleteRowsWithRoster(
  db: Database.Database, table: DeletionTable, keys: unknown[][], machineId: string, hookSessions?: Set<string>,
): number {
  let count = 0;
  for (const key of keys) {
    const encoded = encodeDeletionKey(table, key);
    const row = prepare(db, deleteTargetSql(table) + " RETURNING provider, session_id, updated_at")
      .get(machineId, ...key) as { provider: string; session_id: string; updated_at: number } | undefined;
    if (!row) continue;
    if (table !== "token_usage") {
      noteLiveRemoval(table, deletionKeyColumns[table][1], machineId, String(key[0]), String(key[1]), row.session_id);
    }
    const deletedAt = Math.max(Date.now(), row.updated_at + 1);
    prepare(db, `${insertTombstone} deleted_at = MAX(excluded.deleted_at, sync_deletions.deleted_at + 1)`)
      .run(machineId, table, encoded, deletedAt);
    if (machineId === LOCAL_MACHINE_ID) {
      const flag = "telemetry_excluded_deletion:" + JSON.stringify([machineId, table, key]);
      if (row.provider === "anthropic" && hookSessions?.has(row.session_id)) {
        setSetting(flag, "1");
      } else {
        prepare(db, "DELETE FROM app_settings WHERE key = ?").run(flag);
      }
    }
    count++;
  }
  return count;
}

export function applyDeletionTombstone(
  table: DeletionTable, key: unknown[], deletedAt: number, machineId: string,
): "deleted" | "retained" | "stale" {
  if (!Number.isSafeInteger(deletedAt) || deletedAt < 0) {
    throw new RangeError("deletedAt must be a non-negative safe integer");
  }
  const encoded = encodeDeletionKey(table, key);
  const db = getDb();
  return db.transaction(() => {
    const write = prepare(db, `${insertTombstone} deleted_at = excluded.deleted_at
      WHERE excluded.deleted_at > sync_deletions.deleted_at`).run(machineId, table, encoded, deletedAt);
    if (!write.changes) return "stale";
    const deletion = prepare(db, deleteTargetSql(table) + " AND updated_at < ?").run(machineId, ...key, deletedAt);
    return deletion.changes ? "deleted" : "retained";
  }).immediate();
}

type TokenTotals = Pick<ModelCallRow,
  "model" | "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens" | "updated_at">;

// Make a session's token_usage rows equal `totals`, one row per model. A row
// that already matches is left alone (no new sync version); a model no longer
// present is deleted with a tombstone so the hub drops it too.
function writeTokenTotals(
  db: Database.Database, sessionId: string, provider: DbProvider, machineId: string,
  totals: TokenTotals[], hookSessions?: Set<string>,
): number {
  let changed = 0;
  // Within this machine and session the legacy primary key is the model alone.
  const remaining = new Map(getSessionTokenUsage(sessionId, machineId).map(row => [row.model, row]));
  for (const total of totals) {
    const previous = remaining.get(total.model);
    remaining.delete(total.model);
    if (previous && previous.provider === provider && previous.cost === 0 &&
        previous.input_tokens === total.input_tokens && previous.output_tokens === total.output_tokens &&
        previous.cache_read_tokens === total.cache_read_tokens && previous.cache_write_tokens === total.cache_write_tokens) {
      continue;
    }

    const key = encodeDeletionKey("token_usage", [sessionId, total.model]);
    const tombstone = prepare(db, `SELECT deleted_at FROM sync_deletions
      WHERE machine_id = ? AND table_name = 'token_usage' AND row_key = ?`).get(machineId, key) as
      { deleted_at: number } | undefined;
    let version = total.updated_at;
    if (previous) version = Math.max(version, previous.updated_at + 1);
    if (tombstone) version = Math.max(version, tombstone.deleted_at + 1);
    upsertTokenUsage({ ...total, session_id: sessionId, cost: 0, updated_at: version }, provider, machineId);
    changed++;
  }
  const staleKeys = Array.from(remaining.values())
    .filter(row => row.provider === provider)
    .map(row => [sessionId, row.model]);
  return changed + deleteRowsWithRoster(db, "token_usage", staleKeys, machineId, hookSessions);
}

export function deriveTokenUsage(sessionId: string, provider: DbProvider, machineId = LOCAL_MACHINE_ID): void {
  const db = getDb();
  const hookSessions = machineId === LOCAL_MACHINE_ID && provider === "anthropic" ? new Set(grokHookSessionIds()) : undefined;
  db.transaction(() => {
    const totals = prepare(db, `
      SELECT model, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
        SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
        MAX(updated_at) AS updated_at
      FROM model_calls WHERE machine_id = ? AND session_id = ? AND provider = ? GROUP BY model
    `).all(machineId, sessionId, provider) as TokenTotals[];
    if (!totals.length) return;
    writeTokenTotals(db, sessionId, provider, machineId, totals, hookSessions);
  }).immediate();
}

/**
 * Replace a local Codex session's token rows with totals recomputed from its
 * rollout log (no totals removes them) — only while the session still has no
 * model_calls rows. A
 * session with per-call rows is owned by deriveTokenUsage and is never
 * touched here. Returns the number of rows written or deleted.
 */
export function replaceLegacyCodexTokenUsage(sessionId: string, totals: Omit<TokenTotals, "updated_at">[], nowMs: number): number {
  const db = getDb();
  return db.transaction(() => {
    const hasCalls = prepare(db, `SELECT 1 FROM model_calls WHERE machine_id = ? AND provider = 'openai'
      AND session_id = ? LIMIT 1`).get(LOCAL_MACHINE_ID, sessionId);
    // The repair yields between sessions; a purge in between (Clear all, or
    // age-based retention) must stay effective, so only rows that still exist
    // are replaced.
    const stillThere = prepare(db, `SELECT 1 FROM token_usage WHERE machine_id = ? AND provider = 'openai'
      AND session_id = ? LIMIT 1`).get(LOCAL_MACHINE_ID, sessionId);
    if (hasCalls || !stillThere) return 0;
    return writeTokenTotals(db, sessionId, "openai", LOCAL_MACHINE_ID,
      totals.map(t => ({ ...t, updated_at: nowMs })));
  }).immediate();
}

export function setAgentLink(agentId: string, link: AgentLink, machineId = LOCAL_MACHINE_ID): boolean {
  const previous = prepare(getDb(), `
    SELECT session_id, parent_agent_id, link_parent_session_id, link_parent_agent_id
    FROM agents WHERE id = ? AND machine_id = ?
  `).get(agentId, machineId) as {
    session_id: string;
    parent_agent_id: string | null;
    link_parent_session_id: string | null;
    link_parent_agent_id: string | null;
  } | undefined;
  const result = prepare(getDb(), `
    UPDATE agents SET
      launch_method = @launch_method,
      link_quality = @link_quality,
      link_parent_session_id = @link_parent_session_id,
      link_parent_agent_id = @link_parent_agent_id
    WHERE id = @agentId AND machine_id = @machineId
      AND (link_quality IS NOT 'exact' OR @link_quality = 'exact')
      AND (launch_method IS NOT @launch_method OR link_quality IS NOT @link_quality
        OR link_parent_session_id IS NOT @link_parent_session_id OR link_parent_agent_id IS NOT @link_parent_agent_id)
  `).run({ ...link, agentId, machineId });
  if (result.changes === 0 || !previous) return result.changes > 0;
  const sessions = new Set<string>([
    ...agentSessions(machineId, previous),
    ...agentSessions(machineId, {
      session_id: previous.session_id, parent_agent_id: previous.parent_agent_id, ...link,
    }),
  ]);
  noteAgent(machineId, agentId, [...sessions], () => {
    const row = prepare(getDb(), `
      SELECT launch_method, link_quality, link_parent_session_id, link_parent_agent_id
      FROM agents WHERE id = ? AND machine_id = ?
    `).get(agentId, machineId) as AgentLink | undefined;
    return !!row
      && row.launch_method === link.launch_method
      && row.link_quality === link.link_quality
      && row.link_parent_session_id === link.link_parent_session_id
      && row.link_parent_agent_id === link.link_parent_agent_id;
  });
  return true;
}

const agentFieldColumns = ["transcript_agent_id", "herdr_terminal", "model", "kind"] as const;
type AgentFields = Partial<Pick<AgentRecord, (typeof agentFieldColumns)[number]>>;

export function setAgentFields(agentId: string, fields: AgentFields, machineId = LOCAL_MACHINE_ID): boolean {
  const columns = agentFieldColumns.filter(column => fields[column] !== undefined);
  if (columns.length === 0) return false;

  const assignments = columns.map(column => `${column} = @${column}`).join(", ");
  const differences = columns.map(column => `${column} IS NOT @${column}`).join(" OR ");
  const previous = prepare(getDb(), `
    SELECT session_id, parent_agent_id, link_parent_session_id, link_parent_agent_id
    FROM agents WHERE id = ? AND machine_id = ?
  `).get(agentId, machineId) as {
    session_id: string;
    parent_agent_id: string | null;
    link_parent_session_id: string | null;
    link_parent_agent_id: string | null;
  } | undefined;
  const result = prepare(getDb(), `
    UPDATE agents SET ${assignments}
    WHERE id = @agentId AND machine_id = @machineId AND (${differences})
  `).run({ ...fields, agentId, machineId });
  if (result.changes === 0 || !previous) return result.changes > 0;
  noteAgent(machineId, agentId, agentSessions(machineId, previous), () => {
    const listed = columns.join(", ");
    const row = prepare(getDb(), `SELECT ${listed} FROM agents WHERE id = ? AND machine_id = ?`)
      .get(agentId, machineId) as Record<string, unknown> | undefined;
    return !!row && columns.every(column => row[column] === fields[column]);
  });
  return true;
}

export function getFileIngest(provider: DbProvider, filePath: string): FileIngestRow | null {
  const row = prepare(getDb(), "SELECT * FROM file_ingest WHERE provider = ? AND file_path = ?")
    .get(provider, filePath) as FileIngestRow | undefined;
  return row ?? null;
}

export function upsertFileIngest(row: FileIngestRow): void {
  prepare(getDb(), `
    INSERT INTO file_ingest (provider, file_path, byte_offset, file_size, mtime_ms, state, last_seen_at, status)
    VALUES (@provider, @file_path, @byte_offset, @file_size, @mtime_ms, @state, @last_seen_at, @status)
    ON CONFLICT (provider, file_path) DO UPDATE SET
      byte_offset = excluded.byte_offset,
      file_size = excluded.file_size,
      mtime_ms = excluded.mtime_ms,
      state = excluded.state,
      last_seen_at = excluded.last_seen_at,
      status = excluded.status
  `).run(row);
}

const listCallsSql = `SELECT ${recordProjections.model_calls} FROM model_calls
  WHERE machine_id = ? AND session_id = ? ORDER BY ended_at, call_id, provider`;
const listStepsSql = `SELECT ${recordProjections.tool_steps} FROM tool_steps
  WHERE machine_id = ? AND session_id = ? ORDER BY COALESCE(ended_at, started_at, updated_at), step_id, provider`;

export function listSessionCalls(sessionId: string, machineId = LOCAL_MACHINE_ID): ModelCallRow[] {
  return prepare(getDb(), listCallsSql).all(machineId, sessionId) as ModelCallRow[];
}

export function listSessionSteps(sessionId: string, machineId = LOCAL_MACHINE_ID): ToolStepRow[] {
  return prepare(getDb(), listStepsSql).all(machineId, sessionId) as ToolStepRow[];
}
