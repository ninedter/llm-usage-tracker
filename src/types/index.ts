export type ProviderId = "claude" | "openai" | "grok" | "antigravity";

export type UsageLevel = "safe" | "moderate" | "critical";

// --- Credentials ---

export interface ClaudeCredentials {
  sessionKey?: string;
  organizationId?: string;
}

export interface CredentialStore {
  claude?: ClaudeCredentials;
}

// --- Usage Data ---

export interface UsageWindow {
  tokensUsed: number;
  tokenLimit: number;
  percentage: number;
  resetTime: string | null;
  level: UsageLevel;
}

export interface ModelUsage {
  modelId: string;
  modelName: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost?: number;
  requestCount?: number;
  utilization?: number; // 0-100, from per-model usage buckets
  level?: UsageLevel;
}

// Money in major units (dollars, not cents); currency is an upper-case ISO code.
export interface MoneyAmount {
  amount: number;
  currency: string;
}

// Claude "extra usage": metered overage billed after the plan's included usage.
export interface ClaudeExtraUsage {
  enabled: boolean;
  currency: string; // default "USD"
  monthlyLimit: number | null; // null = no cap
  used: number; // 0 when upstream omits it
  remaining: number | null; // max(0, monthlyLimit - used); null when no cap
  percentage: number | null; // upstream utilization if finite, else used/limit*100, else null
  level: UsageLevel; // getUsageLevel(percentage ?? 0)
  outOfCredits: boolean; // spend-limit out_of_credits, else percentage >= 100
}

// --- Provider-specific Usage ---

export interface QuotaObservation {
  account_key: string;
  observed_at: number;
  windows: Pick<QuotaSampleRow, "window_key" | "used_percent" | "resets_at">[];
}

export interface ClaudeUsageData {
  /** Internal receipt, stripped by the usage service. */
  quotaObservation?: QuotaObservation;
  session: UsageWindow | null; // null when no active session window is reported
  hideSessionWindow?: boolean; // display preference; upstream session metrics are retained
  weekly: UsageWindow;
  modelBreakdown: ModelUsage[];
  extraUsage: ClaudeExtraUsage | null;
  prepaidBalance: MoneyAmount | null;
  cloudCredits: ClaudeCloudCredits | null;
  resetCreditsAvailable: number | null;
  resetCredits: ResetCredit[];
  lastUpdated: string;
}

export interface ClaudeCloudCredits {
  expired: boolean;
  total: number;
  used: number;
  remaining: number;
  currency: string;
  percentage: number; // used, 0-100
  expiresAt: string | null;
  level: UsageLevel;
}

// Rate-limit windows vary by plan (some have only a weekly window,
// Plus/Pro also have a 5-hour window), so they're a list rather than
// fixed session/weekly fields.
export interface OpenAIRateWindow {
  label: string;
  windowSeconds: number;
  percentage: number;
  resetTime: string | null;
  level: UsageLevel;
}

// A granted limit reset (spent to clear a hit limit early)
export interface ResetCredit {
  id: string;
  title: string;
  detail?: string;
  expiresAt: string | null;
}

export type OpenAIResetCredit = ResetCredit;

export interface OpenAICredits {
  hasCredits: boolean;
  unlimited: boolean;
  balance: number | null; // credits; null when absent, non-finite, or <= 0
}

export interface OpenAIUsageData {
  /** Internal receipt, stripped by the usage service. */
  quotaObservation?: QuotaObservation;
  planType: string;
  windows: OpenAIRateWindow[];
  featureLimits: OpenAIRateWindow[];
  // Rate-limit reset credits (null when the plan doesn't expose them)
  resetCreditsAvailable: number | null;
  resetCredits: OpenAIResetCredit[];
  credits: OpenAICredits | null; // null when wham/usage has no credits object
  creditsDepleted: boolean; // rate_limit_reached_type ends with "credits_depleted"
  lastUpdated: string;
}

export interface GrokUsageData {
  source?: { machineId: string; label: string | null };
  planName: string;
  planLabel: string;
  weekly: UsageWindow | null;
  windowReset: boolean;
  isTrial: boolean;
  onDemand: { used: number; limit: number | null; currency: string } | null;
  readAt: string;
  stale: boolean;
  lastUpdated: string;
}

export interface AntigravityQuota {
  name: string;
  remainingPercent: number | null;
  remainingAmount: number | null;
  resetTime: string | null;
  disabled: boolean;
}

