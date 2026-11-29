import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import type { AnalyticsTab } from "@/lib/analytics-tabs";
import type { AnalyticsRange } from "@/hooks/use-analytics-range";

const state = vi.hoisted(() => ({
  analytics: {} as unknown,
  invocations: {} as unknown,
  analyticsEnabled: [] as boolean[],
  invocationCalls: 0,
}));
vi.mock("@/hooks/use-usage-data", () => ({
  useAntigravityAnalytics: (enabled = true) => { state.analyticsEnabled.push(enabled); return state.analytics; },
  useAntigravityInvocations: () => { state.invocationCalls += 1; return state.invocations; },
}));
vi.mock("@/hooks/use-now", () => ({ useCurrentMinute: () => Date.now(), useNow: () => Date.now() }));
vi.stubGlobal("React", React);
afterAll(() => vi.unstubAllGlobals());

const { AntigravitySessionAnalysis } = await import("../AntigravityPanel");

const local = (y: number, m: number, d: number, h = 0) => new Date(y, m - 1, d, h).getTime();
const range = (from: number, to: number): AnalyticsRange => ({ from, to });
const PERIOD = range(local(2026, 11, 25), local(2026, 11, 28)); // 25, 26, 27 November
const ALL = range(0, local(2026, 11, 30));
const swr = (data: unknown, error: unknown = null) => ({ data, error, isLoading: false, isValidating: false, mutate: async () => undefined });
const tokens = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens });

function analytics(overrides: Partial<AntigravityAnalytics> = {}): AntigravityAnalytics {
  return {
    schemaVersion: 1, generatedAt: "2026-11-29T11:00:00.000Z", dayBoundary: "host-local",
    history: {
      trackingSince: "2026-11-01T00:00:00.000Z", lastActivity: "2026-11-27T10:00:00.000Z", conversations: 36, steps: 19996,
      surfaces: [
        { surface: "app", state: "ok", conversations: 34, steps: 19996 },
        { surface: "ide", state: "empty", conversations: 0, steps: 0 },
        { surface: "cli", state: "unreadable", conversations: 0, steps: 0 },
      ],
      daily: [
        { date: "2026-11-20", observedSteps: 7, baselineSteps: 100, activeConversations: 1 },
        { date: "2026-11-25", observedSteps: 11, baselineSteps: 0, activeConversations: 2 },
        { date: "2026-11-27", observedSteps: 13, baselineSteps: 5, activeConversations: 3 },
        { date: "2026-11-28", observedSteps: 999, baselineSteps: 0, activeConversations: 9 },
      ],
    },
    cli: {
      trackingSince: "2026-11-20T00:00:00.000Z", lastObservedAt: "2026-11-28T09:00:00.000Z", sessions: 4,
      totals: tokens(0, 0), byModel: [], unattributed: tokens(0, 0),
      daily: [
        { date: "2026-11-20", ...tokens(5000, 500), unattributed: tokens(0, 0), models: [{ model: "gemini-3-pro", ...tokens(5000, 500) }] },
        { date: "2026-11-25", ...tokens(1200, 100), unattributed: tokens(200, 20), models: [{ model: "gemini-3-pro", ...tokens(1000, 80) }] },
        { date: "2026-11-27", ...tokens(3000, 300), unattributed: tokens(0, 0), models: [{ model: "gemini-3-flash", ...tokens(3000, 300) }] },
        { date: "2026-11-28", ...tokens(77777, 7777), unattributed: tokens(0, 0), models: [{ model: "gemini-3-pro", ...tokens(77777, 7777) }] },
      ],
      lastCall: { model: "Gemini 3 Pro", inputTokens: 1200, outputTokens: 80, cacheReadTokens: 9000, cacheWriteTokens: 300, observedAt: new Date(local(2026, 11, 28, 9)).toISOString() },
      context: null, estimatedCostUsd: null,
      quality: { statuslinesProcessed: 120, duplicatesIgnored: 80, replaysIgnored: 1, resetsDetected: 1, untrackedPayloads: 0 },
    },
    limitations: ["Days follow the collector host's local calendar."],
    warnings: ["The Antigravity CLI conversation history could not be read, so its counts are left out."],
    ...overrides,
  };
}

const calls = [
  { model: "gemini-3-pro", completedAt: new Date(local(2026, 11, 26, 10)).toISOString(), durationMs: 2000 },
  { model: "gemini-3-pro", completedAt: new Date(local(2026, 11, 27, 10)).toISOString(), durationMs: 4000 },
  { model: "gemini-3-flash", completedAt: new Date(local(2026, 11, 28, 0)).toISOString(), durationMs: 900 }, // exactly `to`: excluded
];

const render = (activeTab: AnalyticsTab, period: AnalyticsRange = PERIOD) =>
  renderToStaticMarkup(React.createElement(AntigravitySessionAnalysis, { activeTab, range: period }));

beforeEach(() => {
  state.analytics = swr(analytics());
  state.invocations = swr(calls);
  state.analyticsEnabled = [];
  state.invocationCalls = 0;
});

