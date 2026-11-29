"use client";

import { useState } from "react";
import type { AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import type { AnalyticsRange } from "@/hooks/use-analytics-range";
import type { AntigravityInvocation } from "@/lib/providers/antigravity-invocations";
import { formatDuration, invocationTiming } from "@/lib/usage/antigravity";
import { UsageStat } from "@/components/dashboard/UsageStat";

type Day = { date: string; first: number; second: number; missing?: boolean };
const num = (n: number) => n.toLocaleString();
export const panel = "min-w-0 space-y-4 rounded-xl border border-zinc-800 bg-zinc-900 p-4";

// --- Dates: the collector's buckets are host-local calendar days (YYYY-MM-DD).
// A bucket belongs to the half-open range [from, to) when its local midnight does.

export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function dayStart(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d).getTime();
}

export function dayInRange(date: string, range: AnalyticsRange): boolean {
  const start = dayStart(date);
  return start >= range.from && start < range.to;
}

export function inRange(ms: number, range: AnalyticsRange): boolean {
  return ms >= range.from && ms < range.to;
}

function nextDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return localDay(new Date(y, m - 1, d + 1).getTime());
}

const MAX_CHART_DAYS = 400;
const spanDays = (first: string, last: string) => Math.round((dayStart(last) - dayStart(first)) / 86_400_000) + 1;

/**
 * Calendar days to draw, given the in-range buckets. Days without a bucket are
 * labelled gaps, never zeros. A bounded period spans the period and "All time"
 * (from 0) spans the retained buckets. A span longer than MAX_CHART_DAYS shrinks
 * to the first..last recorded day; if that is still too long, only the recorded
 * days are drawn (sparse). No recorded day in the range is ever dropped.
 */
function chartDays(input: Day[], range: AnalyticsRange): { days: Day[]; sparse: boolean } {
  if (!input.length) return { days: [], sparse: false };
  const rows = [...input].sort((a, b) => a.date.localeCompare(b.date));
  let first = range.from > 0 ? localDay(range.from) : rows[0].date;
  let last = range.from > 0 ? localDay(range.to - 1) : rows[rows.length - 1].date;
  if (spanDays(first, last) > MAX_CHART_DAYS) { first = rows[0].date; last = rows[rows.length - 1].date; }
  if (spanDays(first, last) > MAX_CHART_DAYS) return { days: rows, sparse: true };
  const byDate = new Map(rows.map((d) => [d.date, d]));
  const days: Day[] = [];
  for (let date = first; date <= last; date = nextDay(date)) {
    days.push(byDate.get(date) ?? { date, first: 0, second: 0, missing: true });
  }
  return { days, sparse: false };
}

function DailyChart({ rows, labels, sparse = false }: { rows: Day[]; labels: [string, string]; sparse?: boolean }) {
  const [selected, setSelected] = useState("");
  const recorded = rows.filter((d) => !d.missing);
  const current = rows.find((d) => d.date === selected) ?? recorded.at(-1);
  if (!current) return <p className="py-6 text-sm text-zinc-400">No observations in this period.</p>;
  const max = Math.max(1, ...rows.map((d) => d.first + d.second));
  return <div>
    <div className="flex items-center gap-4 text-xs text-zinc-300">
      <span><span className="mr-1.5 inline-block size-2 rounded-sm bg-blue-400" />{labels[0]}</span>
      <span><span className="mr-1.5 inline-block size-2 rounded-sm bg-violet-400" />{labels[1]}</span>
    </div>
    <div className="mt-4 flex h-28 items-end gap-px border-b border-zinc-600">
      {rows.map((d) => <button type="button" key={d.date} onClick={() => setSelected(d.date)} onFocus={() => setSelected(d.date)}
        onMouseEnter={() => setSelected(d.date)} aria-label={d.missing ? d.date + " · No observation" : d.date + " · " + labels[0] + " " + num(d.first) + " · " + labels[1] + " " + num(d.second)}
        aria-pressed={current.date === d.date}
        className={"flex h-full min-w-0 flex-1 flex-col justify-end rounded-t-sm focus-visible:outline-2 focus-visible:outline-blue-300 " + (d.date === current.date ? "bg-zinc-700/70" : "")}>
        <span className="w-full bg-violet-400" style={{ height: (d.second / max * 100) + "%" }} />
        <span className="w-full bg-blue-400" style={{ height: (d.first / max * 100) + "%" }} />
      </button>)}
    </div>
    <div className="mt-1 flex justify-between text-xs text-zinc-500"><span>{rows[0].date}</span><span>{rows.at(-1)?.date}</span></div>
    {sparse && <p className="mt-1 text-xs text-zinc-400">Only days with observations are drawn; the period is too long to show every day.</p>}
    <p className="mt-3 text-sm tabular-nums text-zinc-200">{current.date} · {current.missing ? "No observation" :
      num(current.first) + " " + labels[0].toLowerCase() + " · " + num(current.second) + " " + labels[1].toLowerCase()}</p>
  </div>;
}

