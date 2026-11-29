"use client";

import Link from "next/link";
import { SessionAnalysis } from "./SessionAnalysis";
import { analyticsHref, type AnalyticsProvider, type AnalyticsSection, type AnalyticsTab } from "@/lib/analytics-tabs";
import { useAnalyticsRange } from "@/hooks/use-analytics-range";
import { NavLinks } from "@/components/ui/NavLinks";
import { ProviderFilter } from "@/components/ui/ProviderFilter";
import { ProviderComparison } from "./ProviderComparison";
import { TimeRangePicker } from "./TimeRangePicker";

type Selection = { section: AnalyticsSection; activeTab: AnalyticsTab; provider: AnalyticsProvider };

export function AnalyticsWorkspace({ section, activeTab, provider }: Selection) {
  const period = useAnalyticsRange();
  return (
    <main className="mx-auto flex w-full min-w-0 flex-1 flex-col px-4 pb-6">
      <header className="titlebar-drag mb-4 flex flex-wrap items-center justify-between gap-y-2 pt-2">
        <h1 className="text-xl font-bold text-zinc-100">Analytics</h1>
        <nav aria-label="Page navigation" className="titlebar-no-drag flex flex-wrap items-center gap-3 gap-y-2">
          <NavLinks current="/analytics" />
        </nav>
      </header>
      <nav aria-label="Analytics sections" className="mb-4 flex border-b border-zinc-800">
        {([["comparison", "Usage comparison"], ["sessions", "Session analysis"]] as const).map(([key, name]) => (
          <Link key={key} href={analyticsHref(provider, activeTab, key)} scroll={false} prefetch={false}
            aria-current={section === key ? "page" : undefined}
            className={`border-b-2 px-3 py-2 text-sm font-semibold ${section === key ? "border-violet-500 text-zinc-100" : "border-transparent text-zinc-400 hover:text-zinc-200"}`}>
            {name}
          </Link>
        ))}
      </nav>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className="text-sm font-medium text-zinc-400">Frontier provider</span>
          <ProviderFilter value={provider} activeTab={activeTab} section={section} />
        </div>
        <div role="group" aria-label="Recorded activity period" className="flex max-w-full flex-wrap items-center gap-2">
          <span className="text-sm text-zinc-400">Activity period</span>
          <TimeRangePicker preset={period.preset} onPresetChange={period.setPreset} onCustomRange={period.setCustomRange} />
        </div>
      </div>
      {section === "comparison" ? <ProviderComparison provider={provider} period={period} />
        : <SessionAnalysis activeTab={activeTab} provider={provider} period={period} />}
    </main>
  );
}