describe("AntigravitySessionAnalysis", () => {
  it("renders nothing and fetches nothing for Tools and Files", () => {
    expect(render("tools")).toBe("");
    expect(render("files")).toBe("");
    expect(state.analyticsEnabled).toEqual([false, false]);
    expect(state.invocationCalls).toBe(0);
  });

  it("Insights: daily token trend over the half-open period, gaps instead of zeros, no quota or sub-navigation", () => {
    const html = render("insights");
    expect(html).toContain("Daily CLI session tokens");
    expect(html).toContain(">4,200<");          // 1,200 + 3,000 input (20th and 28th excluded)
    expect(html).toContain(">400<");            // 100 + 300 output
    expect(html).toMatch(/Days recorded<\/p><p[^>]*>2</);
    expect(html).toContain('aria-label="2026-11-26 · No observation"');
    expect(html).not.toContain("2026-11-28");
    expect(html).not.toContain("77,777");
    expect(html).not.toContain("Current usage and quota");
    expect(html).not.toMatch(/>(Overview|History|Call detail)<\/button>/);
    expect(state.invocationCalls).toBe(0);      // insights never fetches call timings
  });

  it("Insights: sources and collection quality are labelled as all retained history", () => {
    const html = render("insights");
    expect(html).toContain("Desktop app</dt><dd>34 conversations · 19,996 steps");
    expect(html).toContain("No conversations");
    expect(html).toContain("Couldn&#x27;t be read");
    expect(html).toContain("All retained history, not limited to the selected period");
    expect(html).toContain("Status lines processed");
  });

  it("Insights without the CLI bridge shows steps only and never mixes units", () => {
    state.analytics = swr(analytics({ cli: null }));
    const html = render("insights");
    expect(html).toContain("Daily conversation steps");
    expect(html).toContain(">24<");             // observed 11 + 13
    expect(html).not.toContain("tokens");
  });

  it("Sessions: recorded days only, period-filtered call timing and a truthful latest response", () => {
    const html = render("sessions");
    expect(html).toContain("Recorded conversations");
    expect(html.match(/<th scope="row"[^>]*>2026-11-\d\d<\/th>/g)).toEqual([
      expect.stringContaining("2026-11-27"), expect.stringContaining("2026-11-25"),
    ]);
    expect(html).toContain("Invocation timing");
    expect(html).toMatch(/Calls<\/p><p[^>]*>2</);  // the call completing exactly at `to` is excluded
    expect(html).toContain("outside this period");  // last response 28 Nov 09:00
    expect(state.invocationCalls).toBe(1);
  });

  it("Sessions shows the latest response when it falls inside the period", () => {
    const html = render("sessions", range(local(2026, 11, 28), local(2026, 11, 29)));
    expect(html).toContain("Latest model response");
    expect(html).toContain("9,000");
  });

  it("Models: tokens per model in the period plus timed calls, in separate tables", () => {
    const html = render("models");
    expect(html).toMatch(/gemini-3-flash<\/th><td[^>]*>3,000<\/td><td[^>]*>300</);
    expect(html).toMatch(/gemini-3-pro<\/th><td[^>]*>1,000<\/td><td[^>]*>80</);
    expect(html).toMatch(/Unattributed<\/th><td[^>]*>200<\/td><td[^>]*>20</);
    expect(html).toContain("Timed calls by model");
    expect(html).toMatch(/gemini-3-pro<\/th><td[^>]*>2<\/td><td[^>]*>3 s</);
  });

  it("Models without the CLI bridge explains why there is no attribution", () => {
    state.analytics = swr(analytics({ cli: null }));
    expect(render("models")).toContain("Token attribution needs the Antigravity CLI status line bridge");
  });

  it("keeps working from the hook's call timings when the collector has not written analytics yet", () => {
    state.analytics = swr(undefined, { code: "MISSING_SOURCE", message: "Waiting for the first Antigravity analytics snapshot." });
    expect(render("insights")).toContain("Waiting for the first Antigravity analytics snapshot.");
    const sessions = render("sessions");
    expect(sessions).toContain("Waiting for the first Antigravity analytics snapshot.");
    expect(sessions).toContain("Invocation timing");
  });

  it("keeps source warnings visible and limitations available", () => {
    const html = render("sessions");
    expect(html).toContain("could not be read, so its counts are left out");
    expect(html).toContain("About this data");
  });

  it("a custom period over 400 days keeps every recorded day, bounded to the first and last observation", () => {
    const html = render("insights", range(local(2025, 1, 1), local(2026, 11, 30))); // ~700 days
    expect(html).toContain(">86,977<");                                  // all four recorded days counted
    for (const date of ["2026-11-20", "2026-11-25", "2026-11-27", "2026-11-28"]) expect(html).toContain(`aria-label="${date} · Input`);
    expect(html).toContain('aria-label="2026-11-26 · No observation"');   // honest gap between observations
    expect(html).not.toContain('aria-label="2025-01-01');                  // no year of leading empty days
    expect(html).toMatch(/<span>2026-11-20<\/span><span>2026-11-28<\/span>/); // actual first/last labels
    expect(html).not.toContain("Only days with observations are drawn");
  });

  it("observations more than 400 days apart are drawn sparsely, none dropped", () => {
    const base = analytics();
    const daily = [{ date: "2025-01-05", ...tokens(10, 1), unattributed: tokens(0, 0), models: [] }, ...base.cli!.daily];
    state.analytics = swr(analytics({ cli: { ...base.cli!, daily } }));
    const html = render("insights", range(local(2024, 6, 1), local(2026, 11, 30)));
    expect(html).toContain('aria-label="2025-01-05 · Input');
    expect(html).toContain('aria-label="2026-11-28 · Input');
    expect(html).not.toContain("No observation");
    expect(html).toContain("Only days with observations are drawn");
    expect(html).toMatch(/<span>2025-01-05<\/span><span>2026-11-28<\/span>/);
  });

  it("All time spans the retained buckets", () => {
    const html = render("insights", ALL);
    expect(html).toContain(">86,977<");       // every retained day: 5,000 + 1,200 + 3,000 + 77,777
    expect(html).toContain('aria-label="2026-11-20');
    expect(html).toContain('aria-label="2026-11-28');
  });
});
