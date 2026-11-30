import { describe, expect, it } from "vitest";
import type { FrontierCall } from "@/lib/monitor/frontier-types";
import { ageRemoteSource, parseMonitorLive } from "../monitor-live";

const NOW = 1_800_000_000_000;
const call = (over: Partial<FrontierCall> = {}): FrontierCall =>
  ({ id: "c1", sessionId: "s1", model: "m", kind: "completed", at: NOW - 1000, ...over });

describe("monitor_live payload", () => {
  it("accepts a well-formed payload and nulls", () => {
    expect(parseMonitorLive({ grok: { state: "ready", calls: [call()] }, antigravity: null })).not.toBeNull();
    expect(parseMonitorLive({ grok: null, antigravity: { state: "missing", calls: [] } })).not.toBeNull();
  });

  it.each([
    ["missing key", { grok: null }],
    ["extra key", { grok: null, antigravity: null, extra: true }],
    ["bad state", { grok: { state: "weird", calls: [] }, antigravity: null }],
    ["bad kind", { grok: { state: "ready", calls: [call({ kind: "boom" as never })] }, antigravity: null }],
    ["non-finite at", { grok: { state: "ready", calls: [call({ at: Number.NaN })] }, antigravity: null }],
    ["negative startedAt", { grok: { state: "ready", calls: [call({ startedAt: -1 })] }, antigravity: null }],
    ["long id", { grok: { state: "ready", calls: [call({ id: "x".repeat(513) })] }, antigravity: null }],
    ["too many calls", { grok: { state: "ready", calls: Array.from({ length: 301 }, (_, i) => call({ id: `c${i}` })) }, antigravity: null }],
    ["invalid tool", { grok: { state: "ready", calls: [call({ tool: null as never })] }, antigravity: null }],
  ])("rejects %s", (_name, payload) => expect(parseMonitorLive(payload)).toBeNull());
});

describe("remote source aging", () => {
  it("keeps a pending call only while the snapshot is fresh, whatever its age", () => {
    const src = { state: "ready" as const, calls: [call({ kind: "started", at: NOW - 20 * 60_000 })] };
    expect(ageRemoteSource(src, NOW - 150_000, NOW).calls).toHaveLength(1);
    expect(ageRemoteSource(src, NOW - 150_001, NOW).calls).toHaveLength(0);
  });

  it("ages finished calls by the hub clock and drops future-dated ones", () => {
    const src = { state: "ready" as const, calls: [
      call({ id: "old", at: NOW - 300_001 }), call({ id: "edge", at: NOW - 300_000 }),
      call({ id: "future", at: NOW + 60_001 }), call({ id: "skewed", kind: "started", at: NOW + 60_001 }),
    ] };
    expect(ageRemoteSource(src, NOW, NOW).calls.map(c => c.id)).toEqual(["edge"]);
  });

  it("reports missing once the snapshot is older than five minutes", () => {
    expect(ageRemoteSource({ state: "ready", calls: [call()] }, NOW - 300_001, NOW))
      .toEqual({ state: "missing", calls: [] });
  });
});
