import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as invocationsModule from "@/lib/providers/antigravity-invocations";
import { readAntigravitySessionSource } from "@/lib/analytics/antigravity-session-source";
import type { SessionQuery } from "@/lib/analytics/session-types";

const FIXTURE = JSON.parse(readFileSync(join(__dirname, "../../../integrations/antigravity/fixtures/analytics.v1.json"), "utf8"));
const local = (y: number, m: number, d: number, h = 0) => new Date(y, m - 1, d, h).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const tokens = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens });

function analytics() {
  return {
    ...FIXTURE,
    history: {
      ...FIXTURE.history,
      daily: [
        { date: "2026-11-20", observedSteps: 7, baselineSteps: 100, activeConversations: 1 },
        { date: "2026-11-25", observedSteps: 11, baselineSteps: 0, activeConversations: 2 },
        { date: "2026-11-26", observedSteps: 0, baselineSteps: 4, activeConversations: 1 },
        { date: "2026-11-28", observedSteps: 9, baselineSteps: 0, activeConversations: 5 },
      ],
    },
    cli: {
      ...FIXTURE.cli,
      trackingSince: iso(local(2026, 11, 20)),
      lastObservedAt: iso(local(2026, 11, 28, 9)),
      totals: tokens(99_000, 9_900),
      byModel: [{ model: "gemini-3-pro", ...tokens(90_000, 9_000), sessions: 2 }],
      unattributed: tokens(9_000, 900),
      daily: [
        { date: "2026-11-20", ...tokens(5_000, 500), unattributed: tokens(0, 0), models: [{ model: "gemini-3-pro", ...tokens(5_000, 500) }] },
        { date: "2026-11-25", ...tokens(1_200, 100), unattributed: tokens(200, 20), models: [{ model: "gemini-3-pro", ...tokens(1_000, 80) }] },
        { date: "2026-11-27", ...tokens(3_000, 300), unattributed: tokens(0, 0), models: [{ model: "gemini-3-flash", ...tokens(3_000, 300) }] },
        { date: "2026-11-28", ...tokens(77_777, 7_777), unattributed: tokens(0, 0), models: [{ model: "gemini-3-pro", ...tokens(77_777, 7_777) }] },
      ],
    },
  };
}

const calls = [
  { model: "gemini-3-pro", completedAt: iso(local(2026, 11, 25, 10)), durationMs: 2_000 },
  { model: "gemini-3-pro", completedAt: iso(local(2026, 11, 27, 10)), durationMs: 4_000 },
  { model: "gemini-3-pro", completedAt: iso(local(2026, 11, 27, 10)), durationMs: 4_000 },  // identical twin
  { model: null, completedAt: iso(local(2026, 11, 26, 8)), durationMs: 500 },
  { model: "gemini-3-flash", completedAt: iso(local(2026, 11, 28)), durationMs: 900 },     // exactly `to`
];

