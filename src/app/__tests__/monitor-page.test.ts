import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, expect, it, vi } from "vitest";
import MonitorPage from "@/app/monitor/page";

vi.mock("@/components/monitor/AgentMonitorPanel", () => ({
  AgentMonitorPanel: () => React.createElement("section", { "aria-label": "Agent Monitor" }),
}));
vi.mock("@/components/monitor/ProviderUsageStrip", () => ({
  ProviderUsageStrip: () => React.createElement("section", { "aria-label": "Provider usage" }),
}));
vi.stubGlobal("React", React);
afterAll(() => vi.unstubAllGlobals());

it("renders the three navigation links in the header before usage and live activity", () => {
  const html = renderToStaticMarkup(React.createElement(MonitorPage));
  const header = html.match(/<header\b[^>]*>([\s\S]*?)<\/header>/)?.[1] ?? "";
  expect(header).toContain('aria-label="Page navigation"');
  for (const href of ["/", "/analytics", "/settings"]) expect(header).toContain(`href="${href}"`);
  expect(html.match(/aria-label="Page navigation"/g)).toHaveLength(1);
  expect(html.indexOf("</header>")).toBeLessThan(html.indexOf('aria-label="Provider usage"'));
  expect(html.indexOf('aria-label="Provider usage"')).toBeLessThan(html.indexOf('aria-label="Agent Monitor"'));
});
