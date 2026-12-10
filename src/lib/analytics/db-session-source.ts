import type { DbProvider } from "@/types";
import { getAnalyticsDb } from "@/lib/db";
import { dbProviderMetrics } from "./provider-activity";
import { emptySessionSource, type SessionDay, type SessionModel, type SessionQuery, type SessionRecord, type SessionTool } from "./session-types";

type ModelDay = {date:string; model:string; input:number; output:number; cacheRead:number; cacheWrite:number; cost:number};

// Use the same session-start window as the existing usage API. Counts are
// queried independently of model rows so a multi-model session counts once.
export function readDbSessionSource(provider: Extract<DbProvider, "anthropic" | "openai">, query: SessionQuery) {
  const source = emptySessionSource(provider);
  const { from, to, machine, tab } = query;
  const db = getAnalyticsDb();
  const args = [provider, from, to, ...(machine ? [machine] : [])];
  const scope = "s.provider = ? AND s.started_at >= ? AND s.started_at < ?" + (machine ? " AND s.machine_id = ?" : "");
  const metrics = dbProviderMetrics({ from, to }, provider, machine);
  source.activity = metrics.activity;
  source.outcomes = metrics.outcomes;

  if (tab === "insights" || tab === "models") {
    const days = db.prepare(`
      SELECT date(s.started_at / 1000, 'unixepoch', 'localtime') AS date, COUNT(*) AS sessions
      FROM analytics_sessions s WHERE ${scope} GROUP BY date ORDER BY date
    `).all(...args) as Pick<SessionDay, "date" | "sessions">[];
    const dayMap = new Map(days.map(day => [day.date, { ...day, input: null, output: null } as SessionDay]));
    const breakdown = db.prepare(`
      SELECT date(s.started_at / 1000, 'unixepoch', 'localtime') AS date, t.model,
        SUM(t.input_tokens) AS input, SUM(t.output_tokens) AS output, SUM(t.cache_read_tokens) AS cacheRead,
        SUM(t.cache_write_tokens) AS cacheWrite, SUM(t.cost) AS cost
      FROM analytics_sessions s JOIN token_usage t ON t.machine_id=s.machine_id AND t.session_id=s.id
      WHERE ${scope} GROUP BY date, t.model ORDER BY date, t.model
    `).all(...args) as ModelDay[];
    const models = new Map<string,SessionModel>();
    for (const row of breakdown) {
      const day = dayMap.get(row.date)!;
      day.input = (day.input ?? 0) + row.input;
      day.output = (day.output ?? 0) + row.output;
      const model: SessionModel = models.get(row.model) ?? {model: row.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
        cost:null, calls:null, medianMs:null, p95Ms:null};
      model.input = (model.input ?? 0) + row.input;
      model.output = (model.output ?? 0) + row.output;
      model.cacheRead = (model.cacheRead ?? 0) + row.cacheRead;
      model.cacheWrite = (model.cacheWrite ?? 0) + row.cacheWrite;
      if (row.cost > 0) model.cost = (model.cost ?? 0) + row.cost;
      if (tab === "models") (model.daily ??= []).push({date:row.date,input:row.input,output:row.output});
      models.set(row.model,model);
    }
    source.days = [...dayMap.values()];
    source.models = [...models.values()].sort((a,b)=>(b.input!+b.output!)-(a.input!+a.output!) || a.model.localeCompare(b.model));
  }

  if (tab === "sessions") {
    const by = {time:"at",tokens:"input + output",duration:"durationMs",tools:"tools",cost:"cost"}[query.sort];
    const direction = query.order === "asc" ? "ASC" : "DESC";
    // Group tokens and events before joining to prevent multiplication.
    source.records = db.prepare(`
      WITH picked AS MATERIALIZED (SELECT s.* FROM analytics_sessions s WHERE ${scope}),
      tokens AS (
        SELECT t.machine_id, t.session_id, SUM(t.input_tokens) AS input, SUM(t.output_tokens) AS output, SUM(t.cost) AS cost
        FROM picked s JOIN token_usage t ON t.machine_id=s.machine_id AND t.session_id=s.id
        GROUP BY t.machine_id,t.session_id
      ), events AS (
        SELECT e.machine_id,e.session_id, SUM(CASE WHEN e.event_type='tool_call' THEN 1 ELSE 0 END) AS tools
        FROM picked s JOIN analytics_events e ON e.machine_id=s.machine_id AND e.session_id=s.id AND e.provider=s.provider
        WHERE e.timestamp >= ? AND e.timestamp < ? GROUP BY e.machine_id,e.session_id
      )
      SELECT json_array(s.machine_id,s.id) AS key, s.started_at AS at, 'session' AS kind,
        COALESCE(NULLIF(s.project,''),'Session') AS label, s.entrypoint AS detail, t.input, t.output,
        CASE WHEN t.cost > 0 THEN t.cost END AS cost,
        CASE WHEN s.ended_at >= s.started_at THEN s.ended_at - s.started_at END AS durationMs,
        e.tools, s.status, s.machine_id AS machine
      FROM picked s LEFT JOIN tokens t ON t.machine_id=s.machine_id AND t.session_id=s.id
      LEFT JOIN events e ON e.machine_id=s.machine_id AND e.session_id=s.id
      ORDER BY ${by} ${direction} NULLS LAST, at DESC, key ASC LIMIT ?
    `).all(...args,from,to,query.limit) as SessionRecord[];
    source.recordCount = source.activity.sessions ?? 0;
  }

  if (tab === "tools") {
    // Each recorded result contributes once. Missing results and unpaired
    // durations stay unknown. Pairing uses the same five-minute window as the event timeline.
    source.tools = db.prepare(`
      WITH seq AS (
        SELECT tool_name,event_type,timestamp,summary,
          MAX(CASE WHEN event_type='tool_call' THEN timestamp END) OVER (
            PARTITION BY machine_id,session_id,agent_id,tool_name ORDER BY timestamp,id
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ) AS last_call
        FROM analytics_events WHERE provider=? AND timestamp>=? AND timestamp<?
        ${machine ? "AND machine_id=?" : ""} AND event_type IN ('tool_call','tool_result') AND NULLIF(tool_name,'') IS NOT NULL
      )
      SELECT tool_name AS name, COUNT(*) FILTER (WHERE event_type='tool_call') AS calls,
        SUM(CASE WHEN event_type='tool_result' THEN CASE WHEN COALESCE(summary,'') LIKE '%fail%' OR COALESCE(summary,'') LIKE '%error%' THEN 0 ELSE 1 END END) AS success,
        SUM(CASE WHEN event_type='tool_result' THEN CASE WHEN COALESCE(summary,'') LIKE '%fail%' OR COALESCE(summary,'') LIKE '%error%' THEN 1 ELSE 0 END END) AS failed,
        ROUND(AVG(CASE WHEN event_type='tool_result' AND timestamp-last_call BETWEEN 0 AND 300000 THEN timestamp-last_call END)) AS averageMs
      FROM seq GROUP BY tool_name ORDER BY calls DESC,name
    `).all(...args) as SessionTool[];
  }
  return source;
}