/** Insights: one metric at a time (tokens and steps are never added together). */
export function AntigravityTrend({ data, range }: { data: AntigravityAnalytics; range: AnalyticsRange }) {
  const [metric, setMetric] = useState<"tokens" | "steps">(data.cli ? "tokens" : "steps");
  const tokens = !!data.cli && (metric === "tokens" || !data.history);
  const tokenDays = (data.cli?.daily ?? []).filter((d) => dayInRange(d.date, range));
  const stepDays = (data.history?.daily ?? []).filter((d) => dayInRange(d.date, range));
  if (!data.cli && !data.history) return null;
  const samples = tokens
    ? tokenDays.map((d) => ({ date: d.date, first: d.inputTokens, second: d.outputTokens }))
    : stepDays.map((d) => ({ date: d.date, first: d.observedSteps, second: d.baselineSteps }));
  const labels: [string, string] = tokens ? ["Input tokens", "Output tokens"] : ["Observed steps", "Baseline steps"];
  const totals = samples.reduce((sum, d) => ({ first: sum.first + d.first, second: sum.second + d.second }), { first: 0, second: 0 });
  const chart = chartDays(samples, range);
  return <section className={panel} aria-labelledby="antigravity-trend-heading">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 id="antigravity-trend-heading" className="text-base font-semibold">{tokens ? "Daily CLI session tokens" : "Daily conversation steps"}</h2>
      {data.cli && data.history && <label className="flex items-center gap-2 text-sm text-zinc-400">Metric
        <select value={tokens ? "tokens" : "steps"} onChange={(e) => setMetric(e.target.value === "tokens" ? "tokens" : "steps")} className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-200">
          <option value="tokens">CLI session tokens</option><option value="steps">Conversation steps</option>
        </select>
      </label>}
    </div>
    {samples.length > 0 && <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      <UsageStat label={labels[0]} value={num(totals.first)} />
      <UsageStat label={labels[1]} value={num(totals.second)} />
      <UsageStat label="Days recorded" value={num(samples.length)} />
    </div>}
    <DailyChart rows={chart.days} sparse={chart.sparse} labels={labels} />
    <p className="text-xs text-zinc-400">{tokens
      ? "Collector-local calendar days. Tokens are dated by when the CLI status line reported them."
      : "Baseline steps predate tracking and sit on each conversation's last-activity day. Observed steps were measured after collection began."}</p>
  </section>;
}

