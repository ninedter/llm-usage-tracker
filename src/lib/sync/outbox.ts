import { getDb, getSyncCursor, setSyncCursor } from "@/lib/db";
import { LOCAL_MACHINE_ID, MAX_BATCH_SIZE } from "@/lib/machine";
import { grokHookSessionIds } from "@/lib/monitor/grok-live";
import { recordProjections } from "@/lib/telemetry/store";
import type { ModelCallRow, QuotaSampleRow, SyncCursor, SyncStream, ToolStepRow, TurnRow } from "@/types";
import type { SyncAgentRow, SyncBatch, SyncDailyRow, SyncEventRow, SyncSessionRow, SyncTokenRow } from "@/lib/sync/types";

export interface OutboxPage {
  batch: Omit<SyncBatch, "machine_id" | "label" | "snapshots">;
  next: Partial<Record<SyncStream, SyncCursor>>;
  more: boolean;
}

export const MONITOR_STREAMS: readonly SyncStream[] = [
  "sessions", "agents", "events", "model_calls", "tool_steps", "turns", "deletions",
];
export const ALL_SYNC_STREAMS: readonly SyncStream[] = [
  ...MONITOR_STREAMS, "token_usage", "daily_usage", "quota_samples",
  "model_calls_backfill", "tool_steps_backfill", "turns_backfill",
];

type RecordRows = { model_calls: ModelCallRow; tool_steps: ToolStepRow; turns: TurnRow };
type DeletionRow = NonNullable<SyncBatch["deletions"]>[number];

type Keyed<T> = T & { _rowid: number; _seq: number };

// Use the store's wire columns, replacing only the preview expressions at module load.
function expiringProjection(projection: string, previews: string[], timestamp: string): string {
  return projection.split(", ").map(column => previews.includes(column)
    ? `CASE WHEN ${timestamp} < @cutoff THEN NULL ELSE ${column} END AS ${column}`
    : column).join(", ");
}

const columns = {
  sessions: "id, status, project, cwd, entrypoint, provider, started_at, ended_at, updated_at, metadata",
  agents: "id, session_id, parent_agent_id, type, subagent_type, description, status, current_tool, started_at, ended_at, metadata, created_at, launch_method, link_quality, link_parent_session_id, link_parent_agent_id, transcript_agent_id, herdr_terminal, model, kind",
  token_usage: "session_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, updated_at",
  daily_usage: "date, model, project, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, session_count, tool_calls, tool_failures",
  model_calls: expiringProjection(recordProjections.model_calls, ["preview"], "ended_at"),
  tool_steps: expiringProjection(recordProjections.tool_steps, ["input_preview", "result_preview"], "COALESCE(ended_at, started_at, updated_at)"),
  turns: recordProjections.turns,
  quota_samples: "provider, account_key, window_key, used_percent, resets_at, observed_at, source, thread_id",
  sync_deletions: `table_name, row_key, deleted_at, EXISTS (
    SELECT 1 FROM app_settings
    WHERE key = 'telemetry_excluded_deletion:' || json_array(machine_id, table_name, json(row_key))
  ) AS _excluded`,
} as const;

function readKeyed<T>(
  table: keyof typeof columns, limit: number, cursor: SyncCursor,
  origin?: "live" | "backfill", cutoff?: number,
): Keyed<T>[] {
  return getDb().prepare(`
    SELECT rowid AS _rowid, sync_seq AS _seq, ${columns[table]}
    FROM ${table}
    WHERE machine_id = @machineId ${origin ? "AND origin = @origin" : ""}
      AND sync_seq >= @seq AND (sync_seq > @seq OR rowid > @rowid)
    ORDER BY sync_seq, rowid LIMIT @limit
  `).all({ machineId: LOCAL_MACHINE_ID, ...cursor, limit, origin, cutoff }) as Keyed<T>[];
}

function wire<T>(row: Keyed<T>): T {
  const data: Partial<Keyed<T>> = { ...row };
  delete data._rowid;
  delete data._seq;
  return data as T;
}

function lastCursor<T>(rows: Keyed<T>[]): SyncCursor | undefined {
  const last = rows.at(-1);
  return last ? { seq: last._seq, rowid: last._rowid } : undefined;
}

function agentClosure(rows: Keyed<SyncAgentRow>[], parentCache: Map<string, Keyed<SyncAgentRow> | null>, excluded: Set<string>): Keyed<SyncAgentRow>[] {
  const closed = [...rows];
  const ids = new Set(closed.map(row => row.id));
  for (let i = 0; i < closed.length; i++) {
    const parentId = closed[i].parent_agent_id;
    if (!parentId || ids.has(parentId)) continue;
    let parent = parentCache.get(parentId);
    if (parent === undefined) {
      parent = getDb().prepare(`
        SELECT rowid AS _rowid, sync_seq AS _seq, ${columns.agents}
        FROM agents WHERE machine_id = ? AND id = ?
      `).get(LOCAL_MACHINE_ID, parentId) as Keyed<SyncAgentRow> | undefined ?? null;
      parentCache.set(parentId, parent);
    }
    if (parent && !excluded.has(parent.session_id)) {
      closed.push(parent);
      ids.add(parent.id);
    }
  }
  return closed;
}

