"use client";

import type { ReactNode } from "react";
import type { ProviderActivityRow } from "@/lib/analytics/provider-activity";
import { useProviderActivity } from "@/hooks/use-provider-activity";
import { useClaudeUsage, useOpenAIUsage, useGrokUsage, useAntigravityUsage, type UsageFetchError } from "@/hooks/use-usage-data";
import { useCurrentMinute } from "@/hooks/use-now";
import type { AnalyticsPeriod } from "@/hooks/use-analytics-range";
import type { AnalyticsProvider } from "@/lib/analytics-tabs";
import { claudeAccount, openaiAccount, grokAccount, antigravityAccount, mostUsedPool, type AccountReading, type QuotaWindow } from "@/lib/analytics/account-windows";
import { formatMoney } from "@/lib/format";
import { PROVIDER_INFO } from "@/lib/constants";

const PROVIDERS = ["anthropic", "openai", "grok", "antigravity"] as const;
type Provider = typeof PROVIDERS[number];
const LABELS: Record<Provider, string> = { anthropic: "Claude", openai: "OpenAI", grok: "Grok", antigravity: "Antigravity" };
function count(n: number) { return n.toLocaleString(); }
function percent(n: number) { return n.toLocaleString(undefined, { maximumFractionDigits: 2 }) + "%"; }
function duration(ms: number) {
  const s = Math.round(ms / 1000);
  if (s < 60) return s + " s";
  const m = Math.floor(s / 60);
  return m < 60 ? m + " min" : Math.floor(m / 60) + " h " + m % 60 + " min";
}

const ACTIVITY_METRICS = [
  ["sessions", "Recorded sessions", count],
  ["inputTokens", "Input tokens", count],
  ["outputTokens", "Output tokens", count],
  ["totalTokens", "Total tokens", count],
  ["costUsd", "Recorded cost (USD)", (n: number) => n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 })],
  ["avgSessionMs", "Average session duration", duration],
  ["topModel", "Top model by tokens", String],
  ["toolCalls", "Tool calls", count],
  ["toolSuccessPercent", "Tool success rate", percent],
] as const satisfies ReadonlyArray<readonly [keyof ProviderActivityRow | "totalTokens", string, (n: number) => string]>;

