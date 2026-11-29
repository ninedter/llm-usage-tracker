import type { AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import type { AnalyticsRange } from "@/hooks/use-analytics-range";
import { UsageStat } from "@/components/dashboard/UsageStat";
import { Observation } from "@/components/providers/AntigravityCard";

/**
 * The CLI reports usage only for its latest response (a snapshot, not history),
 * so this shows that one response, and says so when it falls outside the period.
 */
export function CallDetail({ cli, range }: { cli: AntigravityAnalytics["cli"]; range?: AnalyticsRange }) {
  const call = cli?.lastCall;
  if (!call) return <p className="rounded-xl border border-zinc-800 bg-zinc-900 p-4 text-sm text-zinc-400">
    Response details appear when the Antigravity CLI reports token usage for a model response.
  </p>;
  const observed = Date.parse(call.observedAt);
  if (range && !(observed >= range.from && observed < range.to)) return <p className="rounded-xl border border-zinc-800 bg-zinc-900 p-4 text-sm text-zinc-400">
    The latest reported CLI response was on <time dateTime={call.observedAt}>{new Date(call.observedAt).toLocaleString()}</time>, outside this period.
  </p>;
  return <section className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900 p-4" aria-labelledby="antigravity-last-response-heading">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h2 id="antigravity-last-response-heading" className="text-base font-semibold">Latest model response</h2>
      {call.model && <span className="break-all text-sm text-zinc-300">{call.model}</span>}
    </div>
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      <UsageStat label="Input tokens" value={call.inputTokens?.toLocaleString() ?? "—"} />
      <UsageStat label="Output tokens" value={call.outputTokens?.toLocaleString() ?? "—"} />
      <UsageStat label="Cache read tokens" value={call.cacheReadTokens?.toLocaleString() ?? "—"} />
      <UsageStat label="Cache write tokens" value={call.cacheWriteTokens?.toLocaleString() ?? "—"} />
    </div>
    <Observation label="Response usage" date={call.observedAt} />
  </section>;
}
