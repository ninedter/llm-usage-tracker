import type { AntigravityUsageData, ClaudeUsageData, GrokUsageData, OpenAIUsageData, ProviderId } from "@/types";
import { getAnalyticsOverview, getMonitorStats } from "@/lib/db";
import { ttlCache } from "@/lib/ttl-cache";
import { getClaudeUsage, getOpenAIUsage, getGrokUsage, getAntigravityUsage, type UsageResult } from "@/lib/providers/usage-service";
import { claudeCreditSummary, grokCreditSummary, openaiCreditSummary } from "@/lib/usage/credits";
import { claudeShortestWindow, grokWeeklyWindow, openaiShortestWindow, type StripWindow } from "@/lib/usage/windows";
import { currentAntigravityQuota, formatDuration, oldReading, quotaRemaining, tightestQuota } from "@/lib/usage/antigravity";

interface Section {
  id: ProviderId | "activity";
  label: string;
  summary: string;
  details: string[];
  state: "ok" | "stale" | "unavailable";
}

type Reading = Pick<Section, "summary" | "details"> & { state?: Section["state"] };
const count = (value: number) => value.toLocaleString("en-US");
const percentage = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 1 }) + "%";

function windowSummary(window: StripWindow | null): string {
  return window ? window.label + " · " + percentage(window.percentage) + " used" : "Quota window unavailable";
}

function windowDetail(label: string, value: number, reset: string | null): string {
  return label + " · " + percentage(value) + " used" + (reset ? " · resets " + reset : "");
}

function claudeReading(d: ClaudeUsageData): Reading {
  const details = [];
  if (d.session && !d.hideSessionWindow) details.push(windowDetail("5h", d.session.percentage, d.session.resetTime));
  details.push(windowDetail("7d", d.weekly.percentage, d.weekly.resetTime));
  for (const model of d.modelBreakdown) {
    if (model.utilization != null) details.push(windowDetail(model.modelName, model.utilization, null));
  }
  const credit = claudeCreditSummary(d);
  if (credit) details.push(credit);
  if (d.resetCreditsAvailable !== null) details.push(count(d.resetCreditsAvailable) + " limit resets available");
  return { summary: windowSummary(claudeShortestWindow(d)), details };
}

function openaiReading(d: OpenAIUsageData): Reading {
  const details = [...d.windows, ...d.featureLimits].map(w => windowDetail(w.label, w.percentage, w.resetTime));
  const credit = openaiCreditSummary(d);
  if (credit) details.push(credit);
  if (d.resetCreditsAvailable !== null) details.push(count(d.resetCreditsAvailable) + " limit resets available");
  return { summary: windowSummary(openaiShortestWindow(d)), details };
}

function grokReading(d: GrokUsageData): Reading {
  const details = [];
  if (d.weekly && !d.windowReset) details.push(windowDetail("7d", d.weekly.percentage, d.weekly.resetTime));
  const credit = grokCreditSummary(d);
  if (credit) details.push("On-demand · " + credit);
  details.push("Last reading · " + d.readAt);
  return {
    summary: d.windowReset ? "Window reset since reading" : windowSummary(grokWeeklyWindow(d)),
    state: d.stale || d.windowReset ? "stale" : "ok",
    details,
  };
}

function antigravityReading(data: AntigravityUsageData): Reading {
  const { history, session, invocationSummary, warnings } = data;
  const reading = currentAntigravityQuota(data);
  const details = [];
  if (invocationSummary) {
    details.push(count(invocationSummary.calls) + " timed calls · median " + formatDuration(invocationSummary.medianMs) + " · P95 " + formatDuration(invocationSummary.p95Ms));
  }
  if (history) {
    details.push(count(history.conversations) + " saved conversations · " + count(history.steps) + " steps");
    if (history.lastActivity) details.push("Last conversation activity · " + history.lastActivity);
    details.push("History collected · " + history.observedAt);
  }
  if (session) {
    if (session.model) details.push("CLI model · " + session.model);
    if (session.inputTokens !== null) details.push("Session input · " + count(session.inputTokens) + " tokens");
    if (session.outputTokens !== null) details.push("Session output · " + count(session.outputTokens) + " tokens");
    if (session.contextPercent !== null) details.push("Context · " + percentage(session.contextPercent) + " used");
    details.push("CLI reading · " + session.observedAt);
  }
  if (reading) {
    for (const quota of reading.quotas) {
      details.push(quota.name + " · " + quotaRemaining(quota) + (quota.resetTime ? " · reset " + quota.resetTime : ""));
    }
    details.push("Quota observed · " + reading.observedAt);
  }
  const tightest = tightestQuota(reading?.quotas ?? []);
  const summary = tightest ? tightest.name + " · " + quotaRemaining(tightest)
    : history ? count(history.conversations) + " saved conversations"
    : session ? session.model || "CLI reading" : reading ? "Account quota" : count(invocationSummary?.calls ?? 0) + " timed calls";
  const timestamp = tightest ? reading?.observedAt : history?.observedAt ?? session?.observedAt ?? reading?.observedAt ?? invocationSummary?.lastCompletedAt;
  return { summary, state: timestamp && oldReading(timestamp) ? "stale" : "ok", details: [...details, ...warnings] };
}

async function providerSection<T>(id: ProviderId, label: string, load: () => Promise<UsageResult<T>>, format: (data: T) => Reading): Promise<Section> {
  let summary = "Reading unavailable";
  try {
    const result = await load();
    if (result.ok) return { id, label, state: "ok", ...format(result.data) };
    if (result.code === "MISSING_SOURCE" || result.code === "MISSING_CREDENTIALS") summary = "Not configured";
    if (result.code === "AUTH_EXPIRED") summary = "Sign-in expired";
  } catch {
    // Only send display fields to editors. Upstream error bodies can contain account details.
  }
  return { id, label, state: "unavailable", summary, details: ["See the hub dashboard for connection details."] };
}

const activityCache = ttlCache<Section>(30_000);

async function activitySection(): Promise<Section> {
  const id = "activity";
  const label = "Agent activity";
  try {
    return await activityCache.get("all", async () => {
      const stats = getMonitorStats();
      const now = Date.now();
      const week = getAnalyticsOverview(now - 7 * 86400_000, now);
      const details = [
        count(stats.total_sessions) + " tracked sessions · " + count(stats.total_agents) + " agents",
        "Sessions started in 7d · " + count(week.session_count),
        "7d session tokens · " + count(week.total_input_tokens) + " input · " + count(week.total_output_tokens) + " output",
        "Tool calls in 7d · " + count(week.tool_call_count),
      ];
      if (week.top_model !== "N/A") details.push("Top model · " + week.top_model);
      return { id, label, state: "ok", summary: count(stats.events_today) + " events today", details };
    });
  } catch {
    return { id, label, state: "unavailable", summary: "Activity unavailable", details: [] };
  }
}

export async function getIdeSummary() {
  const sections = await Promise.all([
    providerSection("claude", "Claude", getClaudeUsage, claudeReading),
    providerSection("openai", "OpenAI / Codex", getOpenAIUsage, openaiReading),
    providerSection("grok", "Grok", getGrokUsage, grokReading),
    providerSection("antigravity", "Antigravity", getAntigravityUsage, antigravityReading),
    activitySection(),
  ]);
  return { version: 1, observedAt: new Date().toISOString(), sections };
}
