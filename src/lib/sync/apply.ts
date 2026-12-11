import { createEvent, getDb, touchMachineSync, upsertMachineSnapshot, upsertTokenUsage } from "@/lib/db";
import type { MachineCtx } from "@/lib/machine";
import { deletionKeyColumns, encodeDeletionKey, type DeletionTable } from "@/lib/telemetry/deletion-key";
import { maskSecrets, toPreview } from "@/lib/telemetry/redact";
import {
  applyDeletionTombstone, applyInboundModelCall, applyInboundToolStep, applyInboundTurn, recordProjections, recordQuotaSample,
} from "@/lib/telemetry/store";
import { broadcastEvent } from "@/lib/ws";
import type { AgentEvent, ModelCallRow, QuotaSampleRow, SnapshotKind, SyncStream, ToolStepRow, TurnRow } from "@/types";
import { parseMonitorLive } from "./monitor-live";
import { SNAPSHOT_MAX_BYTES, validateSyncRow, type SyncAgentRow, type SyncBatch, type SyncResult, type SyncSnapshot, type SyncTokenRow } from "./types";

export const snapshotKinds: SnapshotKind[] = ["grok_sessions", "antigravity", "grok_usage", "antigravity_usage", "monitor_live"];
const roundNullableTimestamp = (value: number | null): number | null => value === null ? null : Math.round(value);

function rowKey(row: unknown, fields: string[]): string {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return "?";
  const values = fields.map(field => (row as Record<string, unknown>)[field]);
  return values.every(value => typeof value === "string" && value.length > 0) ? values.join(":") : "?";
}

function parentsFirst(rows: SyncAgentRow[]): SyncAgentRow[] {
  const byId = new Map<string, SyncAgentRow>();
  for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row);
  const ordered: SyncAgentRow[] = [];
  const visited = new Set<SyncAgentRow>();
  const visiting = new Set<SyncAgentRow>();
  const visit = (row: SyncAgentRow) => {
    if (visited.has(row) || visiting.has(row)) return;
    visiting.add(row);
    if (row.parent_agent_id) {
      const parent = byId.get(row.parent_agent_id);
      if (parent) visit(parent);
    }
    visiting.delete(row);
    visited.add(row);
    ordered.push(row);
  };
  // Rows whose parents are absent from this page are attempted last.
  for (const row of rows) if (!row.parent_agent_id || byId.has(row.parent_agent_id)) visit(row);
  for (const row of rows) visit(row);
  return ordered;
}

