import { createAgent, createSession, getAgent, getDb, getSession, updateAgent, updateSession } from "@/lib/db";
import { LOCAL_MACHINE, type MachineCtx } from "@/lib/machine";
import { setAgentFields } from "./store";

export const TELEMETRY_LIVE_WINDOW_MS = 300_000;

export interface TelemetrySessionInput {
  provider: "xai" | "google";
  sessionId: string;
  project: string;
  cwd: string;
  entrypoint: string;
  startedAt: number;
  lastActivityAt: number;
  description: string;
  agentState: "working" | "idle" | "completed";
  model?: string | null;
  metadata?: Record<string, unknown>;
}

/** Stored metadata as an object; malformed or non-object JSON reads as empty so one bad row cannot block later ingests. */
function storedMetadata(raw: string | null): Record<string, unknown> {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function ensureTelemetrySession(input: TelemetrySessionInput, machine: MachineCtx = LOCAL_MACHINE): void {
  const { sessionId, agentState, lastActivityAt } = input;
  const status = agentState === "completed" ? "completed" : "active";

  getDb().transaction(() => {
    const session = getSession(sessionId, machine.id);
    if (!session) {
      createSession({
        id: sessionId, status, project: input.project, cwd: input.cwd, entrypoint: input.entrypoint,
        started_at: input.startedAt, ended_at: lastActivityAt,
        metadata: input.metadata ? JSON.stringify(input.metadata) : null,
      }, input.provider, machine);
    } else {
      const updates: Parameters<typeof updateSession>[1] = {};
      if (session.status !== status) updates.status = status;
      if (session.ended_at === null || session.ended_at < lastActivityAt) updates.ended_at = lastActivityAt;
      if (input.metadata) {
        const merged = JSON.stringify({ ...storedMetadata(session.metadata), ...input.metadata });
        if (merged !== session.metadata) updates.metadata = merged;
      }
      if (Object.keys(updates).length) updateSession(sessionId, updates, machine.id);
      // updateSession cannot change started_at. A later ingest of an older
      // record must pull the start back; the comparison keeps it from rising.
      if (input.startedAt < session.started_at) {
        getDb().prepare(
          "UPDATE sessions SET started_at = ? WHERE machine_id = ? AND id = ? AND started_at > ?"
        ).run(input.startedAt, machine.id, sessionId, input.startedAt);
      }
    }

    const agent = getAgent(sessionId, machine.id);
    if (!agent) {
      createAgent({
        id: sessionId, session_id: sessionId, parent_agent_id: null, type: "main", subagent_type: null,
        description: input.description, status: agentState, current_tool: null,
        started_at: input.startedAt, ended_at: null, metadata: null,
      }, machine.id);
    } else {
      if (agent.status !== agentState) updateAgent(sessionId, { status: agentState }, machine.id);
      if (input.startedAt < agent.started_at) {
        getDb().prepare(
          "UPDATE agents SET started_at = ? WHERE machine_id = ? AND id = ? AND started_at > ?"
        ).run(input.startedAt, machine.id, sessionId, input.startedAt);
      }
    }
    if (input.model !== undefined && input.model !== (agent?.model ?? null)) {
      setAgentFields(sessionId, { model: input.model }, machine.id);
    }
  })();
}

export function closeIdleTelemetrySessions(nowMs: number): number {
  const d = getDb();
  const stale = "provider IN ('xai','google') AND status = 'active' AND COALESCE(ended_at, started_at) < ?";
  const cutoff = nowMs - TELEMETRY_LIVE_WINDOW_MS;
  return d.transaction(() => {
    d.prepare(`
      UPDATE agents SET status = 'completed'
      WHERE status IN ('working','idle') AND (machine_id, session_id) IN (
        SELECT machine_id, id FROM sessions WHERE ${stale}
      )
    `).run(cutoff);
    return d.prepare(`UPDATE sessions SET status = 'completed', updated_at = ? WHERE ${stale}`)
      .run(nowMs, cutoff).changes;
  })();
}
