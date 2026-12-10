import { getDb } from "@/lib/db";
import type { RowOrigin, ToolStepRow } from "@/types";
import type { GrokCtx, StepPatch } from "./grok-calls";
import { recordProjections, upsertToolStep } from "./store";

const localSteps = `SELECT ${recordProjections.tool_steps} FROM tool_steps
  WHERE machine_id = 'local' AND provider = 'xai'`;

export function mergeGrokStep(patch: StepPatch, ctx: GrokCtx, now: number, origin: RowOrigin): boolean {
  const db = getDb();
  return db.transaction(() => {
    const stored = db.prepare(localSteps + " AND step_id = ?").get(patch.step_id) as ToolStepRow | undefined;
    function latest<K extends keyof ToolStepRow>(key: K) {
      return patch[key] === undefined ? stored?.[key] ?? null : patch[key];
    }

    const terminal = stored?.outcome === "error" || stored?.outcome === "cancelled" || stored?.outcome === "ok";
    const lateStart = patch.outcome === "running" && terminal;
    const provisionalOk = patch.outcome === "ok" && (stored?.outcome === "error" || stored?.outcome === "cancelled");
    return upsertToolStep({
      provider: "xai", session_id: ctx.sessionId, agent_id: ctx.agentId, step_id: patch.step_id,
      call_id: latest("call_id"), turn_id: latest("turn_id"), skill: latest("skill"),
      child_agent_id: latest("child_agent_id"), files_affected: latest("files_affected"),
      tool_name: stored && stored.tool_name !== "other" ? stored.tool_name : patch.tool_name ?? "other",
      mcp_server: stored?.mcp_server ?? patch.mcp_server ?? null,
      started_at: stored?.started_at ?? patch.started_at ?? null,
      input_preview: stored?.input_preview ?? patch.input_preview ?? null,
      input_bytes: stored?.input_bytes ?? patch.input_bytes ?? null,
      source_ref: stored?.source_ref ?? patch.source_ref ?? null,
      // A running update carries null placeholders for the end time and result.
      ended_at: lateStart ? stored.ended_at : latest("ended_at"),
      result_preview: lateStart ? stored.result_preview : latest("result_preview"),
      outcome: lateStart || provisionalOk ? stored.outcome : patch.outcome ?? stored?.outcome ?? "unknown",
      duration_ms: latest("duration_ms"), duration_source: latest("duration_source"),
      exit_code: latest("exit_code"), result_bytes: latest("result_bytes"),
      origin, updated_at: now,
    });
  }).immediate();
}

export function linkGrokSteps(ctx: GrokCtx, map: Map<number, number>, now: number): number {
  if (!map.size) return 0;
  const callIds = new Set(Array.from(map.values(), n => `${ctx.sessionId}:turn:${n}`));
  const db = getDb();
  return db.transaction(() => {
    const rows = db.prepare(localSteps + " AND session_id = ? AND turn_id IS NOT NULL AND call_id IS NOT turn_id")
      .all(ctx.sessionId) as ToolStepRow[];
    let written = 0;
    for (const row of rows) {
      if (row.turn_id !== null && callIds.has(row.turn_id)
        && upsertToolStep({ ...row, call_id: row.turn_id, updated_at: now })) written++;
    }
    return written;
  }).immediate();
}
