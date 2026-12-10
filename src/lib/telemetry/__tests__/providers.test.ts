import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, assertType, beforeAll, expect, it, vi } from "vitest";
import { ProviderBadge } from "@/components/ui/ProviderFilter";
import { MONITOR_LABELS, MONITOR_PROVIDERS } from "@/lib/monitor/frontier-types";
import { readProvider } from "@/lib/provider-param";
import { validateSyncRow } from "@/lib/sync/types";
import type {
  AgentLink, AgentRecord, FileIngestRow, LaunchInfo, ModelCallRow,
  QuotaSampleRow, RowOrigin, SourceRef, ToolStepRow, TurnRow,
} from "@/types";

const timestamp = 1_800_000_000_000;
const origin: RowOrigin = "live";
const sourceRef: SourceRef = { path: "sessions/example.jsonl", offset: 0, line: 1 };
const common = {
  provider: "anthropic",
  session_id: "example-session",
  agent_id: "example-agent",
  origin,
  updated_at: timestamp,
} as const;

assertType<ModelCallRow>({
  ...common,
  call_id: "example-call",
  turn_id: null,
  granularity: "call",
  request_count: null,
  model_usage: null,
  model: "example-model",
  started_at: null,
  ended_at: timestamp,
  latency_ms: null,
  latency_source: null,
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  cache_write_1h_tokens: null,
  reasoning_tokens: 0,
  usage_quality: "none",
  stop_reason: null,
  skill: null,
  attribution_plugin: null,
  service_tier: null,
  speed: null,
  context_tokens: null,
  context_window: null,
  preview: null,
  source_ref: JSON.stringify(sourceRef),
});
assertType<ToolStepRow>({
  ...common,
  step_id: "example-step",
  call_id: null,
  turn_id: null,
  tool_name: "Read",
  mcp_server: null,
  skill: null,
  child_agent_id: null,
  started_at: null,
  ended_at: null,
  duration_ms: null,
  duration_source: null,
  outcome: "unknown",
  exit_code: null,
  input_preview: null,
  result_preview: null,
  input_bytes: null,
  result_bytes: null,
  files_affected: null,
  source_ref: null,
});
assertType<TurnRow>({
  ...common,
  turn_id: "example-turn",
  started_at: timestamp,
  ended_at: null,
  duration_ms: null,
  ttft_ms: null,
  outcome: "running",
  compact_pre_tokens: null,
  compact_post_tokens: null,
  hook_ms: null,
  tracker_hook_ms: null,
});
assertType<QuotaSampleRow>({
  provider: "openai",
  account_key: "example-account",
  window_key: "codex:10080m",
  used_percent: 0,
  resets_at: null,
  observed_at: timestamp,
  source: "rollout",
  thread_id: null,
});
assertType<AgentLink>({
  launch_method: "herdr_child",
  link_quality: "strong",
  link_parent_session_id: "example-parent-session",
  link_parent_agent_id: null,
});
assertType<LaunchInfo>({ started_at: timestamp });
assertType<FileIngestRow>({
  provider: "google",
  file_path: "example.jsonl",
  byte_offset: 0,
  file_size: 0,
  mtime_ms: timestamp,
  state: null,
  last_seen_at: timestamp,
  status: "active",
});
assertType<Pick<AgentRecord,
  "launch_method" | "link_quality" | "link_parent_session_id" | "link_parent_agent_id" |
  "transcript_agent_id" | "herdr_terminal" | "model" | "kind"
>>({
  launch_method: null,
  link_quality: null,
  link_parent_session_id: null,
  link_parent_agent_id: null,
  transcript_agent_id: null,
  herdr_terminal: null,
  model: null,
  kind: "approval_review",
});

let dataDir: string;
let db: typeof import("@/lib/db");
let processMonitorEvent: typeof import("@/lib/monitor-ingest").processMonitorEvent;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "telemetry-providers-"));
  vi.stubEnv("LLM_DATA_DIR", dataDir);
  db = await import("@/lib/db");
  ({ processMonitorEvent } = await import("@/lib/monitor-ingest"));
});

afterAll(() => {
  db?.getDb().close();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

it("recognizes four database providers", () => {
  for (const [id, label] of [
    ["anthropic", "Claude"], ["openai", "OpenAI"], ["xai", "Grok"], ["google", "Antigravity"],
  ] as const) {
    expect(readProvider(new URL("http://x/?provider=" + id))).toBe(id);
    expect(MONITOR_LABELS[id]).toBe(label);
    expect(renderToStaticMarkup(createElement(ProviderBadge, { provider: id }))).toContain(label);

    const sessionId = `session-${id}`;
    const agentId = `agent-${id}`;
    const event = {
      agent_id: agentId, session_id: sessionId, provider: id, event_type: "session_start", timestamp,
    };
    expect(validateSyncRow("sessions", {
      id: sessionId, provider: id, status: "active", project: "test", cwd: "/test", entrypoint: "cli",
      started_at: timestamp, ended_at: null, updated_at: timestamp, metadata: null,
    })).toBeNull();
    expect(validateSyncRow("events", {
      ...event, source_id: `event-${id}`, tool_name: null, summary: null, content: null, files_affected: null,
    })).toBeNull();
    expect(validateSyncRow("token_usage", {
      session_id: sessionId, provider: id, model: "example-model", input_tokens: 1, output_tokens: 2,
      cache_read_tokens: 0, cache_write_tokens: 0, cost: 0, updated_at: timestamp,
    })).toBeNull();

    processMonitorEvent(event);
    expect(db.getSession(sessionId)?.provider).toBe(id);
    expect(db.listEvents(agentId)).toMatchObject([{ session_id: sessionId, provider: id }]);
  }
  expect(readProvider(new URL("http://x/?provider=all"))).toBeUndefined();
  expect(MONITOR_PROVIDERS).toEqual(["anthropic", "openai", "grok", "antigravity"]);
});