export interface AntigravityHistorySource {
  surface: "app" | "ide" | "cli";
  state: "ok" | "empty" | "unreadable";
  conversations: number;
  steps: number;
}

export interface AntigravityUsageData {
  source?: { machineId: string; label: string | null };
  quota?: {
    observedAt: string;
    source: string;
    quotas: AntigravityQuota[];
  };
  invocationSummary?: {
    calls: number;
    medianMs: number;
    p95Ms: number;
    lastCompletedAt: string;
  };
  history: {
    conversations: number;
    steps: number;
    surfaces?: AntigravityHistorySource[];
    lastActivity: string | null;
    observedAt: string;
  } | null;
  session: {
    model: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    contextPercent: number | null;
    quotas: AntigravityQuota[];
    observedAt: string;
  } | null;
  warnings: string[];
}

// --- API Responses ---

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
  };
}

export interface ProviderHealthEntry {
  configured: boolean;
  connected: boolean;
  error?: string;
  code?: "MISSING_CREDENTIALS" | "MISSING_SOURCE" | "AUTH_EXPIRED" | "FETCH_ERROR";
}

export interface ProviderHealth {
  claude: ProviderHealthEntry;
  openai: ProviderHealthEntry;
  grok: ProviderHealthEntry;
  antigravity: ProviderHealthEntry;
}

// --- Agent Monitor ---

export type AgentStatus = "idle" | "working" | "completed" | "failed" | "cancelled" | "archived";
export type AgentEventType =
  | "tool_call"
  | "tool_result"
  | "content"
  | "status_change"
  | "error"
  | "session_start"
  | "session_end"
  | "stop"
  | "notification"
  | "subagent_start"
  | "subagent_stop"
  | "compaction";

// DB-row provider discriminator. Distinct from
// ProviderId above (which uses 'claude' and drives the dashboard usage
// cards) — this is the value stored in sessions/agent_events/token_usage.
export type DbProvider = "anthropic" | "openai" | "xai" | "google";

export type RowOrigin = "live" | "backfill";

export interface SourceRef {
  path: string; // Relative to the provider root.
  offset: number;
  line: number;
}

export interface ModelCallRow {
  provider: DbProvider;
  call_id: string;
  session_id: string;
  agent_id: string;
  turn_id: string | null;
  granularity: "call" | "turn";
  request_count: number | null; // NULL has an effective count of 1. A Grok turn can report modelCalls.
  model_usage: string | null; // JSON per-model token split when available.
  model: string;
  started_at: number | null;
  ended_at: number;
  latency_ms: number | null;
  latency_source: "api_request" | "turn_api_duration" | "hook" | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number | null;
  reasoning_tokens: number;
  usage_quality: "exact" | "delta" | "none";
  stop_reason: string | null;
  skill: string | null;
  attribution_plugin: string | null;
  service_tier: string | null;
  speed: string | null;
  context_tokens: number | null;
  context_window: number | null;
  preview: string | null;
  source_ref: string | null;
  origin: RowOrigin;
  updated_at: number;
}

export interface ToolStepRow {
  provider: DbProvider;
  step_id: string;
  session_id: string;
  agent_id: string;
  call_id: string | null;
  turn_id: string | null;
  tool_name: string;
  mcp_server: string | null;
  skill: string | null;
  child_agent_id: string | null;
  started_at: number | null;
  ended_at: number | null;
  duration_ms: number | null;
  duration_source: "timestamps" | "native" | "hook" | null;
  outcome: "ok" | "error" | "cancelled" | "running" | "unknown";
  exit_code: number | null;
  input_preview: string | null;
  result_preview: string | null;
  input_bytes: number | null;
  result_bytes: number | null;
  files_affected: string | null;
  source_ref: string | null;
  origin: RowOrigin;
  updated_at: number;
}

export interface TurnRow {
  provider: DbProvider;
  turn_id: string;
  session_id: string;
  agent_id: string;
  started_at: number;
  ended_at: number | null;
  duration_ms: number | null;
  ttft_ms: number | null;
  outcome: "running" | "completed" | "aborted" | "error";
  compact_pre_tokens: number | null;
  compact_post_tokens: number | null;
  hook_ms: number | null;
  tracker_hook_ms: number | null;
  origin: RowOrigin;
  updated_at: number;
}

export interface QuotaSampleRow {
  provider: DbProvider;
  account_key: string;
  window_key: string;
  used_percent: number;
  resets_at: number | null;
  observed_at: number;
  source: "poll" | "heartbeat" | "rollout" | "file";
  thread_id: string | null;
}