/** Read independent keyset pages; parent agents are repeated where needed. */
export function readOutboxPage(
  limit = MAX_BATCH_SIZE,
  streams: readonly SyncStream[] = ALL_SYNC_STREAMS,
  cursorOverride: Partial<Record<SyncStream, SyncCursor>> = {},
  nowMs = Date.now(),
): OutboxPage {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH_SIZE) {
    throw new RangeError(`Outbox page limit must be between 1 and ${MAX_BATCH_SIZE}`);
  }

  const needsHookSessions = streams.some(stream =>
    stream !== "daily_usage" && stream !== "deletions" && stream !== "quota_samples");
  const grokIds = needsHookSessions ? grokHookSessionIds() : [];
  const excluded = new Set<string>();
  if (grokIds.length && streams.some(stream =>
    stream === "sessions" || stream === "agents" || stream === "events" || stream === "token_usage")) {
    const rows = getDb().prepare("SELECT id FROM sessions WHERE machine_id = ? AND provider = 'anthropic' AND id IN (SELECT value FROM json_each(?))")
      .all(LOCAL_MACHINE_ID, JSON.stringify(grokIds)) as { id: string }[];
    for (const row of rows) excluded.add(row.id);
  }

  const cursor = (stream: SyncStream) => cursorOverride[stream] ?? getSyncCursor(stream);
  const sessions = streams.includes("sessions") ? readKeyed<SyncSessionRow>("sessions", limit, cursor("sessions")) : [];
  const agentCandidates = streams.includes("agents") ? readKeyed<SyncAgentRow>("agents", limit, cursor("agents")) : [];
  const parentCache = new Map<string, Keyed<SyncAgentRow> | null>();
  let consumedAgents = agentCandidates;
  let agents = agentClosure(consumedAgents.filter(row => !excluded.has(row.session_id)), parentCache, excluded);
  while (agents.length > limit && consumedAgents.length > 0) {
    consumedAgents = consumedAgents.slice(0, -1);
    agents = agentClosure(consumedAgents.filter(row => !excluded.has(row.session_id)), parentCache, excluded);
  }
  if (agentCandidates.length > 0 && consumedAgents.length === 0) {
    throw new RangeError("Outbox page limit cannot fit an agent with its parents");
  }

  const events = streams.includes("events") ? getDb().prepare(`
    SELECT id AS _id, agent_id, session_id, provider,
           COALESCE(source_id, 'row:' || id) AS source_id,
           event_type, tool_name, summary, content, files_affected, timestamp
    FROM agent_events WHERE machine_id = ? AND id > ? ORDER BY id LIMIT ?
  `).all(LOCAL_MACHINE_ID, cursor("events").seq, limit) as (SyncEventRow & { _id: number })[] : [];
  const tokens = streams.includes("token_usage") ? readKeyed<SyncTokenRow>("token_usage", limit, cursor("token_usage")) : [];
  const daily = streams.includes("daily_usage") ? readKeyed<SyncDailyRow>("daily_usage", limit, cursor("daily_usage")) : [];
  const next: OutboxPage["next"] = {};
  let more = consumedAgents.length < agentCandidates.length || events.length === limit;
  function consume<T>(stream: SyncStream, rows: Keyed<T>[], capacity = limit) {
    const last = lastCursor(rows);
    if (last) next[stream] = last;
    if (rows.length === capacity) more = true;
  }
  consume("sessions", sessions);
  consume("agents", consumedAgents);
  if (events.length) next.events = { seq: events.at(-1)!._id, rowid: 0 };
  consume("token_usage", tokens);
  consume("daily_usage", daily);

  const hookSessions = new Set(grokIds);
  const cutoff = nowMs - 30 * 86_400_000;
  function readTwins<K extends keyof RecordRows>(table: K): RecordRows[K][] {
    const rows: RecordRows[K][] = [];
    for (const origin of ["live", "backfill"] as const) {
      const stream: SyncStream = origin === "live" ? table : `${table}_backfill`;
      const capacity = limit - rows.length;
      if (!streams.includes(stream) || capacity === 0) continue;
      const candidates = readKeyed<RecordRows[K]>(table, capacity, cursor(stream), origin, cutoff);
      consume(stream, candidates, capacity);
      for (const row of candidates) {
        if (row.provider !== "anthropic" || !hookSessions.has(row.session_id)) rows.push(wire(row));
      }
    }
    return rows;
  }

  const quotas = streams.includes("quota_samples")
    ? readKeyed<QuotaSampleRow>("quota_samples", limit, cursor("quota_samples")) : [];
  const deletions = streams.includes("deletions")
    ? readKeyed<DeletionRow & { _excluded: number }>("sync_deletions", limit, cursor("deletions")) : [];
  consume("quota_samples", quotas);
  consume("deletions", deletions);
  const modelCalls = readTwins("model_calls");
  const toolSteps = readTwins("tool_steps");
  const turns = readTwins("turns");

  return {
    batch: {
      sessions: sessions.filter(row => !excluded.has(row.id)).map(wire),
      agents: agents.map(wire),
      events: events.filter(row => !excluded.has(row.session_id)).map(row => {
        const data: Partial<typeof row> = { ...row };
        delete data._id;
        return data as SyncEventRow;
      }),
      token_usage: tokens.filter(row => !excluded.has(row.session_id)).map(wire),
      daily_usage: daily.map(wire),
      model_calls: modelCalls,
      tool_steps: toolSteps,
      turns,
      quota_samples: quotas.filter(row => row.source === "file" || row.source === "rollout").map(wire),
      deletions: deletions.filter(row => !row._excluded).map(({ table_name, row_key, deleted_at }) => ({
        table_name, row_key, deleted_at,
      })),
    },
    next,
    more,
  };
}

export function commitOutboxPage(page: OutboxPage): void {
  getDb().transaction(() => {
    for (const stream of ALL_SYNC_STREAMS) {
      const cursor = page.next[stream];
      if (cursor) setSyncCursor(stream, cursor);
    }
  })();
}

export function isCollectorMode(): boolean {
  return Boolean(process.env.HUB_URL && process.env.MACHINE_ID);
}
