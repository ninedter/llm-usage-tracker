"use client";

import useSWR from "swr";
import type { AnalyticsProvider } from "@/lib/analytics-tabs";
import type { ProviderActivityRows } from "@/lib/analytics/provider-activity";
import type { AnalyticsRange } from "./use-analytics-range";

async function fetchRows(url: string): Promise<ProviderActivityRows> {
  const response = await fetch(url);
  const body = await response.json();
  if (!response.ok || !body.success) throw new Error("Activity unavailable");
  return body.data.rows;
}

export function useProviderActivity(provider: AnalyticsProvider, range: AnalyticsRange, ready: boolean) {
  const key = ready ? `/api/analytics/provider-activity?provider=${provider}&from=${range.from}&to=${range.to}` : null;
  return useSWR(key, fetchRows, { refreshInterval: 60_000 });
}
