import type { ModelCallRow, QuotaSampleRow, ToolStepRow, TurnRow } from "@/types";

const common = {
  provider: "anthropic", session_id: "s", agent_id: "s", origin: "live", updated_at: 100,
} as const;

export function call(overrides: Partial<ModelCallRow> = {}): ModelCallRow {
  return {
    ...common, call_id: "c", turn_id: null, granularity: "call", model: "m",
    started_at: null, ended_at: 100, latency_ms: null, latency_source: null,
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
    cache_write_1h_tokens: null, reasoning_tokens: 0, usage_quality: "exact",
    request_count: null, model_usage: null, stop_reason: null, skill: null,
    attribution_plugin: null, service_tier: null, speed: null, context_tokens: null,
    context_window: null, preview: null, source_ref: null, ...overrides,
  };
}

export function step(overrides: Partial<ToolStepRow> = {}): ToolStepRow {
  return {
    ...common, step_id: "k", call_id: null, turn_id: null, tool_name: "Read",
    mcp_server: null, skill: null, child_agent_id: null, started_at: null, ended_at: null,
    duration_ms: null, duration_source: null, outcome: "unknown", exit_code: null,
    input_preview: null, result_preview: null, input_bytes: null, result_bytes: null,
    files_affected: null, source_ref: null, ...overrides,
  };
}

export function turn(overrides: Partial<TurnRow> = {}): TurnRow {
  return {
    ...common, turn_id: "s:t", started_at: 100, ended_at: null, duration_ms: null,
    ttft_ms: null, outcome: "running", compact_pre_tokens: null, compact_post_tokens: null,
    hook_ms: null, tracker_hook_ms: null, ...overrides,
  };
}

export function sample(overrides: Partial<QuotaSampleRow> = {}): QuotaSampleRow {
  return {
    provider: "openai", account_key: "default", window_key: "codex:10080m", used_percent: 12.5,
    resets_at: null, observed_at: 1000, source: "rollout", thread_id: null, ...overrides,
  };
}