/** Sources (snapshot of all retained history) and collection quality (since tracking began). */
export function AntigravitySources({ data }: { data: AntigravityAnalytics }) {
  if (!data.history && !data.cli) return null;
  return <section className={panel} aria-labelledby="antigravity-sources-heading">
    <h2 id="antigravity-sources-heading" className="text-base font-semibold">Sources</h2>
    {data.history && <>
      <dl className="space-y-1.5 text-sm">{data.history.surfaces.map((s) => <div key={s.surface} className="flex flex-wrap justify-between gap-2">
        <dt className="text-zinc-400">{s.surface === "app" ? "Desktop app" : s.surface.toUpperCase()}</dt>
        <dd>{s.state === "unreadable" ? <span className="text-amber-400">Couldn&apos;t be read</span>
          : s.state === "empty" || s.conversations === 0 ? <span className="text-zinc-400">No conversations</span>
          : num(s.conversations) + " conversations · " + num(s.steps) + " steps"}</dd>
      </div>)}</dl>
      <p className="text-xs text-zinc-400">All retained history, not limited to the selected period. A conversation found in several sources counts once in totals.</p>
    </>}
    {data.cli && <details>
      <summary className="cursor-pointer text-sm font-medium">CLI collection quality since {new Date(data.cli.trackingSince).toLocaleDateString()}</summary>
      <dl className="mt-2 grid grid-cols-2 gap-3 text-sm">
        {([
          ["Tracked CLI sessions", data.cli.sessions],
          ["Status lines processed", data.cli.quality.statuslinesProcessed],
          ["Duplicate readings ignored", data.cli.quality.duplicatesIgnored],
          ["Replays ignored", data.cli.quality.replaysIgnored],
          ["Counter resets", data.cli.quality.resetsDetected],
          ["Readings without a session", data.cli.quality.untrackedPayloads],
        ] as const).map(([label, value]) => <div key={label}><dt className="text-zinc-400">{label}</dt><dd className="font-medium tabular-nums">{num(value)}</dd></div>)}
      </dl>
    </details>}
  </section>;
}

