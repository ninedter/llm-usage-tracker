"use client";

import { useState } from "react";
import type { AntigravityInvocation } from "@/lib/providers/antigravity-invocations";
import type { AnalyticsRange } from "@/hooks/use-analytics-range";
import { formatDuration, invocationTiming } from "@/lib/usage/antigravity";
import { UsageStat } from "@/components/dashboard/UsageStat";

/** Timed model calls whose completion falls in [range.from, range.to), with model filter and ordering. */
export function Invocations({ calls, range }: { calls: AntigravityInvocation[]; range?: AnalyticsRange }) {
  const [model, setModel] = useState("");
  const [order, setOrder] = useState<"recent" | "slow">("recent");
  const inPeriod = range ? calls.filter((c) => { const t = Date.parse(c.completedAt); return t >= range.from && t < range.to; }) : calls;
  const models = [...new Set(inPeriod.map((c) => c.model).filter((m): m is string => !!m))].sort();
  const selected = models.includes(model) ? model : "";
  const rows = inPeriod.filter((c) => !selected || c.model === selected);
  const timing = invocationTiming(rows);
  rows.sort((a, b) => order === "slow" ? b.durationMs - a.durationMs : Date.parse(b.completedAt) - Date.parse(a.completedAt));
  return <section className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900 p-4" aria-labelledby="antigravity-invocations-heading">
    <h2 id="antigravity-invocations-heading" className="text-base font-semibold">Invocation timing</h2>
    <p className="text-sm text-zinc-400">Elapsed time between Antigravity’s before-call and after-call hooks, from the hook’s latest 100 completed calls.</p>
    {!timing ? <p className="text-sm text-zinc-400">{calls.length ? "No completed invocations in this period." : "Waiting for a completed invocation."}</p> : <>
      <div className="flex flex-wrap gap-3 text-sm">
        <div className="flex min-w-0 items-center gap-1"><label htmlFor="invocation-model">Model</label> <select id="invocation-model" value={selected} onChange={(e) => setModel(e.target.value)} className="max-w-full rounded border border-zinc-700 bg-zinc-800 px-2 py-1">
          <option value="">All models</option>{models.map((m) => <option key={m}>{m}</option>)}
        </select></div>
        <div className="flex items-center gap-1"><label htmlFor="invocation-order">Order</label> <select id="invocation-order" value={order} onChange={(e) => setOrder(e.target.value === "slow" ? "slow" : "recent")} className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1">
          <option value="recent">Most recent</option><option value="slow">Longest first</option>
        </select></div>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <UsageStat label="Calls" value={String(timing.calls)} />
        <UsageStat label="Median" value={formatDuration(timing.medianMs)} />
        <UsageStat label="95th percentile" value={formatDuration(timing.p95Ms)} />
      </div>
      <div className="max-h-96 overflow-y-auto">
        <table className="w-full text-left text-sm"><thead className="sticky top-0 bg-zinc-900 text-xs text-zinc-400">
          <tr><th scope="col">Completed</th><th scope="col">Model</th><th scope="col" className="text-right">Duration</th></tr>
        </thead><tbody>{rows.map((c, i) => <tr key={c.completedAt + ":" + i} className="border-t border-zinc-800">
          <td className="py-2 pr-2"><time dateTime={c.completedAt}>{new Date(c.completedAt).toLocaleString()}</time></td>
          <td className="break-all pr-2">{c.model ?? "Unreported"}</td><td className="text-right tabular-nums">{formatDuration(c.durationMs)}</td>
        </tr>)}</tbody></table>
      </div>
    </>}
  </section>;
}
