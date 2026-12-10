import type { AgentEvent, AgentRecord, AgentSession, DbProvider } from "@/types";

export interface FrontierCall {
  id: string;
  sessionId: string;
  model: string | null;
  kind: "started" | "completed" | "cancelled" | "failed" | "tool_call" | "tool_result";
  at: number;
  startedAt?: number;
  tool?: string;
}

export interface FrontierSource {
  state: "ready" | "missing" | "error";
  calls: FrontierCall[];
}

export type LocalProvider = "grok" | "antigravity";
export type MonitorProvider = DbProvider | LocalProvider;
export type MonitorFilter = "all" | MonitorProvider;
export const MONITOR_PROVIDERS = ["anthropic", "openai", "grok", "antigravity"] as const;
export const MONITOR_LABELS: Record<MonitorProvider, string> = {
  anthropic: "Claude", openai: "OpenAI", grok: "Grok", antigravity: "Antigravity",
  xai: "Grok", google: "Antigravity",
};
export type MonitorEvent = Omit<AgentEvent, "provider" | "id" | "event_type"> & {
  id: number | string;
  provider: MonitorProvider;
  event_type: AgentEvent["event_type"] | "model_started" | "model_completed" | "turn_started" | "turn_completed" | "turn_cancelled";
};
export type MonitorAgent = Omit<AgentRecord, "provider"> & { provider?: MonitorProvider };
export type MonitorSession = Omit<AgentSession, "provider"> & { provider?: MonitorProvider };
export interface MonitorFeed {
  provider: MonitorProvider;
  state: FrontierSource["state"] | "local-only";
  lastSeenAt: number | null;
  agents: MonitorAgent[];
  sessions: MonitorSession[];
  events: MonitorEvent[];
  eventCount: number;
}
export interface MonitorSnapshot {
  observedAt: number;
  feeds: MonitorFeed[];
}

export const MONITOR_EVENT_LABELS: Record<string, string> = {
  model_started: "Model call started", model_completed: "Model call completed",
  turn_started: "Turn started", turn_completed: "Turn completed",
  turn_cancelled: "Turn cancelled",
  tool_call: "Tool Call",
  tool_result: "Result",
  subagent_start: "Subagent Started",
  subagent_stop: "Subagent Done",
  stop: "Paused",
  session_start: "Session Start",
  session_end: "Session End",
  notification: "Notification",
  compaction: "Compaction",
  error: "Error",
};
