import { isDbProvider } from "@/lib/provider-param";
import { deletionKeyColumns, encodeDeletionKey, type DeletionTable } from "@/lib/telemetry/deletion-key";
import type {
  AgentEvent, AgentRecord, ModelCallRow, QuotaSampleRow, SessionRecord, SnapshotKind,
  SyncStream, TokenUsage, ToolStepRow, TurnRow,
} from "@/types";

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
export interface SyncDeletionRow { table_name: DeletionTable; row_key: string; deleted_at: number }
export interface SyncBatch {
  machine_id: string;
  label?: string | null;
  sessions?: SyncSessionRow[];
  agents?: SyncAgentRow[];
  events?: SyncEventRow[];
  token_usage?: SyncTokenRow[];
  daily_usage?: SyncDailyRow[];
  snapshots?: SyncSnapshot[];
  model_calls?: ModelCallRow[];
  tool_steps?: ToolStepRow[];
  turns?: TurnRow[];
  quota_samples?: QuotaSampleRow[];
  deletions?: SyncDeletionRow[];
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

type LegacyStream = "sessions" | "agents" | "events" | "token_usage" | "daily_usage";

const textFields: Record<LegacyStream, string[]> = {
  sessions: ["id", "status", "project", "cwd", "entrypoint", "provider"],
  agents: ["id", "session_id", "type", "description", "status"],
  events: ["source_id", "agent_id", "session_id", "provider", "event_type"],
  token_usage: ["session_id", "model", "provider"],
  daily_usage: ["date", "model", "project"],
};
const integerFields: Record<LegacyStream, string[]> = {
  sessions: [], agents: [], events: [],
  token_usage: ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"],
  daily_usage: ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "session_count", "tool_calls", "tool_failures"],
};
const timestampFields: Record<LegacyStream, string[]> = {
  sessions: ["started_at", "updated_at"], agents: ["started_at", "created_at"],
  events: ["timestamp"], token_usage: ["updated_at"], daily_usage: [],
};
const nullableTimestamps: Record<LegacyStream, string[]> = {
  sessions: ["ended_at"], agents: ["ended_at"], events: [], token_usage: [], daily_usage: [],
};
const nullableText: Record<LegacyStream, string[]> = {
  sessions: ["metadata"],
  agents: ["parent_agent_id", "subagent_type", "current_tool", "metadata"],
  events: ["tool_name", "summary", "content", "files_affected"],
  token_usage: [], daily_usage: [],
};
const validTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

function validateLegacyRow(stream: LegacyStream, r: Record<string, unknown>): string | null {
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
  if ((stream === "sessions" || stream === "events" || stream === "token_usage") && !isDbProvider(r.provider)) return "invalid provider";
  if (stream === "sessions" && !["active", "completed", "error", "abandoned"].includes(r.status as string)) return "invalid status";
  if (stream === "agents" && !["idle", "working", "completed", "failed", "cancelled", "archived"].includes(r.status as string)) return "invalid status";
  return stream === "agents" ? checkFields(r, agentFields) : null;
}

type WireObject = Record<string, unknown>;
type Check = (value: unknown) => boolean;
type FieldGroup<Row> = readonly [Check, ...(keyof Row & string)[]];

function isObject(value: unknown): value is WireObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const text = (value: unknown): value is string => typeof value === "string";
const requiredText = (value: unknown) => text(value) && value.length > 0;
const nonnegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const nullable = (check: Check): Check => value => value === null || check(value);
const optionalNullable = (check: Check): Check => value => value === undefined || value === null || check(value);
const oneOf = (...values: string[]): Check => value => text(value) && values.includes(value);
const nullableInteger = nullable(nonnegativeInteger);
const nullableString = nullable(text);
const origin = oneOf("live", "backfill");
/** Epoch milliseconds; anything below 1e12 (September 2001) is a seconds value sent by mistake. */
const epochMs = (value: unknown): value is number => nonnegativeInteger(value) && value >= 1e12;

function readJson(value: unknown): unknown {
  if (!text(value)) return undefined;
  try { return JSON.parse(value); }
  catch { return undefined; }
}

