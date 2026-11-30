import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AntigravityUsageData } from "@/types";
import type { AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";

let dir: string;
let db: typeof import("@/lib/db");
let usage: typeof import("../remote-usage");
const machine = { id: "macbook", label: "MacBook" };
const remoteSource = { machineId: machine.id, label: machine.label };
const raw = (readAtMs: number, nextResetMs = readAtMs + 100_000) => ({ value: { kind: "present", reading: { readAtMs, usage: { percentUsed: 4.8, nextResetMs } } } });
const antigravity = (observedAt: string): AntigravityUsageData => ({ history: null, session: null, quota: { observedAt, source: "Antigravity account", quotas: [] }, warnings: [] });
const analytics = (generatedAt: string, lastActivity: string | null, cliDay?: string): AntigravityAnalytics => ({
  schemaVersion: 1, generatedAt, dayBoundary: "host-local", warnings: [], limitations: [],
  history: lastActivity === null ? null : { trackingSince: null, lastActivity, conversations: 1, steps: 1, surfaces: [], daily: [] },
  cli: cliDay ? { trackingSince: generatedAt, lastObservedAt: generatedAt, sessions: 1,
    totals: { inputTokens: 1, outputTokens: 1 }, byModel: [], unattributed: { inputTokens: 0, outputTokens: 0 },
    daily: [{ date: cliDay, inputTokens: 1, outputTokens: 1, unattributed: { inputTokens: 0, outputTokens: 0 }, models: [] }],
    lastCall: null, context: null, estimatedCostUsd: null,
    quality: { statuslinesProcessed: 1, duplicatesIgnored: 0, replaysIgnored: 0, resetsDetected: 0, untrackedPayloads: 0 },
  } : null,
});
const save = (kind: "grok_usage" | "antigravity_usage" | "antigravity", payload: unknown, id = machine.id) =>
  db.upsertMachineSnapshot({ id, label: id === machine.id ? machine.label : null }, kind, 1, JSON.stringify(payload));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "remote-usage-"));
  process.env.LLM_DATA_DIR = dir;
  vi.resetModules();
  db = await import("@/lib/db");
  usage = await import("../remote-usage");
});
afterEach(() => {
  db.getDb().close();
  delete process.env.LLM_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

it("selects the newest Grok readAt and recomputes reset and stale at hub read time", () => {
  const now = 2_000_000_000;
  save("grok_usage", raw(now - 2 * 86_400_000, now - 1));
  expect(usage.selectGrokUsage(raw(now - 3 * 86_400_000), now)).toMatchObject({
    source: remoteSource, readAt: new Date(now - 2 * 86_400_000).toISOString(), windowReset: true, stale: true, weekly: null,
  });
  save("grok_usage", raw(now - 4 * 86_400_000));
  const local = usage.selectGrokUsage(raw(now - 3 * 86_400_000), now);
  expect(local?.source).toBeUndefined();
  expect(local?.readAt).toBe(new Date(now - 3 * 86_400_000).toISOString());
  expect(usage.selectGrokUsage(null, now)?.source).toEqual(remoteSource);
});

it("uses remote Antigravity usage without local files and selects parts independently", () => {
  const remote = { ...antigravity("2026-11-30T01:00:00Z"),
    history: { conversations: 1, steps: 2, observedAt: "2026-11-30T02:00:00Z", lastActivity: null },
    session: { model: "gemini", inputTokens: 1, outputTokens: 2, contextPercent: 3, quotas: [], observedAt: "2026-11-30T02:30:00Z" },
    warnings: [],
  };
  save("antigravity_usage", remote);
  save("antigravity", { analytics: null, invocations: [{ model: "gemini", completedAt: "2026-11-30T02:40:00Z", durationMs: 40 }] });
  expect(usage.selectAntigravityUsage(null)?.source).toEqual(remoteSource);
  const local = { ...antigravity("2026-11-30T03:00:00Z"), invocationSummary: { calls: 1, medianMs: 999, p95Ms: 999, lastCompletedAt: "2026-11-30T03:00:00Z" }, warnings: ["Antigravity history snapshot is unavailable", "Antigravity CLI session snapshot is unavailable"] };
  const selected = usage.selectAntigravityUsage(local);
  expect(selected?.quota?.observedAt).toBe("2026-11-30T03:00:00Z");
  expect(selected?.history).toEqual(remote.history);
  expect(selected?.session).toEqual(remote.session);
  expect(selected?.source).toEqual(remoteSource);
  expect(selected?.invocationSummary?.medianMs).toBe(40);
  expect(selected?.warnings).not.toContain("Antigravity history snapshot is unavailable");
  expect(selected?.warnings).not.toContain("Antigravity CLI session snapshot is unavailable");
});

it("retains a local missing-part warning when no machine supplies that part", () => {
  const local = { ...antigravity("2026-11-30T03:00:00Z"), warnings: ["Antigravity history snapshot is unavailable"] };
  expect(usage.selectAntigravityUsage(local)?.warnings).toContain("Antigravity history snapshot is unavailable");
});

it("leaves source local when local history wins alongside a remote quota", () => {
  save("antigravity_usage", antigravity("2026-11-30T04:00:00Z"));
  const local = { ...antigravity("2026-11-30T01:00:00Z"), history: { conversations: 1, steps: 2, observedAt: "2026-11-30T03:00:00Z", lastActivity: null } };
  const selected = usage.selectAntigravityUsage(local);
  expect(selected?.quota?.observedAt).toBe("2026-11-30T04:00:00Z");
  expect(selected?.history?.observedAt).toBe("2026-11-30T03:00:00Z");
  expect(selected?.source).toBeUndefined();
});

it("chooses history and analytics by activity even when another machine observed one second later", () => {
  const newerActivity = { ...antigravity("2026-11-30T08:53:29Z"), history: {
    conversations: 39, steps: 20418, observedAt: "2026-11-30T08:53:29Z", lastActivity: "2026-11-30T06:05:00Z",
  } };
  const laterObservation = { ...antigravity("2026-11-30T08:53:30Z"), history: {
    conversations: 12, steps: 6, observedAt: "2026-11-30T08:53:30Z", lastActivity: "2026-11-30T05:39:00Z",
  } };
  save("antigravity_usage", newerActivity);
  save("antigravity_usage", laterObservation, "later-observer");
  save("antigravity", { analytics: analytics("2026-11-30T08:53:29Z", "2026-11-30T06:05:00Z") });
  save("antigravity", { analytics: analytics("2026-11-30T08:53:30Z", "2026-11-30T05:39:00Z") }, "later-observer");
  const selected = usage.selectAntigravityUsage(null);
  expect(selected?.history?.conversations).toBe(39);
  expect(selected?.quota?.observedAt).toBe("2026-11-30T08:53:30Z");
  expect(selected?.source).toEqual(remoteSource);
  expect(usage.selectAntigravityAnalytics(null)?.source).toEqual(remoteSource);
});

it("falls back to observation for missing history activity and breaks activity ties by observation", () => {
  const history = (observedAt: string, lastActivity: string | null, conversations: number) => ({
    ...antigravity(observedAt), history: { conversations, steps: conversations, observedAt, lastActivity },
  });
  save("antigravity_usage", history("2026-11-30T03:00:00Z", null, 1));
  save("antigravity_usage", history("2026-11-30T02:00:00Z", "2026-11-30T02:30:00Z", 2), "other");
  expect(usage.selectAntigravityUsage(null)?.history?.conversations).toBe(1);
  save("antigravity_usage", history("2026-11-30T01:00:00Z", "2026-11-30T03:00:00Z", 3), "other");
  expect(usage.selectAntigravityUsage(null)?.history?.conversations).toBe(1);
});

it("uses CLI-day activity before generation time, then generation time when no activity exists", () => {
  save("antigravity", { analytics: analytics("2026-11-30T08:53:29Z", null, "2026-11-30") });
  save("antigravity", { analytics: analytics("2026-11-30T08:53:30Z", null, "2026-11-29") }, "other");
  expect(usage.selectAntigravityAnalytics(null)?.source).toEqual(remoteSource);
  save("antigravity", { analytics: analytics("2026-11-30T08:53:30Z", "2026-11-28T01:00:00Z", "2026-11-29") }, "other");
  expect(usage.selectAntigravityAnalytics(null)?.source?.machineId).toBe("other");
  save("antigravity", { analytics: analytics("2026-11-30T08:53:29Z", null) });
  save("antigravity", { analytics: analytics("2026-11-30T08:53:30Z", null) }, "other");
  expect(usage.selectAntigravityAnalytics(null)?.source?.machineId).toBe("other");
});

it("attributes a remote session when history and quota are absent", () => {
  save("antigravity_usage", { history: null, session: {
    model: "gemini", inputTokens: 1, outputTokens: 2, contextPercent: 3, quotas: [], observedAt: "2026-11-30T02:00:00Z",
  }, warnings: [] });
  const selected = usage.selectAntigravityUsage(null);
  expect(selected?.session?.model).toBe("gemini");
  expect(selected?.source).toEqual(remoteSource);
});

it("keeps a CLI conversation-history warning from the chosen history source", () => {
  const warning = "The Antigravity CLI conversation history could not be read, so its counts are left out.";
  const local = { ...antigravity("2026-11-30T01:00:00Z"), history: {
    conversations: 1, steps: 2, observedAt: "2026-11-30T03:00:00Z", lastActivity: null,
  }, session: { model: "old", inputTokens: 1, outputTokens: 1, contextPercent: 1, quotas: [], observedAt: "2026-11-30T01:00:00Z" }, warnings: [warning] };
  save("antigravity_usage", { history: null, session: {
    model: "new", inputTokens: 2, outputTokens: 2, contextPercent: 2, quotas: [], observedAt: "2026-11-30T04:00:00Z",
  }, warnings: [] });
  const selected = usage.selectAntigravityUsage(local);
  expect(selected?.history?.conversations).toBe(1);
  expect(selected?.session?.model).toBe("new");
  expect(selected?.warnings).toContain(warning);
});

it("selects analytics by generatedAt and merges, sorts, and caps invocations", () => {
  const analytic = (generatedAt: string): import("@/lib/providers/antigravity-analytics").AntigravityAnalytics => ({ schemaVersion: 1, generatedAt, dayBoundary: "host-local", history: null, cli: null, warnings: [], limitations: [] });
  const calls = Array.from({ length: 100 }, (_, i) => ({ model: "gemini", completedAt: new Date(1_800_000_000_000 + i * 1000).toISOString(), durationMs: i }));
  save("antigravity", { analytics: analytic("2026-11-30T02:00:00Z"), invocations: calls });
  expect(usage.selectAntigravityAnalytics(analytic("2026-11-30T01:00:00Z"))?.source).toEqual(remoteSource);
  expect(usage.selectAntigravityAnalytics(analytic("2026-11-30T03:00:00Z"))?.source).toBeUndefined();
  const merged = usage.mergeAntigravityInvocations([{ model: null, completedAt: new Date(1_900_000_000_000).toISOString(), durationMs: 1 }]);
  expect(merged).toHaveLength(100);
  expect(merged?.[0].model).toBeNull();
  expect(merged?.[99].durationMs).toBe(1);
  expect(merged?.[1].source).toEqual(remoteSource);
});

it("returns null when no local or valid remote candidates exist", () => {
  save("grok_usage", { bad: true });
  save("antigravity_usage", { secret: "invalid" });
  expect(usage.selectGrokUsage(null, Date.now())).toBeNull();
  expect(usage.selectAntigravityUsage(null)).toBeNull();
  expect(usage.selectAntigravityAnalytics(null)).toBeNull();
  expect(usage.mergeAntigravityInvocations(null)).toBeNull();
});