/** Sessions: recorded conversation activity per day, only days the collector recorded. */
export function AntigravityActivityDays({ data, range }: { data: AntigravityAnalytics; range: AnalyticsRange }) {
  if (!data.history) return null;
  const days = data.history.daily.filter((d) => dayInRange(d.date, range)).slice().reverse();
  return <section className={panel} aria-labelledby="antigravity-conversations-heading">
    <h2 id="antigravity-conversations-heading" className="text-base font-semibold">Recorded conversations</h2>
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      <UsageStat label="Saved conversations" value={num(data.history.conversations)} subValue="All retained history" />
      <UsageStat label="Last active" value={data.history.lastActivity ? new Date(data.history.lastActivity).toLocaleDateString() : "—"} />
      {data.cli && <UsageStat label="Tracked CLI sessions" value={num(data.cli.sessions)} subValue={"Since " + new Date(data.cli.trackingSince).toLocaleDateString()} />}
    </div>
    {days.length === 0 ? <p className="text-sm text-zinc-400">No recorded conversation activity in this period.</p> :
      <div className="max-h-80 overflow-y-auto">
        <table className="w-full text-left text-sm tabular-nums">
          <caption className="sr-only">Conversation activity by day in the selected period</caption>
          <thead className="sticky top-0 bg-zinc-900 text-xs text-zinc-400"><tr>
            <th scope="col">Day</th><th scope="col" className="text-right">Active conversations</th>
            <th scope="col" className="text-right">Observed steps</th><th scope="col" className="text-right">Baseline steps</th>
          </tr></thead>
          <tbody>{days.map((d) => <tr key={d.date} className="border-t border-zinc-800">
            <th scope="row" className="py-1.5 pr-2 font-medium">{d.date}</th><td className="text-right">{num(d.activeConversations)}</td>
            <td className="text-right">{num(d.observedSteps)}</td><td className="text-right">{num(d.baselineSteps)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
  </section>;
}

/** Models: token attribution (CLI) and timed calls (hooks), kept in separate tables because the units differ. */
export function AntigravityModels({ data, range, calls }: { data: AntigravityAnalytics | null; range: AnalyticsRange; calls: AntigravityInvocation[] | null }) {
  const tokenDays = (data?.cli?.daily ?? []).filter((d) => dayInRange(d.date, range));
  const byModel = new Map<string | null, { input: number; output: number }>();
  const add = (name: string | null, input: number, output: number) => {
    const row = byModel.get(name) ?? { input: 0, output: 0 };
    byModel.set(name, { input: row.input + input, output: row.output + output });
  };
  for (const d of tokenDays) {
    for (const m of d.models) add(m.model, m.inputTokens, m.outputTokens);
    if (d.unattributed.inputTokens || d.unattributed.outputTokens) add(null, d.unattributed.inputTokens, d.unattributed.outputTokens);
  }
  const ranked = [...byModel.entries()].sort(([, a], [, b]) => (b.input + b.output) - (a.input + a.output));
  const timedByModel = new Map<string, AntigravityInvocation[]>();
  for (const c of (calls ?? []).filter((c) => inRange(Date.parse(c.completedAt), range))) {
    const key = c.model ?? "";
    timedByModel.set(key, [...(timedByModel.get(key) ?? []), c]);
  }
  const timed = [...timedByModel.entries()].map(([model, rows]) => ({ model: model || null, timing: invocationTiming(rows)! }))
    .sort((a, b) => b.timing.calls - a.timing.calls);
  return <div className="space-y-4">
    <section className={panel} aria-labelledby="antigravity-model-tokens-heading">
      <h2 id="antigravity-model-tokens-heading" className="text-base font-semibold">CLI tokens by model</h2>
      {!data?.cli ? <p className="text-sm text-zinc-400">Token attribution needs the Antigravity CLI status line bridge. Desktop and IDE conversations don&apos;t report models or tokens.</p>
        : ranked.length === 0 ? <p className="text-sm text-zinc-400">No CLI token observations in this period.</p> : <>
          <table className="w-full text-left text-sm tabular-nums">
            <thead className="text-xs text-zinc-400"><tr><th scope="col">Model</th><th scope="col" className="text-right">Input</th><th scope="col" className="text-right">Output</th></tr></thead>
            <tbody>{ranked.map(([name, m]) => <tr key={name === null ? "none" : "model:" + name} className="border-t border-zinc-800">
              <th scope="row" className="break-all py-2 pr-2 font-medium">{name ?? "Unattributed"}</th><td className="text-right">{num(m.input)}</td><td className="text-right">{num(m.output)}</td>
            </tr>)}</tbody>
          </table>
          <p className="text-xs text-zinc-400">Tokens count toward a model only when a status-line interval began and ended on it; the rest is unattributed.</p>
        </>}
    </section>
    {calls && <section className={panel} aria-labelledby="antigravity-model-calls-heading">
      <h2 id="antigravity-model-calls-heading" className="text-base font-semibold">Timed calls by model</h2>
      {timed.length === 0 ? <p className="text-sm text-zinc-400">No timed calls in this period.</p> :
        <table className="w-full text-left text-sm tabular-nums">
          <thead className="text-xs text-zinc-400"><tr><th scope="col">Model</th><th scope="col" className="text-right">Calls</th><th scope="col" className="text-right">Median</th><th scope="col" className="text-right">95th pct.</th></tr></thead>
          <tbody>{timed.map(({ model, timing }) => <tr key={model ?? "none"} className="border-t border-zinc-800">
            <th scope="row" className="break-all py-2 pr-2 font-medium">{model ?? "Unreported"}</th><td className="text-right">{num(timing.calls)}</td>
            <td className="text-right">{formatDuration(timing.medianMs)}</td><td className="text-right">{formatDuration(timing.p95Ms)}</td>
          </tr>)}</tbody>
        </table>}
      <p className="text-xs text-zinc-400">From the invocation hook&apos;s latest 100 completed calls.</p>
    </section>}
  </div>;
}