export interface AgentLink {
  launch_method: "agent_tool" | "native_subagent" | "exec_child" | "herdr_child" | "unknown";
  link_quality: "exact" | "strong" | "guess";
  link_parent_session_id: string | null;
  link_parent_agent_id: string | null;
}

export interface LaunchInfo {
  claude_code_session_id?: string;
  claude_pid?: number;
  claude_ancestor_pid?: number;
  hc_terminal_id?: string;
  hc_parent_terminal?: string;
  entrypoint?: string;
  host?: string;
  cwd?: string;
  started_at: number;
}

export interface FileIngestRow {
  provider: DbProvider;
  file_path: string;
  byte_offset: number;
  file_size: number;
  mtime_ms: number;
  state: string | null;
  last_seen_at: number;
  status: "active" | "done" | "missing";
}

export interface SessionRecord {
  id: string;
  // Which machine reported this session. `local` for anything written by the
  // in-process watchers or the unauthenticated local monitor path; a stable
  // edge-supplied id for anything that arrived over /api/ingest/v1.
  machine_id: string;
  // Display name the edge sent with its last batch, if any.
  machine_label: string | null;
  status: "active" | "completed" | "error" | "abandoned";
  project: string;
  cwd: string;
  entrypoint: string;
  provider: DbProvider;
  started_at: number;
  ended_at: number | null;
  updated_at: number;
  metadata: string | null; // JSON string
}

export interface AgentRecord {
  // Inherited from the agent's session (agents has no provider column of its
  // own). Present on listAgents() rows; absent on plain SELECT * lookups.
  provider?: DbProvider;
  id: string;
  machine_id: string;
  session_id: string;
  parent_agent_id: string | null;
  type: string; // "main" | "subagent" | agent subtype
  subagent_type: string | null; // e.g. "Explore", "code-reviewer", etc.
  description: string;
  status: AgentStatus;
  current_tool: string | null;
  started_at: number;
  ended_at: number | null;
  metadata: string | null; // JSON string
  created_at: number;
  launch_method?: AgentLink["launch_method"] | null;
  link_quality?: AgentLink["link_quality"] | null;
  link_parent_session_id?: string | null;
  link_parent_agent_id?: string | null;
  transcript_agent_id?: string | null;
  herdr_terminal?: string | null;
  model?: string | null;
  kind?: "work" | "approval_review" | null;
}

export interface AgentEvent {
  id: number;
  agent_id: string;
  session_id: string;
  machine_id: string;
  provider: DbProvider;
  source_id: string | null; // Codex dedup key (call_id, or file+lineOffset); null for Claude events
  event_type: AgentEventType;
  tool_name: string | null;
  summary: string | null;
  content: string | null;
  files_affected: string | null; // JSON array string
  timestamp: number;
  created_at: number;
}

export interface TokenUsage {
  machine_id: string;
  session_id: string;
  model: string;
  provider: DbProvider;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost: number;
  updated_at: number;
}

// One machine known to the hub, for the monitor's machine filter.
export interface MachineSummary {
  id: string;
  label: string | null;
  last_seen_at: number;
  last_sync_at: number | null;
}

export type SyncStream =
  | "sessions" | "agents" | "events" | "token_usage" | "daily_usage"
  | "model_calls" | "model_calls_backfill" | "tool_steps" | "tool_steps_backfill"
  | "turns" | "turns_backfill" | "quota_samples" | "deletions";
export type SnapshotKind = "grok_sessions" | "antigravity" | "grok_usage" | "antigravity_usage" | "monitor_live";
export interface CollectorStatus {
  hub_url: string;
  machine_id: string;
  state: "ok" | "syncing" | "backoff" | "halted";
  interval_minutes: number;
  last_success_at: number | null;
  next_sync_at: number | null;
  live_enabled: boolean;
  last_live_at: number | null;
  live_requests_total: number;
  last_error: string | null;
  rejected_total: number;
  snapshot_warnings: string[];
}

export interface SyncCursor {
  seq: number;
  rowid: number;
}

export interface StoredSnapshot {
  machine_id: string;
  label: string | null;
  kind: SnapshotKind;
  generated_at: number;
  received_at: number;
  payload: unknown;
}

// GET /api/hub-info — runtime config the browser can't read from the bundle.
export interface HubInfo {
  hub_url: string;
  collector: CollectorStatus | null;
}

