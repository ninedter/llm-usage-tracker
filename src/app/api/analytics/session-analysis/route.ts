import { NextResponse } from "next/server";
import { ANALYTICS_TABS, type AnalyticsTab } from "@/lib/analytics-tabs";
import { parseProviderActivityQuery } from "@/lib/analytics/provider-activity";
import { sessionAnalysis } from "@/lib/analytics/session-analysis";
import type { SessionSort } from "@/lib/analytics/session-types";
import { invalidMachineResponse, readMachine } from "@/lib/machine-param";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  const url = new URL(request.url);
  const machine = readMachine(url);
  if (machine === null) return invalidMachineResponse();
  url.searchParams.delete("machine");
  const query = parseProviderActivityQuery(url);
  const invalid = (code: string, message: string) => NextResponse.json({ success: false, error: { code, message } }, { status: 400 });
  if (!query.ok) return invalid(query.code, query.message);

  const tab = url.searchParams.get("tab") ?? "insights";
  const sort = url.searchParams.get("sort") ?? "time";
  const order = url.searchParams.get("order") ?? "desc";
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const limit = Number(url.searchParams.get("limit") ?? 20);
  if (!ANALYTICS_TABS.includes(tab as AnalyticsTab) || !["time", "tokens", "duration", "tools", "cost"].includes(sort)
    || (order !== "asc" && order !== "desc") || !Number.isSafeInteger(offset) || offset < 0
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset + limit)) {
    return invalid("INVALID_SELECTION", "Invalid tab, sort order or pagination.");
  }
  const data = sessionAnalysis(query.providers, { ...query.range, machine, tab: tab as AnalyticsTab, sort: sort as SessionSort, order, limit }, offset);
  return NextResponse.json({ success: true, data });
}
