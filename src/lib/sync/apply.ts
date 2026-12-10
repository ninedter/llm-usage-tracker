import { createEvent, getDb, touchMachineSync, upsertMachineSnapshot, upsertTokenUsage } from "@/lib/db";
import type { MachineCtx } from "@/lib/machine";
import { broadcastEvent } from "@/lib/ws";
import type { AgentEvent, SnapshotKind, SyncStream } from "@/types";
import { parseMonitorLive } from "./monitor-live";
import { SNAPSHOT_MAX_BYTES, validateSyncRow, type SyncAgentRow, type SyncBatch, type SyncResult, type SyncSnapshot } from "./types";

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

  const sessionInsert = d.prepare(`
    INSERT INTO sessions (machine_id, id, machine_label, status, project, cwd, entrypoint, provider, started_at, ended_at, updated_at, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(machine_id, id) DO UPDATE SET
      machine_label = excluded.machine_label, status = excluded.status, project = excluded.project,
      cwd = excluded.cwd, entrypoint = excluded.entrypoint, provider = excluded.provider,
      started_at = excluded.started_at, ended_at = excluded.ended_at,
      updated_at = excluded.updated_at, metadata = excluded.metadata
  `);
  const agentInsert = d.prepare(`
    INSERT INTO agents (machine_id, id, session_id, parent_agent_id, type, subagent_type, description, status, current_tool, started_at, ended_at, metadata, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(machine_id, id) DO UPDATE SET
      session_id = excluded.session_id, parent_agent_id = excluded.parent_agent_id, type = excluded.type,
      subagent_type = excluded.subagent_type, description = excluded.description, status = excluded.status,
      current_tool = excluded.current_tool, started_at = excluded.started_at, ended_at = excluded.ended_at,
      metadata = excluded.metadata, created_at = excluded.created_at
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
      if (d.transaction(write)() !== false) result.accepted[stream]++;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string" || !error.code.startsWith("SQLITE_CONSTRAINT")) throw error;
      result.rejected.push({ stream, key, reason: error.message });
    }
  };

  d.transaction(() => {
    for (const row of validRows("sessions", batch.sessions ?? [], ["id"])) {
      applyRow("sessions", row.id, () => {
        sessionInsert.run(machine.id, row.id, machine.label ?? null, row.status, row.project, row.cwd, row.entrypoint, row.provider, Math.round(row.started_at), roundNullableTimestamp(row.ended_at), Math.round(row.updated_at), row.metadata);
      });
    }
    for (const row of parentsFirst(validRows("agents", batch.agents ?? [], ["id"]))) {
      applyRow("agents", row.id, () => {
        agentInsert.run(machine.id, row.id, row.session_id, row.parent_agent_id, row.type, row.subagent_type, row.description, row.status, row.current_tool, Math.round(row.started_at), roundNullableTimestamp(row.ended_at), row.metadata, Math.round(row.created_at));
      });
    }
    for (const row of validRows("events", batch.events ?? [], ["source_id"])) {
      applyRow("events", row.source_id, () => {
        const event = createEvent({ ...row, timestamp: Math.round(row.timestamp) }, row.provider, row.source_id, machine.id);
        if (event.inserted) insertedEvents.push(event);
        else result.duplicates++;
        return event.inserted;
      });
    }
    for (const row of validRows("token_usage", batch.token_usage ?? [], ["session_id", "model"])) {
      applyRow("token_usage", `${row.session_id}:${row.model}`, () => upsertTokenUsage({ ...row, updated_at: Math.round(row.updated_at) }, row.provider, machine.id));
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
    touchMachineSync(machine, Date.now());
  })();

  for (const event of insertedEvents) broadcastEvent({ type: "event_created", data: event });
  return result;
}
