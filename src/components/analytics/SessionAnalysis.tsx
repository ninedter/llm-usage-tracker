"use client";

import { useState } from "react";
import Link from "next/link";
import { ANALYTICS_TABS, analyticsHref, type AnalyticsProvider, type AnalyticsTab } from "@/lib/analytics-tabs";
import type { SessionSort } from "@/lib/analytics/session-types";
import type { AnalyticsPeriod } from "@/hooks/use-analytics-range";
import { useAnalytics, useAnalyticsDetail } from "@/hooks/use-analytics";
import { useMachines } from "@/hooks/use-machines";
import { MachineFilter } from "@/components/ui/MachineFilter";
import { SessionOverview, SessionTrend, UsagePatterns, providerNames } from "./SessionOverview";
import { SessionRecords, SessionModels, SessionTools } from "./SessionTables";
import { InsightsPanel } from "./InsightsPanel";
import { FilesPanel } from "./FilesPanel";
import { ToolsPanel } from "./ToolsPanel";
import { AntigravitySources } from "./antigravity/History";
import { CallDetail } from "./antigravity/CallDetail";
import { useAntigravityAnalytics } from "@/hooks/use-usage-data";
import type { FileAnalytics, ToolAnalytics, UsageInsights } from "@/types";

const pageSize = 20;
type Props = {activeTab:AnalyticsTab; provider:AnalyticsProvider; period:AnalyticsPeriod};

export function SessionAnalysis({ activeTab, provider, period }: Props) {
  const machines = useMachines();
  const [machine, setMachine] = useState("all");
  const [sort, setSort] = useState<SessionSort>("time");
  const [order, setOrder] = useState<"asc"|"desc">("desc");
  const params = new URLSearchParams({from:String(period.range.from), to:String(period.range.to), provider, machine});
  const scope = params.toString() + "&tab=" + activeTab;
  const [pagination, setPagination] = useState({scope, page:0});
  const page = pagination.scope === scope ? pagination.page : 0;
  const hubOnly = provider === "grok" || provider === "antigravity";
  const outsideHub = hubOnly && machine !== "local" && machine !== "all";
  const key = "/api/analytics/session-analysis?" + scope +
    (activeTab === "sessions" ? `&sort=${sort}&order=${order}&offset=${page*pageSize}&limit=${pageSize}` : "");
  const { data, error, isLoading } = useAnalytics(period.ready && !outsideHub && activeTab !== "files" ? key : null);
  const dbScope = provider === "all" || provider === "anthropic" || provider === "openai";
  const withCollector = (provider === "all" || provider === "antigravity") && (machine === "local" || machine === "all");
  const changeSort = (next: SessionSort) => {
    setOrder(next === sort && order === "desc" ? "asc" : "desc");
    setSort(next);
    setPagination({scope, page:0});
  };
  return <section aria-labelledby="session-analysis-title" className="min-w-0 space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="session-analysis-title" className="text-lg font-semibold text-zinc-100">Session analysis</h2>
      <MachineFilter machines={machines} value={machine} onChange={setMachine} />
    </div>
    <nav aria-label="Session analysis views" className="flex flex-wrap gap-1">
      {ANALYTICS_TABS.map(tab=><Link key={tab} href={analyticsHref(provider,tab,"sessions")} scroll={false} prefetch={false}
        aria-current={activeTab === tab ? "page" : undefined}
        className={`rounded-md px-3 py-1.5 text-sm font-medium ${activeTab===tab?"bg-zinc-700 text-zinc-100":"text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"}`}>
        {tab.charAt(0).toUpperCase()+tab.slice(1)}
      </Link>)}
    </nav>
    {outsideHub ? <p role="status" className="text-sm text-zinc-400">{providerNames[provider]} activity is collected on the hub. Select the local machine or All to view it.</p> : activeTab === "files" ? (dbScope ? <LogDetail tab="files" query={params.toString()} ready={period.ready} provider={provider}/> :
      <p className="text-sm text-zinc-400">The selected provider does not report file changes.</p>) : <>
      {error && <p role="alert" className="text-sm text-amber-400">Session data is unavailable. The tracker will retry.</p>}
      {!data && (!period.ready || isLoading) && <p role="status" className="text-sm text-zinc-400">Loading session activity…</p>}
      {data && <>
        {data.unavailable.length > 0 && <p role="status" className="text-sm text-amber-400">Unable to read {data.unavailable.map(p=>providerNames[p]).join(", ")} activity.</p>}
        {activeTab === "insights" && <><SessionOverview data={data}/><SessionTrend data={data} range={period.range}/><UsagePatterns days={data.days}/></>}
        {activeTab === "sessions" && <SessionRecords data={data} sort={sort} order={order} changeSort={changeSort} page={page} pageSize={pageSize} changePage={p=>setPagination({scope,page:p})}/>}
        {activeTab === "models" && <><SessionTrend data={data} range={period.range} byModel/><SessionModels data={data}/></>}
        {activeTab === "tools" && <SessionTools data={data}/>}
      </>}
      {(dbScope || withCollector) && <SessionDetails key={provider+"/"+activeTab+"/"+machine} tab={activeTab} provider={provider}
        dbScope={dbScope} withCollector={withCollector} query={params.toString()} period={period}/>}
    </>}
  </section>;
}

