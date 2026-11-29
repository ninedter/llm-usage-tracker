import { describe, expect, it } from "vitest";
import {
  ANALYTICS_PROVIDERS,
  ANALYTICS_TABS,
  analyticsHref,
  resolveAnalyticsSelection,
  type AnalyticsProvider,
  type AnalyticsSection,
  type AnalyticsTab,
} from "../analytics-tabs";

const SECTIONS: AnalyticsSection[] = ["comparison", "sessions"];

describe("analytics tabs and providers", () => {
  it("keeps the session tab set and the provider list", () => {
    expect(ANALYTICS_TABS).toEqual(["insights", "sessions", "tools", "files", "models"]);
    expect(ANALYTICS_PROVIDERS).toEqual(["all", "anthropic", "openai", "grok", "antigravity"]);

  });

  it.each<[Record<string, string | string[] | undefined>, AnalyticsSection, AnalyticsProvider, AnalyticsTab]>([
    [{}, "comparison", "all", "insights"],
    [{ provider: "grok" }, "comparison", "grok", "insights"],
    [{ provider: "anthropic" }, "comparison", "anthropic", "insights"],
    [{ provider: "antigravity" }, "comparison", "antigravity", "insights"],
    [{ section: "comparison", provider: "openai", tab: "tools" }, "comparison", "openai", "insights"],
    [{ section: "comparison", tab: "antigravity" }, "comparison", "all", "insights"],
    [{ section: "sessions" }, "sessions", "all", "insights"],
    [{ section: "Sessions", provider: "Claude", tab: "files" }, "sessions", "anthropic", "files"],
    [{ tab: "sessions" }, "sessions", "all", "sessions"],
    [{ tab: "models" }, "sessions", "all", "models"],
    [{ provider: "claude", tab: "tools" }, "sessions", "anthropic", "tools"],
    [{ provider: "OpenAI", tab: "Files" }, "sessions", "openai", "files"],
    [{ provider: "grok", tab: "sessions" }, "sessions", "grok", "sessions"],
    [{ section: "sessions", provider: "grok", tab: "models" }, "sessions", "grok", "models"],
    [{ provider: "antigravity", tab: "models" }, "sessions", "antigravity", "models"],
    [{ section: "sessions", provider: "antigravity", tab: "tools" }, "sessions", "antigravity", "tools"],
    [{ section: "sessions", provider: "antigravity", tab: "files" }, "sessions", "antigravity", "files"],
    [{ tab: "antigravity" }, "sessions", "antigravity", "insights"],
    [{ tab: "antigravity", provider: undefined }, "sessions", "antigravity", "insights"],
    [{ tab: "antigravity", section: "sessions" }, "sessions", "antigravity", "insights"],
    [{ tab: "antigravity", provider: "all" }, "comparison", "all", "insights"],
    [{ tab: "antigravity", provider: "bogus" }, "comparison", "all", "insights"],
    [{ tab: "antigravity", provider: "openai" }, "comparison", "openai", "insights"],
    [{ tab: "nope", provider: "nope" }, "comparison", "all", "insights"],
    [{ tab: "__proto__", provider: "constructor", section: "__proto__" }, "comparison", "all", "insights"],
    [{ tab: "", provider: "", section: "" }, "comparison", "all", "insights"],
    [{ tab: ["tools", "files"], provider: ["openai", "grok"], section: ["sessions", "comparison"] }, "sessions", "openai", "tools"],
    [{ tab: [], provider: [], section: [] }, "comparison", "all", "insights"],
  ])("resolves %j", (params, section, provider, activeTab) => {
    expect(resolveAnalyticsSelection(params)).toEqual({ section, provider, activeTab });
  });

  it.each<[AnalyticsProvider, AnalyticsTab, AnalyticsSection, string]>([
    ["all", "insights", "comparison", "/analytics"],
    ["all", "sessions", "comparison", "/analytics"],
    ["all", "insights", "sessions", "/analytics?section=sessions"],
    ["all", "sessions", "sessions", "/analytics?section=sessions&tab=sessions"],
    ["anthropic", "insights", "comparison", "/analytics?provider=anthropic"],
    ["anthropic", "tools", "sessions", "/analytics?provider=anthropic&section=sessions&tab=tools"],
    ["openai", "models", "sessions", "/analytics?provider=openai&section=sessions&tab=models"],
    ["grok", "sessions", "comparison", "/analytics?provider=grok"],
    ["grok", "models", "sessions", "/analytics?provider=grok&section=sessions&tab=models"],
    ["antigravity", "insights", "sessions", "/analytics?provider=antigravity&section=sessions"],
    ["antigravity", "models", "sessions", "/analytics?provider=antigravity&section=sessions&tab=models"],
    ["antigravity", "sessions", "sessions", "/analytics?provider=antigravity&section=sessions&tab=sessions"],
    ["antigravity", "files", "sessions", "/analytics?provider=antigravity&section=sessions&tab=files"],
  ])("builds the canonical href for %s / %s / %s", (provider, tab, section, href) => {
    expect(analyticsHref(provider, tab, section)).toBe(href);
  });

  it("round-trips every canonical href and keeps historic deep links stable", () => {
    for (const provider of ANALYTICS_PROVIDERS) {
      for (const section of SECTIONS) {
        for (const tab of ANALYTICS_TABS) {
          const href = analyticsHref(provider, tab, section);
          const params = Object.fromEntries(new URL(href, "http://localhost").searchParams);
          const selection = resolveAnalyticsSelection(params);
          expect(analyticsHref(selection.provider, selection.activeTab, selection.section)).toBe(href);
          expect(selection).toMatchObject({
            provider,
            section,
            activeTab: section === "sessions" ? tab : "insights",
          });
        }
      }
    }
    const legacySessions = resolveAnalyticsSelection({ tab: "tools" });
    expect(analyticsHref(legacySessions.provider, legacySessions.activeTab, legacySessions.section)).toBe("/analytics?section=sessions&tab=tools");
    const legacyAntigravity = resolveAnalyticsSelection({ tab: "antigravity" });
    expect(analyticsHref(legacyAntigravity.provider, legacyAntigravity.activeTab, legacyAntigravity.section)).toBe("/analytics?provider=antigravity&section=sessions");
  });
});