// Result of one POST /api/ingest/v1 batch.
export interface IngestResult {
  machine_id: string;
  accepted: number;
  duplicates: number;
}

// Per-file tail cursor for the Codex rollout watcher (backfill + live poll)
export interface CodexIngestRow {
  telemetry_state?: string | null;
  file_path: string;
  byte_offset: number;
  thread_id: string | null;
  last_seen_at: number;
  status: "active" | "done";
}

export interface AgentSession {
  session_id: string;
  machine_id: string;
  machine_label: string | null;
  status: string;
  project: string;
  entrypoint: string;
  provider?: DbProvider;
  agent_count: number;
  working_count: number;
  subagent_count: number;
  event_count: number;
  total_cost: number;
  first_started: number;
  last_activity: number;
}

export interface AgentWithEvents extends AgentRecord {
  events: AgentEvent[];
  children?: AgentRecord[];
}

export interface MonitorStats {
  total_sessions: number;
  active_sessions: number;
  total_agents: number;
  working_agents: number;
  total_events: number;
  events_today: number;
  total_cost: number;
}

// --- Analytics ---

export interface AnalyticsOverview {
  total_cost: number;
  cost_change_pct: number;
  session_count: number;
  avg_session_duration_ms: number;
  total_input_tokens: number;
  total_output_tokens: number;
  top_model: string;
  /** Top model's share of the period — of cost when cost is tracked, else of tokens. */
  top_model_pct: number;
  tool_call_count: number;
  tool_success_rate: number;
}

export interface TrendPoint {
  date: string;
  cost: number;
  tokens: number;
  events: number;
  sessions: number;
}

export interface SessionAnalyticRow {
  session_id: string;
  machine_id: string;
  project: string;
  entrypoint: string;
  status: string;
  duration_ms: number;
  total_tokens: number;
  cost: number;
  tool_count: number;
  started_at: number;
}

export interface ToolAnalyticEntry {
  tool_name: string;
  call_count: number;
  success_count: number;
  failure_count: number;
  success_rate: number;
  avg_duration_ms: number;
}

export interface ToolTimelinePoint {
  tool_name: string;
  timestamp: number;
  success: boolean;
  duration_ms: number;
}

export interface ToolAnalytics {
  tools: ToolAnalyticEntry[];
  timeline: ToolTimelinePoint[];
}

export interface FileEntry {
  file_path: string;
  directory: string;
  file_name: string;
  modification_count: number;
  tools_used: string[];
  tool_breakdown: Record<string, number>;
}

export interface FileAnalytics {
  files: FileEntry[];
  directories: { directory: string; total_modifications: number }[];
}

export interface ModelEntry {
  model: string;
  cost: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

export interface ModelTrendPoint {
  date: string;
  model: string;
  cost: number;
  tokens: number;
}

export interface ModelAnalytics {
  models: ModelEntry[];
  trend: ModelTrendPoint[];
}

export interface HeatmapCell {
  dow: number; // 0 = Sunday … 6 = Saturday (SQLite %w)
  hour: number; // 0-23 local time
  events: number;
}

export interface ProjectUsage {
  project: string;
  sessions: number;
  events: number;
  tool_calls: number;
  active_days: number;
  last_active: number;
}

export interface UsageInsightStats {
  active_days: number;
  total_days: number;
  current_streak: number;
  busiest_day: { date: string; events: number } | null;
  peak_hour: { hour: number; events: number } | null;
  longest_session_ms: number;
  avg_events_per_session: number;
  explore_calls: number;
  modify_calls: number;
  top_tool: string | null;
}

export interface UsageInsights {
  heatmap: HeatmapCell[];
  projects: ProjectUsage[];
  stats: UsageInsightStats;
}

// --- Data Management / Purge ---

export interface StorageInfo {
  db_bytes: number;
  wal_bytes: number;
  counts: {
    sessions: number;
    agents: number;
    agent_events: number;
    token_usage: number;
    daily_usage: number;
  };
  oldest_ms: number | null;
  newest_ms: number | null;
}

export interface PurgeCounts {
  sessions: number;
  agents: number;
  events: number;
  token_usage: number;
  model_calls: number;
  tool_steps: number;
  turns: number;
}

export interface PurgeResult {
  deleted: PurgeCounts;
  bytes_freed: number;
  daily_usage_cleared?: number; // set only by a full "Everything" wipe
}

export interface RetentionPolicy {
  enabled: boolean;
  days: number;
  last_purge_at: number | null;
}