const muted = (label = "Not reported") => <span className="font-normal text-zinc-500">{label}</span>;
function shortDate(iso: string) {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function useAccountReadings(provider: AnalyticsProvider, now: number) {
  const all = provider === "all";
  const claude = useClaudeUsage(all || provider === "anthropic");
  const openai = useOpenAIUsage(all || provider === "openai");
  const grok = useGrokUsage(all || provider === "grok");
  const anti = useAntigravityUsage(all || provider === "antigravity");
  return {
    anthropic: { ...claude, reading: claude.data && claudeAccount(claude.data) },
    openai: { ...openai, reading: openai.data && openaiAccount(openai.data) },
    grok: { ...grok, reading: grok.data && grokAccount(grok.data) },
    antigravity: { ...anti, reading: anti.data && antigravityAccount(anti.data, now) },
  };
}

type Account = { reading?: AccountReading; error?: UsageFetchError; isLoading: boolean };
function accountState({ error, reading, isLoading }: Account): ReactNode {
  if (error?.code === "MISSING_CREDENTIALS" || error?.code === "MISSING_SOURCE") return muted("Source unavailable");
  if (!reading) return muted(error ? "Source unavailable" : isLoading ? "Loading…" : "Not reported");
  return null;
}

function quotaCell(account: Account, window: QuotaWindow, now: number) {
  const state = accountState(account);
  if (state || !account.reading) return state;
  const pools = account.reading.windows[window];
  const pool = mostUsedPool(pools, now);
  if (!pool) {
    if (account.reading.windowStatus?.[window]) return muted(account.reading.windowStatus[window]);
    if (pools.length && pools.every(p => p.disabled)) return muted("Disabled");
    if (pools.some(p => !p.disabled && p.reset && Date.parse(p.reset) <= now)) return muted("Reset since reading");
    return muted();
  }
  const used = Math.round(pool.used * 100) / 100;
  const remaining = (10000 - Math.min(10000, Math.round(used * 100))) / 100;
  return <>
    <span className="font-semibold text-zinc-100">{percent(used)} used</span>
    <span className="block text-xs text-zinc-300">{percent(remaining)} remaining</span>
    {pool.name && <span className="block break-words text-xs text-zinc-400">{pool.name}</span>}
    {pool.reset && <time className="block text-xs text-zinc-400" dateTime={pool.reset}>Resets {shortDate(pool.reset)}</time>}
  </>;
}

export function ProviderComparison({ provider, period }: { provider: AnalyticsProvider; period: AnalyticsPeriod }) {
  const now = useCurrentMinute();
  const accounts = useAccountReadings(provider, now);
  const selected = provider === "all" ? PROVIDERS : [provider];
  const activity = useProviderActivity(provider, period.range, period.ready);
  function row(label: string, value: (p: Provider) => ReactNode) {
    return <tr key={label} className="border-t border-zinc-800 align-top">
      <th scope="row" className="sticky left-0 z-10 w-32 bg-zinc-900 px-3 py-2 text-left text-sm font-medium text-zinc-300 sm:w-48 sm:px-4">{label}</th>
      {selected.map(p => <td key={p} className="min-w-32 px-3 py-2 text-sm text-zinc-200 sm:px-4">{value(p)}</td>)}
    </tr>;
  }
  function group(title: string) {
    return <tr><th colSpan={selected.length + 1} scope="rowgroup" className="border-t border-zinc-700 bg-zinc-800/60 px-3 py-2 text-left text-xs font-semibold text-zinc-300 sm:px-4">{title}</th></tr>;
  }
  return <section aria-label="Provider comparison" className="mb-6 min-w-0">
    <h2 className="mb-3 text-lg font-semibold text-zinc-100">Usage comparison</h2>
    {provider === "all" && <p className="mb-1 text-xs text-zinc-400 md:hidden">Scroll across to compare providers.</p>}
    <div className="overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-900 focus-visible:outline-violet-400" tabIndex={0} role="region" aria-label="Scrollable comparison table">
      <table aria-label="Provider usage metrics" className="w-full border-collapse text-left tabular-nums">
        <thead><tr>
          <th scope="col" className="sticky left-0 z-10 min-w-32 bg-zinc-900 px-3 py-3 text-sm text-zinc-400 sm:px-4">Metric</th>
          {selected.map(p => <th scope="col" key={p} className="px-3 py-3 text-sm font-semibold text-zinc-100 sm:px-4">
            <span className="mr-2 inline-block size-2 rounded-full" style={{ backgroundColor: PROVIDER_INFO[p === "anthropic" ? "claude" : p].color }}/>{LABELS[p]}
          </th>)}
        </tr></thead>
        <tbody>
          {group("Account usage · latest reading")}
          {row("Subscription plan", p => accountState(accounts[p]) ?? (accounts[p].reading?.plan || muted()))}
          {row("5-hour quota", p => quotaCell(accounts[p], "5h", now))}
          {row("Weekly quota", p => quotaCell(accounts[p], "7d", now))}
          {row("On-demand spend", p => {
            const a = accounts[p], missing = accountState(a);
            if (missing) return missing;
            const spend = a.reading?.onDemand;
            return spend ? formatMoney(spend.amount, spend.currency) : muted();
          })}
          {row("Quota last read", p => {
            const a = accounts[p], missing = accountState(a);
            if (missing || !a.reading?.observedAt) return missing ?? muted();
            return <><time dateTime={a.reading.observedAt}>{shortDate(a.reading.observedAt)}</time>{(a.reading.stale || a.error) && <span className="block text-xs text-amber-400">Last known reading</span>}</>;
          })}
        </tbody>
        <tbody>
          {group("Recorded activity · selected period")}
          {ACTIVITY_METRICS.map(([key, label, format]) => row(label, p => {
            const data = activity.data?.[p];
            const value = key === "totalTokens"
              ? data?.inputTokens != null && data?.outputTokens != null ? data.inputTokens + data.outputTokens : null
              : data?.[key];
            if (value == null) return muted(activity.isLoading ? "Loading…" : activity.error ? "Source unavailable" : "Not reported");
            return typeof value === "string" ? value : format(value);
          }))}
        </tbody>
        <tbody>
          {group("Collector observations · latest snapshot")}
          {row("Saved conversations", p => {
            const a = accounts[p], h = a.reading?.history;
            return accountState(a) ?? (h ? count(h.conversations) : muted());
          })}
          {row("Recorded agent steps", p => {
            const a = accounts[p], h = a.reading?.history;
            return accountState(a) ?? (h ? count(h.steps) : muted());
          })}
          {row("Timed model calls", p => {
            const a = accounts[p], t = a.reading?.timing;
            return accountState(a) ?? (t ? <>{count(t.calls)}
              <span className="block text-xs text-zinc-400">Median {count(t.medianMs)} ms · p95 {count(t.p95Ms)} ms</span>
            </> : muted());
          })}
        </tbody>
      </table>
    </div>
    <p className="mt-2 text-xs text-zinc-400">Quota shows the most-used active account pool in each window. Activity uses recorded data for the selected dates across all machines.</p>
    <details className="mt-2 text-xs text-zinc-400">
      <summary className="w-fit cursor-pointer font-medium text-zinc-300">How the metrics are counted</summary>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>Quota percentages refer to each account’s own allowance. On-demand spend follows the provider’s billing period.</li>
        <li>Claude and OpenAI group tokens by session start. Antigravity groups CLI token changes by observation date. Grok Build groups tokens by turn completion. Its input count excludes cache reads. Grok Bot supplies its account quota.</li>
        <li>Saved conversations and agent steps come from the collector’s latest history. Model call timing covers its latest 100 completed calls.</li>
        <li>Total tokens adds input and output. Tool success is the share of recorded tool results without a failure indicator. Recorded cost uses reported US dollars.</li>
        <li>“Not reported” marks a missing measurement. A measured zero appears as 0.</li>
      </ul>
    </details>
  </section>;
}
