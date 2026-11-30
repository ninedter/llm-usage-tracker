import type { AgentEvent, AgentRecord, DbProvider, SessionRecord, SnapshotKind, SyncStream, TokenUsage } from "@/types";

export type SyncSessionRow = Omit<SessionRecord, "machine_id" | "machine_label">;
export type SyncAgentRow = Omit<AgentRecord, "machine_id" | "provider">;
export type SyncEventRow = Pick<AgentEvent, "agent_id" | "session_id" | "provider" | "event_type" | "tool_name" | "summary" | "content" | "files_affected" | "timestamp"> & { source_id: string };
export type SyncTokenRow = Omit<TokenUsage, "machine_id">;
export interface SyncDailyRow {
  date: string;
  model: string;
  project: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost: number;
  session_count: number;
  tool_calls: number;
  tool_failures: number;
}
export interface SyncSnapshot { kind: SnapshotKind; generated_at: number; payload: unknown }
export interface SyncBatch {
  machine_id: string;
  label?: string | null;
  sessions?: SyncSessionRow[];
  agents?: SyncAgentRow[];
  events?: SyncEventRow[];
  token_usage?: SyncTokenRow[];
  daily_usage?: SyncDailyRow[];
  snapshots?: SyncSnapshot[];
}
export interface SyncRejection { stream: SyncStream | "snapshots"; key: string; reason: string }
export interface SyncResult {
  machine_id: string;
  accepted: Record<SyncStream | "snapshots", number>;
  duplicates: number;
  rejected: SyncRejection[];
}
export type SyncResponse = SyncResult & { config: { sync_interval_minutes: number; live_monitor_enabled?: boolean } };
export const SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;

const textFields: Record<SyncStream, string[]> = {
  sessions: ["id", "status", "project", "cwd", "entrypoint", "provider"],
  agents: ["id", "session_id", "type", "description", "status"],
  events: ["source_id", "agent_id", "session_id", "provider", "event_type"],
  token_usage: ["session_id", "model", "provider"],
  daily_usage: ["date", "model", "project"],
};
const integerFields: Record<SyncStream, string[]> = {
  sessions: [], agents: [], events: [],
  token_usage: ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"],
  daily_usage: ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "session_count", "tool_calls", "tool_failures"],
};
const timestampFields: Record<SyncStream, string[]> = {
  sessions: ["started_at", "updated_at"], agents: ["started_at", "created_at"],
  events: ["timestamp"], token_usage: ["updated_at"], daily_usage: [],
};
const nullableTimestamps: Record<SyncStream, string[]> = {
  sessions: ["ended_at"], agents: ["ended_at"], events: [], token_usage: [], daily_usage: [],
};
const nullableText: Record<SyncStream, string[]> = {
  sessions: ["metadata"],
  agents: ["parent_agent_id", "subagent_type", "current_tool", "metadata"],
  events: ["tool_name", "summary", "content", "files_affected"],
  token_usage: [], daily_usage: [],
};
const validTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Check wire values before SQLite can coerce them into another type. */
export function validateSyncRow(stream: SyncStream, row: unknown): string | null {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return "row must be an object";
  const r = row as Record<string, unknown>;
  for (const field of textFields[stream]) {
    if (typeof r[field] !== "string" || (field !== "project" && field !== "cwd" && field !== "entrypoint" && field !== "description" && r[field] === "")) return `invalid ${field}`;
  }
  for (const field of integerFields[stream]) {
    if (!Number.isSafeInteger(r[field]) || (field.includes("tokens") || field === "session_count" || field === "tool_calls" || field === "tool_failures") && (r[field] as number) < 0) return `invalid ${field}`;
  }
  for (const field of timestampFields[stream]) {
    if (!validTimestamp(r[field])) return `invalid ${field}`;
  }
  for (const field of nullableText[stream]) {
    if (r[field] !== null && typeof r[field] !== "string") return `invalid ${field}`;
  }
  for (const field of nullableTimestamps[stream]) {
    if (r[field] !== null && !validTimestamp(r[field])) return `invalid ${field}`;
  }
  if (stream === "token_usage" || stream === "daily_usage") {
    if (typeof r.cost !== "number" || !Number.isFinite(r.cost) || r.cost < 0) return "invalid cost";
  }
  if ((stream === "sessions" || stream === "events" || stream === "token_usage") && !(["anthropic", "openai"] satisfies DbProvider[]).includes(r.provider as DbProvider)) return "invalid provider";
  if (stream === "sessions" && !["active", "completed", "error", "abandoned"].includes(r.status as string)) return "invalid status";
  if (stream === "agents" && !["idle", "working", "completed", "failed", "cancelled", "archived"].includes(r.status as string)) return "invalid status";
  return null;
}