function SessionDetails({tab, provider, dbScope, withCollector, query, period}: {
  tab:AnalyticsTab; provider:AnalyticsProvider; dbScope:boolean; withCollector:boolean; query:string; period:AnalyticsPeriod;
}) {
  const [open, setOpen] = useState(false);
  const logs = dbScope && (tab === "insights" || tab === "tools");
  const collector = withCollector && (tab === "insights" || tab === "sessions");
  const observation = useAntigravityAnalytics(collector && open && period.ready);
  if (!logs && !collector) return null;
  const title = tab === "sessions" ? "Latest response details" : tab === "tools" ? "Tool event timeline"
    : logs && collector ? "Event insights and collection history" : logs ? "Event insights" : "Collection history";
  return <details className="min-w-0 rounded-xl border border-zinc-800 px-4 py-3" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-medium text-zinc-300">{title}</summary>
    {open && <div className="mt-3 space-y-4">
      {logs && <LogDetail tab={tab} query={query} ready={period.ready} provider={provider}/>}
      {collector && observation.data && <div className="space-y-2">
        <p className="text-xs text-zinc-400">Antigravity collector</p>
        {tab === "insights" ? <AntigravitySources data={observation.data}/> : <CallDetail cli={observation.data.cli} range={period.range}/>}
        {observation.data.warnings.map(text=><p key={text} className="text-xs text-amber-400">{text}</p>)}
      </div>}
      {collector && !observation.data && <p className="text-sm text-zinc-400">{observation.error?"Collector details unavailable.":"Loading collector details…"}</p>}
    </div>}
  </details>;
}

function LogDetail({tab, query, ready, provider}:{tab:AnalyticsTab;query:string;ready:boolean;provider:AnalyticsProvider}) {
  const url=(key:string)=>ready && key===tab ? "/api/analytics/"+key+"?"+query : null;
  const files=useAnalyticsDetail<FileAnalytics>(url("files"));
  const insights=useAnalyticsDetail<UsageInsights>(url("insights"));
  const tools=useAnalyticsDetail<ToolAnalytics>(url("tools"));
  const label=provider==="all"?"Claude and OpenAI":provider==="anthropic"?"Claude":"OpenAI";
  return <div className="min-w-0 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900">
    <p className="px-3 pt-3 text-xs text-zinc-400">Event logs · {label}</p>
    {(files.error || insights.error || tools.error) ? <p role="alert" className="p-3 text-sm text-amber-400">Event log unavailable.</p> : <>
      {tab==="files" && <FilesPanel data={files.data??null} loading={files.isLoading}/>}
      {tab==="insights" && <InsightsPanel data={insights.data??null} loading={insights.isLoading}/>}
      {tab==="tools" && <ToolsPanel data={tools.data??null} loading={tools.isLoading}/>}
    </>}
  </div>;
}