function validSourceRef(value: unknown): boolean {
  const ref = readJson(value);
  if (!isObject(ref) || !text(ref.path) || !ref.path.length) return false;
  const path = ref.path;
  return !/^(?:[/\\]|[A-Za-z]:)/.test(path) && !path.includes("\0") &&
    !path.split(/[/\\]/).includes("..") && nonnegativeInteger(ref.offset) && nonnegativeInteger(ref.line);
}

function validFileList(value: unknown): boolean {
  const files = readJson(value);
  return Array.isArray(files) && files.every(text);
}

function validModelUsage({ model, model_usage }: ModelCallRow): boolean {
  if (!model.startsWith("mixed:")) return model_usage === null;
  const usage = readJson(model_usage);
  if (!isObject(usage)) return false;
  const keys = Object.keys(usage).sort();
  if (keys.length < 2 || keys.includes("") || keys.join("+") !== model.slice("mixed:".length)) return false;
  return keys.every(key => {
    const entry = usage[key];
    return isObject(entry) && nonnegativeInteger(entry.input) && nonnegativeInteger(entry.output) &&
      nonnegativeInteger(entry.cache_read) && nonnegativeInteger(entry.cache_write) &&
      nonnegativeInteger(entry.reasoning) && entry.reasoning <= entry.output;
  });
}

