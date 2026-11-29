"use client";

import { useState } from "react";
import type { AnalyticsRange } from "@/hooks/use-analytics-range";
import type { SessionAnalysisData, SessionProvider } from "@/lib/analytics/session-types";

export const providerNames: Record<SessionProvider, string> = {
  anthropic: "Claude", openai: "OpenAI", grok: "Grok", antigravity: "Antigravity",
};
const colors: Record<SessionProvider, string> = {
  anthropic: "bg-amber-400", openai: "bg-emerald-400", grok: "bg-violet-400", antigravity: "bg-blue-400",
};
export function ProviderName({ provider }: { provider: SessionProvider }) {
  return <span className="inline-flex items-center gap-1.5 whitespace-nowrap"><span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${colors[provider]}`} />{providerNames[provider]}</span>;
}
export const number = (n: number | null | undefined) => n == null ? "—" : n.toLocaleString();
const compact = (n: number) => Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n);
const total = (values: (number | null)[]) => values.some(v => v !== null) ? values.reduce<number>((s, v) => s + (v ?? 0), 0) : null;

export function SessionOverview({ data }: { data: SessionAnalysisData }) {
  const rows = data.activity;
  function sumField(key: "sessions" | "inputTokens" | "outputTokens" | "toolCalls" | "costUsd") {
    const n = total(rows.map(r => r[key]));
    const reporting = rows.filter(r => r[key] != null).map(r => providerNames[r.provider]);
    const coverage = reporting.length && reporting.length !== rows.length ? reporting.join(", ") : "";
    return { value: n, coverage };
  }
  const input = sumField("inputTokens"), output = sumField("outputTokens");
  const sessions = sumField("sessions"), tools = sumField("toolCalls"), cost = sumField("costUsd");
  const tokens = input.value !== null && output.value !== null ? input.value + output.value : null;
  const byModel = new Map<string, number>();
  for (const m of data.models) {
    if (/^(unattributed|unknown|unreported|codex)$/i.test(m.model) || m.input == null || m.output == null) continue;
    byModel.set(m.model, (byModel.get(m.model) ?? 0) + m.input + m.output);
  }
  const top = [...byModel].filter(([,count]) => count > 0).sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const measured = rows.filter(r => r.avgSessionMs != null && (r.sessions ?? 0) > 0);
  const measuredSessions = measured.reduce((n, row) => n + row.sessions!, 0);
  const minutes = measuredSessions
    ? Math.round(measured.reduce((ms, row) => ms + row.avgSessionMs! * row.sessions!, 0) / measuredSessions / 60_000)
    : null;
  const averageDuration = minutes == null ? "" : minutes === 0 ? "<1 min" : minutes < 60 ? minutes + " min" : Math.floor(minutes / 60) + " h " + minutes % 60 + " min";
  const recorded = rows.reduce((n, row) => n + (row.outcomes?.total ?? 0), 0);
  const successful = rows.reduce((n, row) => n + (row.outcomes?.successful ?? 0), 0);
  const success = recorded ? (successful / recorded).toLocaleString(undefined, { style: "percent", maximumFractionDigits: 1 }) : null;
  const share = top && tokens ? (top[1] / tokens).toLocaleString(undefined, {style: "percent", maximumFractionDigits: 1}) : null;
  const cards = [
    { label: "Recorded tokens", value: tokens == null ? "—" : compact(tokens), detail: tokens == null ? "Not reported" : `${number(input.value)} in · ${number(output.value)} out`, coverage: input.coverage || output.coverage },
    { label: "Session starts", value: number(sessions.value), detail: sessions.value == null ? "Not reported" : averageDuration ? `Avg. ${averageDuration} across ${number(measuredSessions)} measured sessions` : "", coverage: sessions.coverage },
    { label: "Top model", value: top?.[0] ?? "—", detail: top ? [compact(top[1]) + " tokens", share && share + " of total"].filter(Boolean).join(" · ") : "No attributed tokens" },
    { label: "Tool calls", value: number(tools.value), detail: tools.value == null ? "Not reported" : success ? success + " successful recorded results" : "", coverage: tools.coverage },
    { label: "Recorded cost", value: cost.value == null ? "—" : Intl.NumberFormat(undefined,{style:"currency",currency:"USD",maximumFractionDigits:4}).format(cost.value), detail: cost.value == null ? "Not reported" : "", coverage: cost.coverage },
  ];
  return <dl aria-label="Session totals" className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
    {cards.map(c => <div key={c.label} className="min-w-0 rounded-xl border border-zinc-800 bg-zinc-900 p-3">
      <dt className="text-xs font-semibold uppercase tracking-wider text-zinc-400">{c.label}</dt>
      <dd className="mt-1 break-words text-xl font-semibold leading-tight text-zinc-100">{c.value}</dd>
      {c.detail && <dd className="mt-1 text-xs text-zinc-400">{c.detail}</dd>}
      {c.coverage && <dd className="mt-1 text-xs text-zinc-400">Reported by {c.coverage}</dd>}
    </div>)}
  </dl>;
}

type Point = { date: string; values: Partial<Record<SessionProvider, number>> };
function dayKey(d: Date) {
  return [d.getFullYear().toString().padStart(4, "0"), String(d.getMonth()+1).padStart(2,"0"), String(d.getDate()).padStart(2,"0")].join("-");
}

// Plot short periods by calendar day. Coarser buckets keep long ranges legible.
function chartPoints(rows: SessionAnalysisData["days"], range: AnalyticsRange, metric: "tokens" | "sessions") {
  if (!rows.length) return [];
  const days = rows.map(d => d.date).sort();
  const first = range.from ? new Date(range.from) : new Date(days[0] + "T00:00:00");
  const last = range.from ? new Date(range.to - 1) : new Date(days[days.length-1] + "T00:00:00");
  const span = Math.ceil((last.getTime() - first.getTime()) / 86_400_000);
  const length = span <= 92 ? 10 : span <= 1800 ? 7 : 4;
  const key = (date: string) => date.slice(0,length);
  const map = new Map<string, Point>();
  const start = new Date(first.getFullYear(), length === 4 ? 0 : first.getMonth(), length === 10 ? first.getDate() : 1);
  for (const date = start; date <= last && map.size < 180; ) {
    const k = key(dayKey(date)); map.set(k, { date: k, values: {} });
    if (length === 10) date.setDate(date.getDate()+1);
    else if (length === 7) date.setMonth(date.getMonth()+1);
    else date.setFullYear(date.getFullYear()+1);
  }
  for (const row of rows) {
    const value = metric === "sessions" ? row.sessions : row.input === null || row.output === null ? null : row.input + row.output;
    if (value === null) continue;
    const k = key(row.date);
    const point = map.get(k) ?? { date: k, values: {} };
    point.values[row.provider] = (point.values[row.provider] ?? 0) + value;
    map.set(k,point);
  }
  return [...map.values()].sort((a,b) => a.date.localeCompare(b.date));
}

export function SessionTrend({ data, range, byModel = false }: { data: SessionAnalysisData; range: AnalyticsRange; byModel?: boolean }) {
  const [model, setModel] = useState("");
  const modelNames = [...new Set(data.models.filter(m => m.daily?.length).map(m => m.model))];
  const selectedModel = modelNames.includes(model) ? model : "";
  const [metric, setMetric] = useState<"tokens" | "sessions">("tokens");
  const [selected, select] = useState("");
  const rows = byModel && selectedModel ? data.models.filter(m => m.model === selectedModel)
    .flatMap(m => (m.daily ?? []).map(d => ({ ...d, provider: m.provider, sessions: null }))) : data.days;
  const points = chartPoints(rows, range, byModel ? "tokens" : metric);
  const sum = (p: Point) => Object.values(p.values).reduce((s,n) => s+n,0);
  const max = Math.max(1, ...points.map(sum));
  const latest = points.findLast(p => Object.keys(p.values).length > 0);
  const current = latest && (points.find(p => p.date === selected) ?? latest);
  const providers = data.activity.map(r=>r.provider);
  const unit = byModel || metric === "tokens" ? "tokens" : "session starts";
  return <section aria-labelledby="session-trend" className="min-w-0 rounded-xl border border-zinc-800 bg-zinc-900 p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id="session-trend" className="font-semibold text-zinc-100">{byModel ? "Model usage over time" : "Usage trend"}</h3>
      {byModel ? <label className="flex min-w-0 items-center gap-2 text-sm text-zinc-400">Model
        <select className="min-w-0 max-w-full rounded border border-zinc-700 bg-zinc-800 p-1 text-zinc-100" value={selectedModel} onChange={e=>setModel(e.target.value)}>
          <option value="">All models</option>{modelNames.map(name=><option key={name}>{name}</option>)}
        </select></label> : <label className="text-sm text-zinc-400">Metric <select className="ml-1 rounded border border-zinc-700 bg-zinc-800 p-1 text-zinc-100" value={metric}
        onChange={e=>setMetric(e.target.value === "sessions" ? "sessions" : "tokens")}><option value="tokens">Tokens</option><option value="sessions">Session starts</option></select></label>}
    </div>
    {current ? <>
      <div className="my-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-300">{providers.map(p => <ProviderName key={p} provider={p} />)}</div>
      <div className="flex h-36 items-end gap-px border-b border-zinc-700">
        {points.map(point => <button key={point.date} type="button" onFocus={()=>select(point.date)} onMouseEnter={()=>select(point.date)} onClick={()=>select(point.date)}
          aria-label={point.date + " · " + (Object.keys(point.values).length ? number(sum(point)) + " " + unit : "No observations")}
          aria-pressed={point.date === current.date}
          className="flex h-full min-w-0 flex-1 flex-col-reverse items-center hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-violet-400">
          {providers.map(p => <span key={p} className={`w-full max-w-14 ${colors[p]}`} style={{height: ((point.values[p] ?? 0)/max*100)+"%"}} />)}
        </button>)}
      </div>
      <div className="mt-1 flex justify-between text-xs text-zinc-500"><span>{points[0].date}</span><span>{points.at(-1)?.date}</span></div>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-300">
        <strong>{current.date} · {Object.keys(current.values).length ? number(sum(current)) + " " + unit : "No observations"}</strong>
        {providers.map(p=><span key={p}>{providerNames[p]} {number(current.values[p])}</span>)}
      </div>
    </> : <p className="mt-4 text-sm text-zinc-400">No {unit} reported for this period.</p>}
  </section>;
}

export function UsagePatterns({ days }: { days: SessionAnalysisData["days"] }) {
  const totals = new Map<string, number>();
  for (const day of days) {
    if (day.input == null || day.output == null) continue;
    const count = day.input + day.output;
    if (count > 0) totals.set(day.date, (totals.get(day.date) ?? 0) + count);
  }
  const ordered = [...totals].sort(([a],[b]) => a.localeCompare(b));
  if (!ordered.length) return null;
  let longest = 0, streak = 0, previous = -Infinity;
  let busiest = ordered[0];
  for (const entry of ordered) {
    const ordinal = Date.parse(entry[0] + "T00:00:00Z") / 86_400_000;
    streak = ordinal === previous + 1 ? streak + 1 : 1;
    longest = Math.max(longest, streak);
    previous = ordinal;
    if (entry[1] > busiest[1]) busiest = entry;
  }
  const sum = ordered.reduce((n,[,v])=>n+v,0);
  const stats = [
    ["Days with token usage", number(ordered.length)],
    ["Longest active streak", `${number(longest)} ${longest === 1 ? "day" : "days"}`],
    ["Busiest day", busiest[0], number(busiest[1]) + " tokens"],
    ["Average per active day", compact(sum / ordered.length) + " tokens"],
  ];
  return <dl aria-label="Recorded usage patterns" className="grid min-w-0 grid-cols-2 gap-3 rounded-xl border border-zinc-800 bg-zinc-900 p-4 lg:grid-cols-4">
    {stats.map(([label,value,detail])=><div key={label} className="min-w-0">
      <dt className="text-xs text-zinc-400">{label}</dt>
      <dd className="mt-1 text-base font-semibold tabular-nums text-zinc-100">{value}</dd>
      {detail && <dd className="text-xs text-zinc-400">{detail}</dd>}
    </div>)}
  </dl>;
}
