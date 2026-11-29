"use client";

import Link from "next/link";
import { ANALYTICS_PROVIDERS, analyticsHref, type AnalyticsProvider, type AnalyticsSection, type AnalyticsTab } from "@/lib/analytics-tabs";
import type { DbProvider } from "@/types";

/** "all" means no filter — the API treats an unrecognised provider as unscoped. */
export type ProviderFilterValue = DbProvider | "all";

const PROVIDER_LABELS: Record<AnalyticsProvider, string> = {
  all: "All",
  anthropic: "Claude",
  openai: "OpenAI",
  grok: "Grok",
  antigravity: "Antigravity",
};

/** Serialise for a query string; "all" sends nothing so the server stays unscoped. */
export function providerParam(value: ProviderFilterValue): string {
  return value === "all" ? "" : `&provider=${value}`;
}

export function ProviderFilter({
  value,
  activeTab,
  section,
}: {
  value: AnalyticsProvider;
  activeTab: AnalyticsTab;
  section: AnalyticsSection;
}) {
  return (
    <nav
      aria-label="Frontier provider"
      className="inline-flex max-w-full flex-wrap rounded-lg border border-zinc-200 bg-white p-0.5 dark:border-zinc-700 dark:bg-zinc-800"
    >
      {ANALYTICS_PROVIDERS.map((option) => (
        <Link
          key={option}
          href={analyticsHref(option, activeTab, section)}
          scroll={false}
          prefetch={false}
          aria-current={value === option ? "page" : undefined}
          className={`rounded-md px-1.5 py-1.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-violet-400 min-[360px]:px-2 sm:px-3 ${
            value === option
              ? "bg-zinc-200 text-zinc-900 dark:bg-zinc-600 dark:text-zinc-100"
              : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
          }`}
        >
          {PROVIDER_LABELS[option]}
        </Link>
      ))}
    </nav>
  );
}

/**
 * Small provider tag. Agents inherit their provider from their session, so this
 * is what tells a Codex agent apart from a Claude one at a glance.
 */
export function ProviderBadge({ provider }: { provider?: DbProvider }) {
  if (!provider) return null;
  const isOpenAI = provider === "openai";
  return (
    <span
      className={`rounded px-1.5 py-0.5 text-xs font-medium ${
        isOpenAI
          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
          : "bg-violet-500/15 text-violet-700 dark:text-violet-400"
      }`}
    >
      {isOpenAI ? "OpenAI" : "Claude"}
    </span>
  );
}