const edgeFields = ["launch_method", "link_quality", "link_parent_session_id", "link_parent_agent_id"] as const;
const agentExtensions = [...edgeFields, "transcript_agent_id", "herdr_terminal", "model", "kind"] as const;
type Extensions = Pick<SyncAgentRow, typeof agentExtensions[number]>;
const tokenContent = ["provider", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost"] as const;

function publicRow<T>(row: T, columns: readonly string[]): T {
  return Object.fromEntries(columns.map(key => [key, row[key as keyof T]])) as T;
}

const callColumns = recordProjections.model_calls.split(", ");
const stepColumns = recordProjections.tool_steps.split(", ");
const turnColumns = recordProjections.turns.split(", ");
const quotaColumns = ["provider", "account_key", "window_key", "used_percent", "resets_at", "observed_at", "source", "thread_id"] satisfies (keyof QuotaSampleRow)[];

function maskText(raw: string | null): string | null {
  if (raw === null) return null;
  if (/^\s*(?:\[|\{)/.test(raw)) {
    try {
      const parsed = JSON.parse(raw);
      // Redact structured values before serialization, including escaped paths and environment maps.
      return toPreview(parsed, Infinity).preview;
    } catch { /* A legacy event or truncated preview can be plain text. */ }
  }
  return maskSecrets(raw);
}

export function applySyncBatch(machine: MachineCtx, batch: SyncBatch): SyncResult {
  const d = getDb();
  const result: SyncResult = {
    machine_id: machine.id,
    accepted: {
      sessions: 0, agents: 0, events: 0, token_usage: 0, daily_usage: 0, snapshots: 0,
      model_calls: 0, model_calls_backfill: 0, tool_steps: 0, tool_steps_backfill: 0,
      turns: 0, turns_backfill: 0, quota_samples: 0, deletions: 0,
    },
    duplicates: 0,
    rejected: [],
  };
  const insertedEvents: AgentEvent[] = [];

  const changedSessions = new Set<string>();
  let telemetryChanged = false;
  const changed = (session?: string) => {
    telemetryChanged = true;
    if (session !== undefined) changedSessions.add(session);
  };
  const tombstone = d.prepare("SELECT deleted_at FROM sync_deletions WHERE machine_id=? AND table_name=? AND row_key=?").pluck();
  const isDeleted = (table: DeletionTable, key: string[], version: number) => {
    const removed = tombstone.get(machine.id, table, encodeDeletionKey(table, key)) as number | undefined;
    return removed !== undefined && version <= removed;
  };
  const tokenKey = "WHERE machine_id=? AND session_id=? AND model=?";
  const readToken = d.prepare(`SELECT ${tokenContent.join(", ")}, updated_at FROM token_usage ${tokenKey}`);
  const versionToken = d.prepare(`UPDATE token_usage SET updated_at=? ${tokenKey}`);

  const sessionInsert = d.prepare(`
    INSERT INTO sessions (machine_id, id, machine_label, status, project, cwd, entrypoint, provider, started_at, ended_at, updated_at, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(machine_id, id) DO UPDATE SET
      machine_label = excluded.machine_label, status = excluded.status, project = excluded.project,
      cwd = excluded.cwd, entrypoint = excluded.entrypoint, provider = excluded.provider,
      started_at = excluded.started_at, ended_at = excluded.ended_at,
      updated_at = excluded.updated_at, metadata = excluded.metadata
    WHERE excluded.updated_at >= sessions.updated_at
  `);
  const extensionColumns = agentExtensions.join(", ");
  const readExtensions = d.prepare(`SELECT ${extensionColumns} FROM agents WHERE machine_id=? AND id=?`);
  const agentInsert = d.prepare(`
    INSERT INTO agents (machine_id, id, session_id, parent_agent_id, type, subagent_type, description, status, current_tool, started_at, ended_at, metadata, created_at, ${extensionColumns})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${agentExtensions.map(() => "?").join(", ")})
    ON CONFLICT(machine_id, id) DO UPDATE SET
      session_id = excluded.session_id, parent_agent_id = excluded.parent_agent_id, type = excluded.type,
      subagent_type = excluded.subagent_type, description = excluded.description, status = excluded.status,
      current_tool = excluded.current_tool, started_at = excluded.started_at, ended_at = excluded.ended_at,
      metadata = excluded.metadata, created_at = excluded.created_at,
      ${agentExtensions.map(column => `${column} = excluded.${column}`).join(", ")}
  `);
  const dailyInsert = d.prepare(`
    INSERT INTO daily_usage (machine_id, date, model, project, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, session_count, tool_calls, tool_failures)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(machine_id, date, model, project) DO UPDATE SET
      input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
      cache_read_tokens = excluded.cache_read_tokens, cache_write_tokens = excluded.cache_write_tokens,
      cost = excluded.cost, session_count = excluded.session_count,
      tool_calls = excluded.tool_calls, tool_failures = excluded.tool_failures
  `);

  const validRows = <T>(stream: SyncStream, rows: T[], keyFields: string[]): T[] => rows.filter(row => {
    const reason = validateSyncRow(stream, row);
    if (!reason) return true;
    result.rejected.push({ stream, key: rowKey(row, keyFields), reason });
    return false;
  });

  const applyRow = (stream: SyncStream | "snapshots", key: string, write: () => boolean | void) => {
    try {
      // A nested better-sqlite3 transaction is a SAVEPOINT under the batch transaction.
      if (d.transaction(write)() === false) {
        result.duplicates++;
        return false;
      }
      result.accepted[stream]++;
      return true;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string" || !error.code.startsWith("SQLITE_CONSTRAINT")) throw error;
      result.rejected.push({ stream, key, reason: error.message });
      return false;
    }
  };

  function applyRecords<R extends ModelCallRow | ToolStepRow | TurnRow>(
    table: keyof typeof recordProjections, rows: R[], idColumn: keyof R & string, write: (row: R) => string,
  ) {
    for (const row of rows) {
      const stream = row?.origin === "backfill" ? `${table}_backfill` as const : table;
      const key = rowKey(row, ["provider", idColumn]);
      const reason = validateSyncRow(stream, row);
      if (reason) {
        result.rejected.push({ stream, key, reason });
        continue;
      }
      if (applyRow(stream, key, () => !isDeleted(table, [row.provider, String(row[idColumn])], row.updated_at) &&
        write(row) === "written")) changed(row.session_id);
    }
  }

  d.transaction(() => {
    for (const row of validRows("sessions", batch.sessions ?? [], ["id"])) {
      // A replayed or late older row changes nothing and counts as a duplicate.
      applyRow("sessions", row.id, () => sessionInsert.run(machine.id, row.id, machine.label ?? null, row.status, row.project, row.cwd, row.entrypoint, row.provider, Math.round(row.started_at), roundNullableTimestamp(row.ended_at), Math.round(row.updated_at), row.metadata).changes > 0);
    }
    for (const row of parentsFirst(validRows("agents", batch.agents ?? [], ["id"]))) {
      applyRow("agents", row.id, () => {
        const previous = readExtensions.get(machine.id, row.id) as Extensions | undefined;
        const protectEdge = previous?.link_quality === "exact" && row.link_quality !== "exact";
        const values = agentExtensions.map(column => {
          const preserve = row[column] === undefined || (protectEdge && edgeFields.some(field => field === column));
          return (preserve ? previous?.[column] : row[column]) ?? null;
        });
        agentInsert.run(machine.id, row.id, row.session_id, row.parent_agent_id, row.type, row.subagent_type, row.description, row.status, row.current_tool, Math.round(row.started_at), roundNullableTimestamp(row.ended_at), row.metadata, Math.round(row.created_at), ...values);
        if (agentExtensions.some((column, i) => (previous?.[column] ?? null) !== values[i])) changed(row.session_id);
      });
    }
    for (const row of validRows("events", batch.events ?? [], ["source_id"])) {
      applyRow("events", row.source_id, () => {
        const event = createEvent({
          agent_id: row.agent_id, session_id: row.session_id, event_type: row.event_type, tool_name: row.tool_name,
          summary: maskText(row.summary), content: maskText(row.content), files_affected: maskText(row.files_affected),
          timestamp: Math.round(row.timestamp),
        }, row.provider, row.source_id, machine.id);
        if (event.inserted) insertedEvents.push(event);
        return event.inserted;
      });
    }
    for (const row of validRows("token_usage", batch.token_usage ?? [], ["session_id", "model"])) {
      const key = [row.session_id, row.model];
      if (applyRow("token_usage", key.join(":"), () => {
        const version = Math.round(row.updated_at);
        if (isDeleted("token_usage", key, version)) return false;
        const stored = readToken.get(machine.id, ...key) as SyncTokenRow | undefined;
        if (stored && stored.updated_at > version) return false;
        if (stored && tokenContent.every(column => stored[column] === row[column])) {
          if (version > stored.updated_at) versionToken.run(version, machine.id, ...key);
          return false;
        }
        upsertTokenUsage({ ...row, updated_at: version }, row.provider, machine.id);
      })) changed(row.session_id);
    }
    for (const row of validRows("daily_usage", batch.daily_usage ?? [], ["date", "model", "project"])) {
      applyRow("daily_usage", `${row.date}:${row.model}:${row.project}`, () => {
        dailyInsert.run(machine.id, row.date, row.model, row.project, row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens, row.cost, row.session_count, row.tool_calls, row.tool_failures);
      });
    }
    for (const row of batch.snapshots ?? []) {
      if (row === null || typeof row !== "object" || Array.isArray(row)) {
        result.rejected.push({ stream: "snapshots", key: "?", reason: "row must be an object" });
        continue;
      }
      const snapshot = row as SyncSnapshot;
      const key = rowKey(snapshot, ["kind"]);
      let payloadJson: string | undefined;
      let reason: string | null = null;
      if (!snapshotKinds.includes(snapshot.kind)) reason = "invalid snapshot kind";
      else if (!Number.isSafeInteger(snapshot.generated_at)) reason = "invalid generated_at";
      else if (snapshot.kind === "monitor_live" && parseMonitorLive(snapshot.payload) === null) reason = "invalid monitor_live payload";
      else {
        try { payloadJson = JSON.stringify(snapshot.payload); }
        catch { reason = "invalid snapshot payload"; }
        if (payloadJson === undefined) reason = "invalid snapshot payload";
        else if (Buffer.byteLength(payloadJson, "utf8") > SNAPSHOT_MAX_BYTES) reason = "snapshot too large";
      }
      if (reason) result.rejected.push({ stream: "snapshots", key, reason });
      else applyRow("snapshots", key, () => upsertMachineSnapshot(machine, snapshot.kind, snapshot.generated_at, payloadJson!));
    }
    applyRecords("model_calls", batch.model_calls ?? [], "call_id", row =>
      applyInboundModelCall({ ...publicRow(row, callColumns), preview: maskText(row.preview) }, machine.id));
    applyRecords("tool_steps", batch.tool_steps ?? [], "step_id", row =>
      applyInboundToolStep({ ...publicRow(row, stepColumns), input_preview: maskText(row.input_preview),
        result_preview: maskText(row.result_preview), files_affected: maskText(row.files_affected) }, machine.id));
    applyRecords("turns", batch.turns ?? [], "turn_id", row => applyInboundTurn(publicRow(row, turnColumns), machine.id));
    for (const row of validRows("quota_samples", batch.quota_samples ?? [], ["provider", "account_key", "window_key"])) {
      if (applyRow("quota_samples", rowKey(row, ["provider", "account_key", "window_key"]), () =>
        recordQuotaSample(publicRow(row, quotaColumns), undefined, machine.id))) changed();
    }
    for (const row of validRows("deletions", batch.deletions ?? [], ["table_name", "row_key"])) {
      const table = row.table_name;
      const key: [string, string] = JSON.parse(row.row_key);
      let sessionId: string | undefined;
      if (applyRow("deletions", row.row_key, () => {
        const [first, second] = deletionKeyColumns[table];
        sessionId = table === "token_usage" ? key[0] : d.prepare(
          `SELECT session_id FROM ${table} WHERE machine_id=? AND ${first}=? AND ${second}=?`
        ).pluck().get(machine.id, ...key) as string | undefined;
        return applyDeletionTombstone(table, key, row.deleted_at, machine.id) !== "stale";
      })) changed(sessionId);
    }
    touchMachineSync(machine, Date.now());
  })();

  for (const event of insertedEvents) broadcastEvent({ type: "event_created", data: event });
  if (telemetryChanged) broadcastEvent({ type: "telemetry_updated", data: { machine_id: machine.id, session_ids: [...changedSessions] } });
  return result;
}
