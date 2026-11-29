"use client";

import useSWR, { mutate, type SWRConfiguration } from "swr";
import type {
  AntigravityUsageData,
  ApiResponse,
  ClaudeUsageData,
  GrokUsageData,
  OpenAIUsageData,
  ProviderHealth,
} from "@/types";
import type { AntigravityInvocation } from "@/lib/providers/antigravity-invocations";
import type { AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import { REFRESH_INTERVALS } from "@/lib/constants";
import { scheduleRetry, usageRetryDelay } from "@/lib/usage/retry-delay";

const CLAUDE_USAGE_KEY = "/api/usage/claude";
const OPENAI_USAGE_KEY = "/api/usage/openai";
const GROK_USAGE_KEY = "/api/usage/grok";
const ANTIGRAVITY_USAGE_KEY = "/api/usage/antigravity";
const HEALTH_KEY = "/api/health";

/** Fetch failure carrying the route's error code (e.g. MISSING_CREDENTIALS). */
export class UsageFetchError extends Error {
  code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "UsageFetchError";
    this.code = code;
  }
}

async function fetcher<T>(url: string): Promise<T> {
  const res = await fetch(url);
  let json: ApiResponse<T>;
  try {
    json = await res.json();
  } catch {
    // Non-JSON body (proxy error page, dev-server crash): keep the status visible
    throw new UsageFetchError(`Fetch failed (HTTP ${res.status})`);
  }
  if (!json.success) {
    throw new UsageFetchError(json.error?.message ?? "Fetch failed", json.error?.code);
  }
  return json.data as T;
}

// SWR stops refreshInterval polling while an error is cached, so retries are
// what keep a failed card polling (see usageRetryDelay for the schedule, and
// scheduleRetry for why there's only ever one pending retry per key).
const onErrorRetry: SWRConfiguration["onErrorRetry"] = (
  error: UsageFetchError,
  key,
  config,
  revalidate,
  { retryCount }
) => {
  const max = config.errorRetryCount;
  if (max !== undefined && retryCount > max) return;
  const delay = usageRetryDelay(error.code, retryCount, config.errorRetryInterval);
  // One chain per key: a newer failure supersedes any retry still pending
  scheduleRetry(key, delay, () => revalidate({ retryCount }));
};

const usageConfig: SWRConfiguration = {
  refreshInterval: REFRESH_INTERVALS.usage,
  revalidateOnFocus: true,
  onErrorRetry,
};

// Always fetch: the route itself reports MISSING_CREDENTIALS, which is more
// accurate than gating on /api/health (and avoids a second round trip first).
export function useClaudeUsage(enabled = true) {
  return useSWR<ClaudeUsageData, UsageFetchError>(enabled ? CLAUDE_USAGE_KEY : null, fetcher, usageConfig);
}

export function useOpenAIUsage(enabled = true) {
  return useSWR<OpenAIUsageData, UsageFetchError>(enabled ? OPENAI_USAGE_KEY : null, fetcher, usageConfig);
}

export function useGrokUsage(enabled = true) {
  return useSWR<GrokUsageData, UsageFetchError>(enabled ? GROK_USAGE_KEY : null, fetcher, usageConfig);
}

export function useAntigravityUsage(enabled = true) {
  return useSWR<AntigravityUsageData, UsageFetchError>(enabled ? ANTIGRAVITY_USAGE_KEY : null, fetcher, usageConfig);
}

export function useAntigravityAnalytics(enabled = true) {
  return useSWR<AntigravityAnalytics, UsageFetchError>(enabled ? "/api/usage/antigravity/analytics" : null, fetcher, usageConfig);
}

export function useAntigravityInvocations() {
  return useSWR<AntigravityInvocation[], UsageFetchError>("/api/usage/antigravity/invocations", fetcher, usageConfig);
}

export function useHealth() {
  return useSWR<ProviderHealth, UsageFetchError>(HEALTH_KEY, fetcher, {
    refreshInterval: REFRESH_INTERVALS.billing,
    revalidateOnFocus: true,
  });
}

/**
 * Manual refresh: bypass the 30 s server cache (`?fresh=1`) for usage so the
 * button shows upstream truth, not a cached copy. SWR's follow-up revalidation
 * then reads the just-refreshed server cache, and on failure surfaces the error
 * through the hook. allSettled so one failing provider doesn't block the others.
 */
export async function refreshUsage(): Promise<void> {
  await Promise.allSettled([
    ...[CLAUDE_USAGE_KEY, OPENAI_USAGE_KEY, GROK_USAGE_KEY, ANTIGRAVITY_USAGE_KEY].map((key) =>
      mutate(key, fetcher(`${key}?fresh=1`))
    ),
    mutate(HEALTH_KEY),
  ]);
}
