"use client";

import useSWR from "swr";
import type { ApiResponse } from "@/types";
import type { SessionAnalysisData } from "@/lib/analytics/session-types";

async function fetchData<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const body: ApiResponse<T> = await res.json();
  if (!res.ok || !body.success || body.data == null) throw new Error(body.error?.message ?? "Session data unavailable.");
  return body.data;
}

export function useAnalytics(url: string | null) {
  return useAnalyticsDetail<SessionAnalysisData>(url);
}
export function useAnalyticsDetail<T>(url: string | null) {
  return useSWR<T>(url, fetchData<T>, { revalidateOnFocus: false, refreshInterval: 60_000 });
}
