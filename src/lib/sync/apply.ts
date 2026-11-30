import { createEvent, getDb, maybeRollupRange, touchMachineSync, upsertMachineSnapshot, upsertTokenUsage } from "@/lib/db";
import type { MachineCtx } from "@/lib/machine";
import { broadcastEvent } from "@/lib/ws";
import type { AgentEvent, SnapshotKind, SyncStream } from "@/types";
import { SNAPSHOT_MAX_BYTES, validateSyncRow, type SyncAgentRow, type SyncBatch, type SyncResult } from "./types";

const snapshotKinds: SnapshotKind[] = ["grok_sessions", "antigravity"];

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
    accepted: { sessions: 0, agents: 0, events: 0, token_usage: 0, daily_usage: 0, snapshots: 0 },
    duplicates: 0,
    rejected: [],
  };
  const insertedEvents: AgentEvent[] = [];
  let minStartedAt = Infinity;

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

  const applyRow = (stream: SyncStream | "snapshots", key: string, write: () => boolean | void, validation: string | null = null) => {
    if (validation) {
      result.rejected.push({ stream, key, reason: validation });
      return;
    }
    try {
      // A nested better-sqlite3 transaction is a SAVEPOINT under the batch transaction.
      if (d.transaction(write)() !== false) result.accepted[stream]++;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string" || !error.code.startsWith("SQLITE_CONSTRAINT")) throw error;
      result.rejected.push({ stream, key, reason: error.message });
    }
  };

  d.transaction(() => {
    for (const row of batch.sessions ?? []) {
      applyRow("sessions", row.id, () => {
        sessionInsert.run(machine.id, row.id, machine.label ?? null, row.status, row.project, row.cwd, row.entrypoint, row.provider, row.started_at, row.ended_at, row.updated_at, row.metadata);
        minStartedAt = Math.min(minStartedAt, row.started_at);
      }, validateSyncRow("sessions", row));
    }
    for (const row of parentsFirst(batch.agents ?? [])) {
      applyRow("agents", row.id, () => {
        agentInsert.run(machine.id, row.id, row.session_id, row.parent_agent_id, row.type, row.subagent_type, row.description, row.status, row.current_tool, row.started_at, row.ended_at, row.metadata, row.created_at);
      }, validateSyncRow("agents", row));
    }
    for (const row of batch.events ?? []) {
      applyRow("events", row.source_id, () => {
        const event = createEvent(row, row.provider, row.source_id, machine.id);
        if (event.inserted) insertedEvents.push(event);
        else result.duplicates++;
        return event.inserted;
      }, validateSyncRow("events", row));
    }
    for (const row of batch.token_usage ?? []) {
      applyRow("token_usage", `${row.session_id}:${row.model}`, () => upsertTokenUsage(row, row.provider, machine.id), validateSyncRow("token_usage", row));
    }
    for (const row of batch.daily_usage ?? []) {
      applyRow("daily_usage", `${row.date}:${row.model}:${row.project}`, () => {
        dailyInsert.run(machine.id, row.date, row.model, row.project, row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens, row.cost, row.session_count, row.tool_calls, row.tool_failures);
      }, validateSyncRow("daily_usage", row));
    }
    for (const row of batch.snapshots ?? []) {
      const key = String(row.kind);
      let payloadJson: string | undefined;
      let reason: string | null = null;
      if (!snapshotKinds.includes(row.kind)) reason = "invalid snapshot kind";
      else if (!Number.isSafeInteger(row.generated_at)) reason = "invalid generated_at";
      else {
        try { payloadJson = JSON.stringify(row.payload); }
        catch { reason = "invalid snapshot payload"; }
        if (payloadJson === undefined) reason = "invalid snapshot payload";
        else if (Buffer.byteLength(payloadJson, "utf8") > SNAPSHOT_MAX_BYTES) reason = "snapshot too large";
      }
      applyRow("snapshots", key, () => upsertMachineSnapshot(machine, row.kind, row.generated_at, payloadJson!), reason);
    }
    touchMachineSync(machine, Date.now());
  })();

  for (const event of insertedEvents) broadcastEvent({ type: "event_created", data: event });
  if (minStartedAt !== Infinity) maybeRollupRange(minStartedAt, Date.now());
  return result;
}
