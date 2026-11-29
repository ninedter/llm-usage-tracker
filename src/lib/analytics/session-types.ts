import type { AnalyticsTab } from "../analytics-tabs";
import type { ActivityProvider, ProviderActivityRow } from "./provider-activity";

export type SessionProvider = ActivityProvider;
export type SessionSort = "time" | "tokens" | "duration" | "tools" | "cost";
export interface SessionQuery {
  from: number;
  to: number;
  tab: AnalyticsTab;
  machine?: string;
  sort: SessionSort;
  order: "asc" | "desc";
  limit: number;
}

export interface SessionDay {
  /** Calendar date on the collecting host. */
  date: string;
  input: number | null;
  output: number | null;
  /** Session starts only. Daily active conversations are a different measurement. */
  sessions: number | null;
}
export interface SessionModel {
  model: string;
  daily?: { date: string; input: number; output: number }[];
  input: number | null;
  output: number | null;
  calls: number | null;
  medianMs: number | null;
  p95Ms: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  cost?: number | null;
}
export interface SessionRecord {
  /** Stable within the provider. */
  key: string;
  /** Event time, or first in-range observation for a session spanning the range. */
  at: number;
  kind: string;
  label: string;
  input: number | null;
  output: number | null;
  durationMs: number | null;
  tools: number | null;
  status: string | null;
  cost?: number | null;
  machine?: string;
  detail?: string;
}
export interface SessionTool {
  name: string;
  calls: number;
  success: number | null;
  failed: number | null;
  averageMs: number | null;
}
export interface ToolOutcomes {
  successful: number;
  total: number;
}

export interface SessionSource {
  outcomes?: ToolOutcomes;
  provider: SessionProvider;
  activity: ProviderActivityRow;
  days: SessionDay[];
  models: SessionModel[];
  records: SessionRecord[];
  /** Number of matching records before pagination. */
  recordCount: number;
  tools: SessionTool[];
}

export function emptySessionSource(provider: SessionProvider): SessionSource {
  return {
    provider, activity: { sessions: null, inputTokens: null, outputTokens: null, costUsd: null, toolCalls: null,
      toolSuccessPercent: null, avgSessionMs: null, topModel: null },
    days: [], models: [], records: [], recordCount: 0, tools: [],
  };
}

export function compareSessionRecords(a: SessionRecord, b: SessionRecord, sort: SessionSort, order: "asc" | "desc"): number {
  const score = (r: SessionRecord) => {
    if (sort === "duration") return r.durationMs;
    if (sort === "tools") return r.tools;
    if (sort === "cost") return r.cost ?? null;
    if (sort === "tokens") return r.input === null || r.output === null ? null : r.input + r.output;
    return r.at;
  };
  const left = score(a), right = score(b);
  if (left !== right) {
    if (left === null) return 1;
    if (right === null) return -1;
    return order === "asc" ? left - right : right - left;
  }
  return b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

export type WithProvider<T> = T & { provider: SessionProvider };
export interface SessionAnalysisData {
  activity: WithProvider<ProviderActivityRow & { outcomes?: ToolOutcomes }>[];
  days: WithProvider<SessionDay>[];
  models: WithProvider<SessionModel>[];
  records: WithProvider<SessionRecord>[];
  recordCount: number;
  tools: WithProvider<SessionTool>[];
  unavailable: SessionProvider[];
}
