"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import type { AgentEvent, ApiResponse } from "@/types";
import type { MonitorAgent, MonitorEvent, MonitorFilter, MonitorSnapshot } from "@/lib/monitor/frontier-types";
import { ALL_MACHINES } from "@/components/ui/MachineFilter";

async function fetcher<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" });
  const body: ApiResponse<T> = await res.json();
  if (!res.ok || !body.success || !body.data) throw new Error(body.error?.message ?? "Activity unavailable");
  return body.data;
}

export const agentKey = (a: Pick<MonitorAgent, "machine_id" | "id" | "provider">) =>
  JSON.stringify([a.provider, a.machine_id, a.id]);

export function useAgentMonitor() {
  const [provider, setProvider] = useState<MonitorFilter>("all");
  const [machine, setMachine] = useState(ALL_MACHINES);
  const [connected, setConnected] = useState(false);
  const [expanded, setExpanded] = useState<Map<string, MonitorEvent[]>>(new Map());
  const suffix = machine === ALL_MACHINES ? "" : `?machine=${encodeURIComponent(machine)}`;
  const { data, isLoading, error, mutate } = useSWR<MonitorSnapshot>(`/api/monitor/current${suffix}`, fetcher, {
    refreshInterval: 4_000, dedupingInterval: 1_000, errorRetryInterval: 4_000,
  });

  // Hooks stream through SSE. Grok Build and Antigravity are file-backed, so the
  // snapshot also refreshes while SSE is quiet. Reconnecting refreshes immediately.
  const refresh = useRef(mutate);
  useEffect(() => { refresh.current = mutate; }, [mutate]);
  useEffect(() => {
    const stream = new EventSource("/api/monitor/stream");
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    function invalidate() {
      if (scheduled !== undefined || document.hidden) return;
      scheduled = setTimeout(() => { scheduled = undefined; void refresh.current(); }, 500);
    }
    stream.addEventListener("connected", () => { setConnected(true); invalidate(); });
    stream.addEventListener("message", invalidate);
    stream.onerror = () => setConnected(false);
    return () => { clearTimeout(scheduled); stream.close(); };
  }, []);

  const view = useMemo(() => {
    const feeds = (data?.feeds ?? []).filter(f => provider === "all" || f.provider === provider);
    const sessions = feeds.flatMap(f => f.sessions).sort((a, b) => b.last_activity - a.last_activity);
    const agents = feeds.flatMap(f => f.agents).sort((a, b) =>
      Number(b.status === "working") - Number(a.status === "working") || b.started_at - a.started_at);
    const recentActivity = feeds.flatMap(f => f.events).sort((a, b) => b.timestamp - a.timestamp);
    return { feeds, sessions, agents, recentActivity,
      currentEventCount: feeds.reduce((n, f) => n + f.eventCount, 0),
      workingAgents: agents.filter(a => a.status === "working"), idleAgents: agents.filter(a => a.status === "idle") };
  }, [data, provider]);

  const events = useMemo(() => {
    const timelines = new Map<string, MonitorEvent[]>();
    for (const agent of view.agents) {
      const key = agentKey(agent);
      const hydrated = expanded.get(key) ?? [];
      const recent = view.recentActivity.filter(e => e.provider === agent.provider && e.agent_id === agent.id && e.machine_id === agent.machine_id);
      const byId = new Map([...hydrated, ...recent].map(e => [e.id, e]));
      timelines.set(key, [...byId.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-200));
    }
    return timelines;
  }, [expanded, view]);

  const fetchAgentEvents = useCallback(async (agent: MonitorAgent) => {
    if (agent.provider === "grok" || agent.provider === "antigravity") return;
    const url = `/api/monitor/events/${encodeURIComponent(agent.id)}?limit=200&order=desc&machine=${encodeURIComponent(agent.machine_id)}`;
    try {
      const fetched = await fetcher<AgentEvent[]>(url);
      setExpanded(prev => new Map(prev).set(agentKey(agent), fetched));
    } catch { /* The live timeline remains available during a failed history fetch. */ }
  }, []);

  const reset = useCallback(() => setExpanded(new Map()), []);
  return { ...view, provider, setProvider, machine, setMachine, events, connected,
    observedAt: data?.observedAt, loading: isLoading && !data, error: Boolean(error),
    fetchAgentEvents, refetchAll: () => { void mutate(); }, reset };
}
