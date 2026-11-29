import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, expect, it, vi } from "vitest";
import Home from "@/app/page";
import { GrokUsageDetails } from "@/components/providers/GrokUsageDetails";
import { PROVIDER_INFO } from "@/lib/constants";
import type { GrokUsageData } from "@/types";

const analyticsHook = vi.hoisted(() => vi.fn(() => ({})));
vi.mock("@/hooks/use-usage-data", () => ({
  useClaudeUsage: () => ({}),
  useOpenAIUsage: () => ({}),
  useGrokUsage: () => ({}),
  useAntigravityUsage: () => ({
    data: {
      warnings: [],
      history: { conversations: 7, steps: 53, observedAt: "2026-01-02T00:00:00Z" },
      invocationSummary: { calls: 3, medianMs: 100, p95Ms: 120 },
    },
  }),
  useAntigravityAnalytics: analyticsHook,
}));
vi.stubGlobal("React", React);
afterAll(() => vi.unstubAllGlobals());

it("keeps Dashboard to the four usage cards and leaves historical details on Analytics", () => {
  const dashboard = renderToStaticMarkup(React.createElement(Home));
  const names = [...dashboard.matchAll(/<h3\b[^>]*>([^<]+)<\/h3>/g)].map(match => match[1]);
  expect(names).toEqual(Object.values(PROVIDER_INFO).map(info => info.displayName));
  expect(dashboard).toContain("Current usage and quota");
  expect(dashboard).not.toMatch(/Provider comparison|Provider usage metrics|Antigravity activity|Agent steps|timed calls/i);
  expect(analyticsHook).not.toHaveBeenCalled();
  expect(dashboard).not.toContain("Provider details");
  expect([...dashboard.matchAll(/href="(\/analytics[^"]*)"/g)].map(match => match[1])).toEqual(["/analytics"]);
});

const grok: GrokUsageData = {
  planName: "Super", planLabel: "Grok Bot Plan", isTrial: true,
  weekly: { percentage: 12.34, level: "safe", resetTime: "2030-08-05T00:00:00Z", tokensUsed: 0, tokenLimit: 0 },
  windowReset: false, stale: false, readAt: "2030-08-04T00:00:00Z", lastUpdated: "2030-08-04T00:00:00Z",
  onDemand: { used: 12, limit: 10, currency: "USD" },
};

const renderGrok = (overrides: Partial<GrokUsageData> = {}) =>
  renderToStaticMarkup(React.createElement(GrokUsageDetails, { data: { ...grok, ...overrides } }));

it("leads with the shared quota meter and reset, followed by on-demand usage and the plan footer", () => {
  const html = renderGrok();
  expect([...html.matchAll(/role="meter" aria-label="([^"]+)"/g)].map(match => match[1]))
    .toEqual(["7-Day Window", "On-demand spend"]);
  expect(html).toContain('aria-valuetext="12.34% used · 87.66% remaining"');
  expect(html).toContain('dateTime="2030-08-05T00:00:00Z"');
  expect(html).toContain("$2.00 over allowance");
  expect(html.indexOf("On-demand usage")).toBeLessThan(html.indexOf("Super · Grok Bot Plan · Trial"));
});

it("keeps stale and reset states clear and preserves an uncapped allowance", () => {
  expect(renderGrok({ stale: true })).toContain("more than a day old");
  const reset = renderGrok({ windowReset: true, onDemand: { used: 0, limit: null, currency: "USD" } });
  expect(reset).toContain("weekly window has reset");
  expect(reset).not.toContain('role="meter"');
  expect(reset).toContain("$0.00 spent · no allowance cap");
  expect(renderGrok({ weekly: { ...grok.weekly!, percentage: 0 } })).toContain("100.0% remaining");
});

it("renders the four product marks at one size beside their card titles", () => {
  const dashboard = renderToStaticMarkup(React.createElement(Home));
  const icons = dashboard.match(/<img\b[^>]*src="\/icons\/providers\/[^"]+"[^>]*>/g) ?? [];
  expect(icons.map(icon => icon.match(/src="([^"]+)"/)?.[1])).toEqual(
    ["claude", "chatgpt", "grok", "antigravity"].map(name => `/icons/providers/${name}.svg`),
  );
  for (const icon of icons) {
    expect(icon).toContain('width="20"');
    expect(icon).toContain('height="20"');
    expect(icon).toContain('alt=""');
  }
});