const directories: string[] = [];
function snapshots(files: { analytics?: unknown; invocations?: unknown }) {
  const directory = mkdtempSync(join(tmpdir(), "ag session source "));
  directories.push(directory);
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", directory);
  const write = (name: string, value: unknown) => writeFileSync(join(directory, name), typeof value === "string" ? value : JSON.stringify(value));
  if (files.analytics !== undefined) write("analytics.json", files.analytics);
  if (files.invocations !== undefined) write("invocations.json", files.invocations);
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

const PERIOD = { from: local(2026, 11, 25), to: local(2026, 11, 28) }; // 25, 26, 27 November
const query = (overrides: Partial<SessionQuery> = {}): SessionQuery => ({
  ...PERIOD, tab: "insights", sort: "time", order: "desc", limit: 50, ...overrides,
});

describe("readAntigravitySessionSource", () => {
  it("Insights: retained CLI token days wholly inside [from, to), starts unknown", () => {
    snapshots({ analytics: analytics(), invocations: { version: 1, calls } });
    const source = readAntigravitySessionSource(query());
    expect(source.provider).toBe("antigravity");
    expect(source.days).toEqual([
      { date: "2026-11-25", input: 1_200, output: 100, sessions: null },
      { date: "2026-11-27", input: 3_000, output: 300, sessions: null }, // 26th: no CLI bucket, so no day, not 0
    ]);
    // Days and the activity row follow the same rule, so they add up.
    expect(source.activity.inputTokens).toBe(4_200);
    expect(source.activity.outputTokens).toBe(400);
    expect(source.records).toEqual([]);
    expect(source.recordCount).toBe(0);
    expect(source.tools).toEqual([]);
  });

  it("Models: per-model tokens with Unattributed, timed calls merged only on identical names", () => {
    snapshots({ analytics: analytics(), invocations: { version: 1, calls } });
    expect(readAntigravitySessionSource(query({ tab: "models" })).models).toEqual([
      { model: "gemini-3-flash", input: 3_000, output: 300, calls: null, medianMs: null, p95Ms: null,
        daily: [{ date: "2026-11-27", input: 3_000, output: 300 }] },
      { model: "gemini-3-pro", input: 1_000, output: 80, calls: 3, medianMs: 4_000, p95Ms: 4_000,
        daily: [{ date: "2026-11-25", input: 1_000, output: 80 }] },
      { model: "Unattributed", input: 200, output: 20, calls: null, medianMs: null, p95Ms: null,
        daily: [{ date: "2026-11-25", input: 200, output: 20 }] },
      { model: "Unreported", input: null, output: null, calls: 1, medianMs: 500, p95Ms: 500 }, // timed calls only: no token days
    ]);
  });

  it("a lifetime query uses the collector's exact all-time model totals", () => {
    snapshots({ analytics: analytics() });
    const source = readAntigravitySessionSource(query({ from: 0, to: local(2026, 11, 30), tab: "models" }));
    expect(source.models).toEqual([
      // Exact all-time totals; daily lists only the retained buckets, so it can sum to less.
      { model: "gemini-3-pro", input: 90_000, output: 9_000, calls: null, medianMs: null, p95Ms: null, daily: [
        { date: "2026-11-20", input: 5_000, output: 500 },
        { date: "2026-11-25", input: 1_000, output: 80 },
        { date: "2026-11-28", input: 77_777, output: 7_777 },
      ] },
      { model: "Unattributed", input: 9_000, output: 900, calls: null, medianMs: null, p95Ms: null,
        daily: [{ date: "2026-11-25", input: 200, output: 20 }] },
      { model: "gemini-3-flash", input: null, output: null, calls: null, medianMs: null, p95Ms: null,
        daily: [{ date: "2026-11-27", input: 3_000, output: 300 }] },
    ]);
    expect(source.activity.inputTokens).toBe(99_000);
    expect(source.days.map((d) => d.date)).toEqual(["2026-11-20", "2026-11-25", "2026-11-27", "2026-11-28"]);
  });

  it("a partial first or last day is excluded, matching the activity row", () => {
    snapshots({ analytics: analytics() });
    const source = readAntigravitySessionSource(query({ from: local(2026, 11, 25, 12), to: local(2026, 11, 27, 18) }));
    expect(source.days).toEqual([]);                // the only whole day (26th) has no CLI bucket
    expect(source.activity.inputTokens).toBeNull();
    const day = readAntigravitySessionSource(query({ from: local(2026, 11, 25, 12), to: local(2026, 11, 28, 18) }));
    expect(day.days.map((d) => d.date)).toEqual(["2026-11-27"]);
  });

  it("Sessions: timed calls and conversation days as distinct honest records, sorted and limited", () => {
    snapshots({ analytics: analytics(), invocations: { version: 1, calls } });
    const source = readAntigravitySessionSource(query({ tab: "sessions" }));
    expect(source.recordCount).toBe(6); // 4 calls in range + conversation days 25 and 26
    expect(source.records.map((r) => [r.kind, r.at])).toEqual([
      ["model_call", local(2026, 11, 27, 10)],
      ["model_call", local(2026, 11, 27, 10)],
      ["model_call", local(2026, 11, 26, 8)],
      ["conversation_day", local(2026, 11, 26)],
      ["model_call", local(2026, 11, 25, 10)],
      ["conversation_day", local(2026, 11, 25)],
    ]);
    const call = source.records.find((r) => r.kind === "model_call" && r.label === "gemini-3-pro")!;
    expect(call).toMatchObject({ input: null, output: null, tools: null, status: "completed", machine: "local" });
    expect(source.records.find((r) => r.label === "Model call (model not reported)")?.durationMs).toBe(500);
    const day = source.records.find((r) => r.key === "antigravity:conversations:2026-11-26")!;
    expect(day).toMatchObject({ label: "1 conversation active on 2026-11-26", durationMs: null, input: null, status: null });
    expect(day.detail).toBe("4 baseline steps (before tracking, dated by last activity)");
    expect(new Set(source.records.map((r) => r.key)).size).toBe(6); // identical calls keep distinct keys
    expect(source.days).toEqual([]);
    expect(source.models).toEqual([]);

    const byDuration = readAntigravitySessionSource(query({ tab: "sessions", sort: "duration", limit: 3 }));
    expect(byDuration.recordCount).toBe(6);
    expect(byDuration.records.map((r) => r.durationMs)).toEqual([4_000, 4_000, 2_000]);
    const ascending = readAntigravitySessionSource(query({ tab: "sessions", sort: "duration", order: "asc" }));
    expect(ascending.records.map((r) => r.durationMs)).toEqual([500, 2_000, 4_000, 4_000, null, null]); // unknowns last
    const byTokens = readAntigravitySessionSource(query({ tab: "sessions", sort: "tokens" }));
    expect(byTokens.records[0].at).toBe(local(2026, 11, 27, 10)); // all unknown: newest first, then key
  });

  it("never turns active conversations or CLI sessions seen into session starts", () => {
    snapshots({ analytics: analytics(), invocations: { version: 1, calls } });
    for (const period of [query({ tab: "insights" }), query({ tab: "models", from: 0, to: local(2026, 11, 30) })]) {
      const source = readAntigravitySessionSource(period);
      expect(source.days.length).toBeGreaterThan(0);
      expect(source.days.every((d) => d.sessions === null)).toBe(true);
      expect(source.activity.sessions).toBeNull();      // lifetime CLI sessions seen (fixture: 3) are not starts
      expect(source.activity.avgSessionMs).toBeNull();
    }
    // The conversation history stays available as records, not as starts.
    const sessions = readAntigravitySessionSource(query({ tab: "sessions", from: 0, to: local(2026, 11, 30) }));
    expect(sessions.records.filter((r) => r.kind === "conversation_day").map((r) => r.label)).toEqual([
      "5 conversations active on 2026-11-28", "1 conversation active on 2026-11-26",
      "2 conversations active on 2026-11-25", "1 conversation active on 2026-11-20",
    ]);
  });

  it("Tools and Files report nothing and do not read the call snapshot", () => {
    snapshots({ analytics: analytics(), invocations: { version: 1, calls } });
    const spy = vi.spyOn(invocationsModule, "readInvocations");
    for (const tab of ["tools", "files"] as const) {
      const source = readAntigravitySessionSource(query({ tab }));
      expect(source.tools).toEqual([]);
      expect(source.records).toEqual([]);
      expect(source.days).toEqual([]);
      expect(source.activity.inputTokens).toBe(4_200);
    }
    expect(spy).not.toHaveBeenCalled();
    readAntigravitySessionSource(query({ tab: "sessions" }));
    expect(spy).toHaveBeenCalledTimes(1); // the spy does intercept: Sessions reads it once
  });

  it("is host-local: another machine gets an empty source", () => {
    snapshots({ analytics: analytics(), invocations: { version: 1, calls } });
    const other = readAntigravitySessionSource(query({ tab: "sessions", machine: "laptop" }));
    expect(other.recordCount).toBe(0);
    expect(other.activity.inputTokens).toBeNull();
    expect(readAntigravitySessionSource(query({ tab: "sessions", machine: "local" })).recordCount).toBe(6);
  });

  it("an unavailable or corrupt snapshot leaves the other source usable", () => {
    snapshots({});
    const none = readAntigravitySessionSource(query({ tab: "sessions" }));
    expect(none).toMatchObject({ records: [], recordCount: 0, days: [], models: [], tools: [] });
    expect(Object.values(none.activity).every((v) => v === null)).toBe(true);

    snapshots({ analytics: "{corrupt", invocations: { version: 1, calls } });
    const callsOnly = readAntigravitySessionSource(query({ tab: "sessions" }));
    expect(callsOnly.records.every((r) => r.kind === "model_call")).toBe(true);
    expect(callsOnly.recordCount).toBe(4);

    snapshots({ analytics: analytics(), invocations: "{corrupt" });
    const daysOnly = readAntigravitySessionSource(query({ tab: "sessions" }));
    expect(daysOnly.records.map((r) => r.kind)).toEqual(["conversation_day", "conversation_day"]);
    expect(readAntigravitySessionSource(query({ tab: "models" })).models.every((m) => m.calls === null)).toBe(true);
  });
});