const callFields = [
  [isDbProvider, "provider"], [origin, "origin"],
  [requiredText, "call_id", "session_id", "agent_id", "model"],
  [nullableString, "turn_id", "model_usage", "stop_reason", "skill", "preview", "attribution_plugin", "service_tier", "speed"],
  [nonnegativeInteger, "ended_at", "updated_at", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens"],
  [nullableInteger, "started_at", "latency_ms", "context_tokens", "context_window", "request_count", "cache_write_1h_tokens"],
  [oneOf("call", "turn"), "granularity"], [oneOf("exact", "delta", "none"), "usage_quality"],
  [nullable(oneOf("api_request", "turn_api_duration", "hook")), "latency_source"],
  [nullable(validSourceRef), "source_ref"],
] satisfies FieldGroup<ModelCallRow>[];

const stepFields = [
  [isDbProvider, "provider"], [origin, "origin"],
  [requiredText, "step_id", "session_id", "agent_id", "tool_name"],
  [nullableString, "call_id", "turn_id", "mcp_server", "skill", "child_agent_id", "input_preview", "result_preview"],
  [nonnegativeInteger, "updated_at"],
  [nullableInteger, "started_at", "ended_at", "duration_ms", "input_bytes", "result_bytes"],
  [nullable(Number.isSafeInteger), "exit_code"],
  [nullable(oneOf("timestamps", "native", "hook")), "duration_source"],
  [oneOf("ok", "error", "cancelled", "running", "unknown"), "outcome"],
  [nullable(validSourceRef), "source_ref"], [nullable(validFileList), "files_affected"],
] satisfies FieldGroup<ToolStepRow>[];

const turnFields = [
  [isDbProvider, "provider"], [origin, "origin"],
  [requiredText, "turn_id", "session_id", "agent_id"],
  [nonnegativeInteger, "started_at", "updated_at"],
  [nullableInteger, "ended_at", "duration_ms", "ttft_ms", "compact_pre_tokens", "compact_post_tokens", "hook_ms", "tracker_hook_ms"],
  [oneOf("running", "completed", "aborted", "error"), "outcome"],
] satisfies FieldGroup<TurnRow>[];

const quotaFields = [
  [isDbProvider, "provider"], [requiredText, "account_key", "window_key"], [nullableString, "thread_id"],
  [epochMs, "observed_at"], [nullable(epochMs), "resets_at"],
  [oneOf("poll", "heartbeat", "rollout", "file"), "source"],
  [v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100, "used_percent"],
] satisfies FieldGroup<QuotaSampleRow>[];

const agentFields = [
  [optionalNullable(text), "link_parent_session_id", "link_parent_agent_id", "transcript_agent_id", "herdr_terminal", "model"],
  [optionalNullable(oneOf("agent_tool", "native_subagent", "exec_child", "herdr_child", "unknown")), "launch_method"],
  [optionalNullable(oneOf("exact", "strong", "guess")), "link_quality"],
  [optionalNullable(oneOf("work", "approval_review")), "kind"],
] satisfies FieldGroup<SyncAgentRow>[];

function checkFields(row: WireObject, groups: FieldGroup<WireObject>[]): string | null {
  for (const [check, ...fields] of groups) {
    for (const field of fields) {
      if (!check(row[field])) return `invalid ${field}`;
    }
  }
  return null;
}

/** Return only the public tombstone columns, with a canonical key for storage and lookups. */
export function projectSyncDeletion(row: unknown): SyncDeletionRow | string {
  if (!isObject(row)) return "row must be an object";
  const { table_name, row_key, deleted_at } = row;
  if (!text(table_name) || !Object.hasOwn(deletionKeyColumns, table_name)) return "invalid table_name";
  if (!nonnegativeInteger(deleted_at)) return "invalid deleted_at";
  const table = table_name as DeletionTable;
  try {
    return { table_name: table, row_key: encodeDeletionKey(table, readJson(row_key)), deleted_at };
  } catch {
    return "invalid row_key";
  }
}

/** Check wire values before SQLite can coerce them into another type. */
export function validateSyncRow(stream: SyncStream, row: unknown): string | null {
  if (!isObject(row)) return "row must be an object";
  if (stream.endsWith("_backfill") && row.origin !== "backfill") return "invalid origin";
  switch (stream) {
    case "model_calls":
    case "model_calls_backfill": {
      const error = checkFields(row, callFields);
      if (error) return error;
      const call = row as unknown as ModelCallRow;
      if (call.reasoning_tokens > call.output_tokens) return "invalid reasoning_tokens";
      if (call.cache_write_1h_tokens !== null && call.cache_write_1h_tokens > call.cache_write_tokens) return "invalid cache_write_1h_tokens";
      return validModelUsage(call) ? null : "invalid model_usage";
    }
    case "tool_steps":
    case "tool_steps_backfill": return checkFields(row, stepFields);
    case "turns":
    case "turns_backfill": return checkFields(row, turnFields);
    case "quota_samples": return checkFields(row, quotaFields);
    case "deletions": {
      const deletion = projectSyncDeletion(row);
      return typeof deletion === "string" ? deletion : null;
    }
    default: return validateLegacyRow(stream, row);
  }
}

/** Per-field size limits on the sync wire. Identity, name and path fields reject the request; free text and file lists are truncated. */
export const SYNC_LIMITS = {
  idBytes: 512, nameBytes: 256, pathBytes: 4096, previewCodePoints: 2000, textBytes: 65536, listEntries: 1000,
} as const;

/** id, name, path: reject when over. text, preview: truncate. files: a JSON string[] cut to its first entries; sourceRef: JSON with a path; rowKey: JSON [id, id]. */
type Bound = "id" | "name" | "path" | "text" | "preview" | "files" | "sourceRef" | "rowKey";
type BoundedStream = Exclude<SyncStream, `${string}_backfill`>;

const recordBounds = { provider: "name", origin: "name", session_id: "id", agent_id: "id", turn_id: "id", skill: "text", source_ref: "sourceRef" } as const;
const fieldBounds: Record<BoundedStream, Record<string, Bound>> = {
  sessions: { id: "id", status: "name", project: "path", cwd: "path", entrypoint: "name", provider: "name", metadata: "text" },
  agents: {
    id: "id", session_id: "id", parent_agent_id: "id", type: "name", subagent_type: "name", description: "text",
    status: "name", current_tool: "name", metadata: "text", launch_method: "name", link_quality: "name",
    link_parent_session_id: "id", link_parent_agent_id: "id", transcript_agent_id: "id", herdr_terminal: "id",
    model: "name", kind: "name",
  },
  events: {
    source_id: "id", agent_id: "id", session_id: "id", provider: "name", event_type: "name", tool_name: "name",
    summary: "text", content: "text", files_affected: "files",
  },
  token_usage: { session_id: "id", model: "name", provider: "name" },
  daily_usage: { date: "id", model: "name", project: "path" },
  model_calls: {
    ...recordBounds, call_id: "id", model: "name", granularity: "name", usage_quality: "name", latency_source: "name",
    attribution_plugin: "name", model_usage: "text", stop_reason: "text", service_tier: "text", speed: "text", preview: "preview",
  },
  tool_steps: {
    ...recordBounds, step_id: "id", call_id: "id", child_agent_id: "id", tool_name: "name", mcp_server: "name",
    duration_source: "name", outcome: "name", input_preview: "preview", result_preview: "preview", files_affected: "files",
  },
  turns: { ...recordBounds, outcome: "name" },
  quota_samples: { provider: "name", account_key: "id", window_key: "id", thread_id: "id", source: "name" },
  deletions: { table_name: "name", row_key: "rowKey" },
};
const rejectLimits = { id: SYNC_LIMITS.idBytes, name: SYNC_LIMITS.nameBytes, path: SYNC_LIMITS.pathBytes } as const;

const utf8Bytes = (value: string) => Buffer.byteLength(value, "utf8");

/** Cut to at most `max` UTF-8 bytes without splitting a character. */
function truncateBytes(value: string, max: number): string {
  if (value.length * 3 <= max || utf8Bytes(value) <= max) return value;
  const buffer = Buffer.from(value, "utf8");
  let end = max;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}

function truncateCodePoints(value: string, max: number): string {
  if (value.length <= max) return value;
  let count = 0;
  let end = 0;
  for (const char of value) {
    if (count === max) break;
    count++;
    end += char.length;
  }
  return value.slice(0, end);
}

export interface SyncBoundsError { status: 400 | 413; code: "INVALID_INPUT" | "BATCH_TOO_LARGE"; message: string }

/**
 * Enforce the request-wide row cap and the per-field size limits before any row is masked or stored.
 * Truncates free text in place; returns an error for anything that must reject the whole request.
 */
export function checkSyncBounds(payload: Record<string, unknown>, maxRows: number): SyncBoundsError | null {
  let total = 0;
  for (const stream of [...Object.keys(fieldBounds), "snapshots"]) {
    const rows = payload[stream];
    if (Array.isArray(rows)) total += rows.length;
  }
  if (total > maxRows) {
    return { status: 413, code: "BATCH_TOO_LARGE", message: `a sync request may carry at most ${maxRows} rows across all streams` };
  }
  const tooLarge = (where: string, limit: number): SyncBoundsError =>
    ({ status: 400, code: "INVALID_INPUT", message: `${where} exceeds ${limit} bytes` });

  for (const [stream, bounds] of Object.entries(fieldBounds)) {
    const rows = payload[stream];
    if (!Array.isArray(rows)) continue;
    for (let i = 0; i < rows.length; i++) {
      const row: unknown = rows[i];
      if (!isObject(row)) continue;
      for (const [field, bound] of Object.entries(bounds)) {
        const value = row[field];
        if (!text(value)) continue;
        const where = `${stream}[${i}].${field}`;
        switch (bound) {
          case "id": case "name": case "path":
            if (utf8Bytes(value) > rejectLimits[bound]) return tooLarge(where, rejectLimits[bound]);
            break;
          case "preview":
            row[field] = truncateCodePoints(value, SYNC_LIMITS.previewCodePoints);
            break;
          case "text":
            row[field] = truncateBytes(value, SYNC_LIMITS.textBytes);
            break;
          case "sourceRef": {
            const ref = readJson(value);
            if (isObject(ref) && text(ref.path) && utf8Bytes(ref.path) > SYNC_LIMITS.pathBytes) return tooLarge(`${where}.path`, SYNC_LIMITS.pathBytes);
            row[field] = truncateBytes(value, SYNC_LIMITS.textBytes);
            break;
          }
          case "rowKey": {
            const key = readJson(value);
            if (Array.isArray(key) && key.some(part => text(part) && utf8Bytes(part) > SYNC_LIMITS.idBytes)) return tooLarge(where, SYNC_LIMITS.idBytes);
            break;
          }
          case "files": {
            const files = readJson(value);
            if (!Array.isArray(files)) {
              row[field] = truncateBytes(value, SYNC_LIMITS.textBytes);
              break;
            }
            // Cut, never reject: a large Codex patch lists every file, and an entry can be a command line
            // rather than a path (the Claude hook records one). Rejecting either would stall the collector.
            const kept = files.slice(0, SYNC_LIMITS.listEntries);
            const capped = kept.map(entry => text(entry) ? truncateBytes(entry, SYNC_LIMITS.pathBytes) : entry);
            if (kept.length < files.length || capped.some((entry, j) => entry !== kept[j])) row[field] = JSON.stringify(capped);
            break;
          }
        }
      }
    }
  }
  return null;
}
