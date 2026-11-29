"use client";

import { AntigravityActivityDays, AntigravityModels, AntigravitySources, AntigravityTrend } from "@/components/analytics/antigravity/History";
import { Invocations } from "@/components/analytics/antigravity/Invocations";
import { CallDetail } from "@/components/analytics/antigravity/CallDetail";
import { useAntigravityAnalytics, useAntigravityInvocations } from "@/hooks/use-usage-data";
import type { AnalyticsTab } from "@/lib/analytics-tabs";
import type { AnalyticsRange } from "@/hooks/use-analytics-range";
import type { AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";

type AnalyticsResult = ReturnType<typeof useAntigravityAnalytics>;
const status = "rounded-xl border border-zinc-800 bg-zinc-900 p-4 text-sm text-zinc-400";

/** Loading / missing / error for the collector analytics; null once data is usable. */
function AnalyticsStatus({ analytics }: { analytics: AnalyticsResult }) {
  if (analytics.isLoading && !analytics.data && !analytics.error) return <p role="status" className={status}>Loading Antigravity analytics…</p>;
  if (analytics.error) return <p role="status" className={status}>{analytics.error.message}</p>;
  return null;
}

/** Source warnings stay visible; the fixed limitations sit one click away. */
function SourceNotes({ data }: { data: AntigravityAnalytics }) {
  if (!data.warnings.length && !data.limitations.length) return null;
  return <div className="space-y-1">
    {data.warnings.map((w) => <p key={w} role="note" className="text-xs text-amber-400">{w}</p>)}
    {data.limitations.length > 0 && <details className="text-xs text-zinc-400">
      <summary className="cursor-pointer">About this data</summary>
      <ul className="mt-1 list-disc space-y-0.5 pl-4">{data.limitations.map((l) => <li key={l}>{l}</li>)}</ul>
    </details>}
  </div>;
}

function usable(analytics: AnalyticsResult): AntigravityAnalytics | null {
  return analytics.error ? null : analytics.data ?? null;
}

/** Sessions: conversation activity, measured call timing and the latest reported response. */
function SessionsView({ analytics, range }: { analytics: AnalyticsResult; range: AnalyticsRange }) {
  const invocations = useAntigravityInvocations(); // only fetched on the tabs that show calls
  const data = usable(analytics);
  return <>
    {data ? <AntigravityActivityDays data={data} range={range} /> : <AnalyticsStatus analytics={analytics} />}
    {invocations.data && <Invocations calls={invocations.data} range={range} />}
    {invocations.error && invocations.error.code !== "MISSING_SOURCE" && <p role="status" className={status}>{invocations.error.message}</p>}
    {data?.cli && <CallDetail cli={data.cli} range={range} />}
  </>;
}

function ModelsView({ analytics, range }: { analytics: AnalyticsResult; range: AnalyticsRange }) {
  const invocations = useAntigravityInvocations();
  const data = usable(analytics);
  return <>
    {!data && <AnalyticsStatus analytics={analytics} />}
    {(data || invocations.data) && <AntigravityModels data={data} range={range} calls={invocations.data ?? null} />}
    {invocations.error && invocations.error.code !== "MISSING_SOURCE" && <p role="status" className={status}>{invocations.error.message}</p>}
  </>;
}

/**
 * Antigravity content for the shared Analytics tabs (Insights, Sessions, Models),
 * over the shared half-open period [range.from, range.to) in local calendar days.
 * Tools and Files have no Antigravity data and render nothing. Account quota is
 * not part of this analysis; the dashboard card shows it.
 */
export function AntigravitySessionAnalysis({ activeTab, range }: { activeTab: AnalyticsTab; range: AnalyticsRange }) {
  const relevant = activeTab === "insights" || activeTab === "sessions" || activeTab === "models";
  const analytics = useAntigravityAnalytics(relevant);
  if (!relevant) return null;
  const data = usable(analytics);
  return (
    <section aria-label="Antigravity analysis" className="min-w-0 space-y-4">
      {activeTab === "insights" && (data ? <>
        <AntigravityTrend data={data} range={range} />
        <AntigravitySources data={data} />
      </> : <AnalyticsStatus analytics={analytics} />)}
      {activeTab === "sessions" && <SessionsView analytics={analytics} range={range} />}
      {activeTab === "models" && <ModelsView analytics={analytics} range={range} />}
      {data && <SourceNotes data={data} />}
    </section>
  );
}
