import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createSession, createEvent, getAnalyticsOverview, getSessionAnalytics, getDb, upsertMachineSnapshot } from "@/lib/db";
import { GET } from "@/app/api/monitor/current/route";
import { GET as legacyEvents } from "@/app/api/monitor/events/route";
import { GET as historicalStats } from "@/app/api/monitor/stats/route";
import type { FrontierSource } from "../frontier-types";
import { localFeed } from "../current";

const adapters = vi.hoisted(() => ({ grok: vi.fn<() => FrontierSource>(), ag: vi.fn<() => FrontierSource>() }));
vi.mock("../grok-live", () => ({ readGrokLive: adapters.grok, grokHookSessionIds: () => ["actual-grok-session"] }));
vi.mock("../antigravity-live", () => ({ readAntigravityLive: adapters.ag }));

const now = Date.now();
const request = (path: string) => new NextRequest("http://localhost/api/monitor/" + path);
beforeAll(() => {
  process.env.LLM_DATA_DIR = mkdtempSync(join(tmpdir(), "frontier-test-"));
  for (const provider of ["anthropic", "openai"] as const) {
    createSession({ id: provider, project: provider, status: "active", cwd: "", entrypoint: "cli", started_at: now, ended_at: null, metadata: null }, provider);
  }
  createSession({ id: "actual-grok-session", project: "hook copy", status: "active", cwd: "", entrypoint: "unknown", started_at: now, ended_at: null, metadata: null }, "anthropic");
  createEvent({ session_id: "actual-grok-session", agent_id: "hook-copy", event_type: "tool_call", timestamp: now, summary: "duplicate", content: null, tool_name: "read_file", files_affected: null }, "anthropic");
  createEvent({ session_id: "openai", agent_id: "codex", event_type: "stop", timestamp: now, summary: "Paused", content: "raw-private", tool_name: null, files_affected: null }, "openai");
  adapters.grok.mockReturnValue({ state: "ready", calls: [{ id: "1", sessionId: "abc", kind: "started", at: now, model: "grok" }] });
  adapters.ag.mockReturnValue({ state: "ready", calls: [{ id: "1", sessionId: "abc", kind: "completed", at: now, model: "gemini" }] });
});

describe("four-provider current monitor", () => {
  it("reads each provider independently, with matching sessions, event counts and working state", async () => {
    const {data} = await GET(request("current")).json();
    expect(data.feeds.map((f: {provider: string}) => f.provider)).toEqual(["anthropic", "openai", "grok", "antigravity"]);
    const [claude, codex, grok, ag] = data.feeds;
    expect(claude.sessions).toHaveLength(1);
    expect(claude.events).toHaveLength(0);
    expect(codex.eventCount).toBe(1);
    expect(codex.events[0].content).toBeNull();
    expect(grok.agents[0]).toMatchObject({status:"working",provider:"grok"});
    expect(ag.sessions).toEqual([]);
    expect(ag.events[0]).toMatchObject({event_type:"model_completed",provider:"antigravity"});
    expect(grok.events[0].id).not.toBe(ag.events[0].id);
  });
  it("honors individual filters, machine scope, source failure and invalid provider", async () => {
    expect((await GET(request("current?provider=grok")).json()).data.feeds).toHaveLength(1);
    expect((await GET(request("current?machine=edge&provider=antigravity")).json()).data.feeds[0]).toMatchObject({state:"missing", events:[]});
    adapters.grok.mockImplementationOnce(() => {throw new Error("private failure");});
    const result = await GET(request("current")).json();
    expect(result.data.feeds[2]).toMatchObject({state:"error",events:[]});
    expect(result.data.feeds[3].state).toBe("ready");
    expect(JSON.stringify(result)).not.toContain("private failure");
    expect(GET(request("current?provider=other")).status).toBe(400);
    expect(GET(request("current?machine=bad%2Fid")).status).toBe(400);
  });
  it("shows remote pending calls with machine-specific ids and merges all-machine events", async () => {
    const liveAt = Date.now();
    upsertMachineSnapshot({ id: "edge" }, "monitor_live", now, JSON.stringify({
      grok: { state: "ready", calls: [
        { id: "1", sessionId: "abc", kind: "started", at: liveAt, model: "grok" },
        ...Array.from({ length: 149 }, (_, i) => ({ id: String(i + 2), sessionId: "abc", kind: "completed", at: liveAt - i - 1, model: "grok" })),
      ] },
      antigravity: null,
    }));
    const remote = (await GET(request("current?machine=edge&provider=grok")).json()).data.feeds[0];
    expect(remote.agents[0]).toMatchObject({ machine_id: "edge", id: "grok:edge:abc", status: "working" });
    expect(remote.events[0]).toMatchObject({ id: "grok:edge:1", session_id: "grok:edge:abc", agent_id: "grok:edge:abc" });
    expect(remote.sessions[0]).toMatchObject({ machine_id: "edge", session_id: "grok:edge:abc", event_count: 150 });
    expect(remote.eventCount).toBe(150);
    expect(remote.events).toHaveLength(100);
    const merged = (await GET(request("current?provider=grok")).json()).data.feeds[0];
    expect(merged.agents.map((agent: {id: string}) => agent.id)).toEqual(["grok:abc", "grok:edge:abc"]);
    expect(merged.sessions).toHaveLength(2);
    expect(merged.eventCount).toBe(151);
    expect(merged.lastSeenAt).toBe(liveAt);
    expect(merged.events.map((event: {timestamp: number}) => event.timestamp))
      .toEqual([...merged.events.map((event: {timestamp: number}) => event.timestamp)].sort((a, b) => b - a));
    expect(merged.events).toHaveLength(100);
    getDb().prepare("UPDATE machine_snapshots SET received_at = ? WHERE machine_id = ? AND kind = ?")
      .run(Date.now() - 300_001, "edge", "monitor_live");
    const stale = (await GET(request("current?machine=edge&provider=grok")).json()).data.feeds[0];
    expect(stale).toMatchObject({ state: "missing", events: [], agents: [] });
  });
  it("counts a Grok session once across historical providers when it also fired the Claude hook", () => {
    const overview = getAnalyticsOverview(now - 1000, now + 1000, "anthropic");
    expect(overview.session_count).toBe(1);
    const list = getSessionAnalytics(now - 1000, now + 1000, "started_at", "desc", 20, 0);
    expect(list).toHaveLength(2);
  });
  it("keeps simultaneous calls within one observed session, and tool-only activity out of active counts", () => {
    const feed = localFeed("antigravity", {state:"ready",calls:[
      {id:"a",sessionId:"s",kind:"started",at:now-5,model:"x"}, {id:"b",sessionId:"s",kind:"started",at:now,model:"y"},
      {id:"c",sessionId:"t",kind:"tool_result",at:now,model:null,tool:"read"},
    ]});
    expect(feed.sessions).toHaveLength(1);
    expect(feed.agents).toHaveLength(1);
    expect(feed.eventCount).toBe(3);
  });
  it("never returns another provider from an explicit legacy filter", async () => {
    const recent = await (await legacyEvents(request("events?scope=current&provider=grok"))).json();
    expect(recent.data.map((e:{provider:string})=>e.provider)).toEqual(["grok"]);
    const past = await (await legacyEvents(request("events?provider=grok"))).json();
    expect(past.data).toEqual([]);
    expect((await historicalStats(request("stats?provider=antigravity"))).status).toBe(422);
  });
});
