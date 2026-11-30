import { getDb, getSyncCursor, setSyncCursor } from "@/lib/db";
import { LOCAL_MACHINE_ID, MAX_BATCH_SIZE } from "@/lib/machine";
import { grokHookSessionIds } from "@/lib/monitor/grok-live";
import type { SyncCursor, SyncStream } from "@/types";
import type { SyncAgentRow, SyncBatch, SyncDailyRow, SyncEventRow, SyncSessionRow, SyncTokenRow } from "@/lib/sync/types";

export interface OutboxPage {
  batch: Omit<SyncBatch, "machine_id" | "label" | "snapshots">;
  next: Partial<Record<SyncStream, SyncCursor>>;
  more: boolean;
}

export const ALL_SYNC_STREAMS: readonly SyncStream[] = ["sessions", "agents", "events", "token_usage", "daily_usage"];
export const MONITOR_STREAMS: readonly SyncStream[] = ["sessions", "agents", "events"];

type Keyed<T> = T & { _rowid: number; _seq: number };

const columns = {
  sessions: "id, status, project, cwd, entrypoint, provider, started_at, ended_at, updated_at, metadata",
  agents: "id, session_id, parent_agent_id, type, subagent_type, description, status, current_tool, started_at, ended_at, metadata, created_at",
  token_usage: "session_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, updated_at",
  daily_usage: "date, model, project, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, session_count, tool_calls, tool_failures",
} as const;

function readKeyed<T>(stream: keyof typeof columns, limit: number, cursor: SyncCursor): Keyed<T>[] {
  return getDb().prepare(`
    SELECT rowid AS _rowid, sync_seq AS _seq, ${columns[stream]}
    FROM ${stream}
    WHERE machine_id = ? AND sync_seq >= ? AND (sync_seq > ? OR rowid > ?)
    ORDER BY sync_seq, rowid LIMIT ?
  `).all(LOCAL_MACHINE_ID, cursor.seq, cursor.seq, cursor.rowid, limit) as Keyed<T>[];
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
): OutboxPage {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH_SIZE) {
    throw new RangeError(`Outbox page limit must be between 1 and ${MAX_BATCH_SIZE}`);
  }

  const grokIds = streams.some(stream => stream !== "daily_usage") ? grokHookSessionIds() : [];
  const excluded = new Set<string>();
  if (grokIds.length) {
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
  const sessionCursor = lastCursor(sessions);
  const agentCursor = lastCursor(consumedAgents);
  const tokenCursor = lastCursor(tokens);
  const dailyCursor = lastCursor(daily);
  if (sessionCursor) next.sessions = sessionCursor;
  if (agentCursor) next.agents = agentCursor;
  if (events.length) next.events = { seq: events.at(-1)!._id, rowid: 0 };
  if (tokenCursor) next.token_usage = tokenCursor;
  if (dailyCursor) next.daily_usage = dailyCursor;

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
    },
    next,
    more: sessions.length === limit || agentCandidates.length === limit || consumedAgents.length < agentCandidates.length ||
      events.length === limit || tokens.length === limit || daily.length === limit,
  };
}

export function commitOutboxPage(page: OutboxPage): void {
  getDb().transaction(() => {
    for (const stream of ["sessions", "agents", "events", "token_usage", "daily_usage"] as const) {
      const cursor = page.next[stream];
      if (cursor) setSyncCursor(stream, cursor);
    }
  })();
}

export function isCollectorMode(): boolean {
  return Boolean(process.env.HUB_URL && process.env.MACHINE_ID);
}
