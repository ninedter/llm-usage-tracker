import { describe, expect, it } from "vitest";
import { buildProviderStrip, type UsageQuery } from "@/components/monitor/ProviderUsageStrip";
import type { AntigravityQuota, AntigravityUsageData, ClaudeUsageData, GrokUsageData, OpenAIUsageData, UsageWindow } from "@/types";

const NOW = Date.parse("2026-11-29T12:00:00Z");

const idle = <T,>(): UsageQuery<T> => ({ isLoading: false });
const loading = <T,>(): UsageQuery<T> => ({ isLoading: true });

const win = (percentage: number, resetTime: string | null = null): UsageWindow => ({
  tokensUsed: 0, tokenLimit: 0, percentage, resetTime, level: percentage >= 85 ? "critical" : "safe",
});

const claude = (percentage: number): ClaudeUsageData => ({
  session: win(percentage, "2026-11-29T17:00:00Z"),
  weekly: win(10, "2026-12-06T12:00:00Z"),
  modelBreakdown: [], extraUsage: null, prepaidBalance: null, cloudCredits: null,
  resetCreditsAvailable: null, resetCredits: [], lastUpdated: "2026-11-29T11:00:00Z",
});

const openai = (percentage: number | null): OpenAIUsageData => ({
  planType: "Pro",
  windows: percentage === null ? [] : [{ label: "7d", windowSeconds: 7 * 86400, percentage, resetTime: "2026-12-01T00:00:00Z", level: "safe" }],
  featureLimits: [], resetCreditsAvailable: null, resetCredits: [], credits: null, creditsDepleted: false, lastUpdated: "",
});

const grok = (over: Partial<GrokUsageData> = {}): GrokUsageData => ({
  planName: "Super", planLabel: "Grok Bot Plan", weekly: win(12, "2026-12-06T12:00:00Z"),
  windowReset: false, isTrial: false, onDemand: null, readAt: "2026-11-29T11:00:00Z", stale: false, lastUpdated: "2026-11-29T11:00:00Z",
  ...over,
});

const quota = (over: Partial<AntigravityQuota>): AntigravityQuota => ({
  name: "gemini-5h", remainingPercent: 40, remainingAmount: null, resetTime: "2026-11-29T17:00:00Z", disabled: false, ...over,
});

const antigravity = (quotas: AntigravityQuota[], observedAt = "2026-11-29T11:55:00Z"): AntigravityUsageData => ({
  quota: { source: "account", observedAt, quotas },
  history: null,
  session: null,
  warnings: [],
});

describe("buildProviderStrip", () => {
  it("carries remote machine labels for Grok and Antigravity", () => {
    const rows = buildProviderStrip({
      claude: idle(), openai: idle(),
      grok: { data: grok({ source: { machineId: "macbook", label: "MacBook" } }), isLoading: false },
      antigravity: { data: { ...antigravity([quota({})]), source: { machineId: "macbook", label: "MacBook" } }, isLoading: false },
      now: NOW,
    });
    expect(rows[2].sourceLabel).toBe("MacBook");
    expect(rows[3].sourceLabel).toBe("MacBook");
  });
  it("always returns Claude, OpenAI, Grok, then Antigravity", () => {
    const rows = buildProviderStrip({ claude: idle(), openai: idle(), grok: idle(), antigravity: idle(), now: NOW });
    expect(rows.map((row) => row.id)).toEqual(["claude", "openai", "grok", "antigravity"]);
    expect(rows.every((row) => row.balance === null && row.status === "Unavailable")).toBe(true);
  });

  it("shows loading without a zero meter", () => {
    const rows = buildProviderStrip({ claude: loading(), openai: loading(), grok: loading(), antigravity: loading(), now: NOW });
    expect(rows.every((row) => row.status === "Loading" && row.balance === null)).toBe(true);
  });

  it("keeps a real zero and hides cached balances when credentials are missing", () => {
    const rows = buildProviderStrip({
      claude: { data: claude(0), isLoading: false },
      openai: { data: openai(33), error: { code: "MISSING_CREDENTIALS" }, isLoading: false },
      grok: { data: grok(), error: { code: "MISSING_CREDENTIALS" }, isLoading: false },
      antigravity: { data: antigravity([quota({})]), error: { code: "MISSING_SOURCE" }, isLoading: false },
      now: NOW,
    });
    expect(rows[0].balance?.percentage).toBe(0);
    expect(rows[0].balance?.label).toBe("5h");
    expect(rows[0].balance?.resetTime).toBe("2026-11-29T17:00:00Z");
    expect(rows.slice(1).every((row) => row.balance === null && row.status === "Unavailable")).toBe(true);
  });

  it("keeps the last reading after a generic error and marks a stale Grok window", () => {
    const rows = buildProviderStrip({
      claude: { data: claude(40), error: { code: "FETCH_ERROR" }, isLoading: false },
      openai: { data: openai(null), isLoading: false },
      grok: { data: grok({ stale: true, onDemand: { used: 1.25, limit: 10, currency: "USD" } }), isLoading: false },
      antigravity: idle(),
      now: NOW,
    });
    expect(rows[0].balance).toMatchObject({ percentage: 40, stale: true });
    expect(rows[0].recordedAt).toBe("2026-11-29T11:00:00Z");
    expect(rows[1]).toMatchObject({ balance: null, status: "Unavailable" });
    expect(rows[2].balance).toMatchObject({ percentage: 12, stale: true, label: "7d" });
    expect(rows[2].credit).toMatch(/left/);
  });

  it("marks every cached provider stale after a transient fetch error and blanks an expired shorter window", () => {
    const expiredClaude: ClaudeUsageData = {
      ...claude(90),
      session: win(90, "2026-11-29T11:00:00Z"),
    };
    const rows = buildProviderStrip({
      claude: { data: expiredClaude, error: { code: "FETCH_ERROR" }, isLoading: false },
      openai: { data: openai(20), error: { code: "FETCH_ERROR" }, isLoading: false },
      grok: { data: grok({ stale: false }), error: { code: "FETCH_ERROR" }, isLoading: false },
      antigravity: { data: antigravity([quota({ remainingPercent: 70 })]), error: { code: "FETCH_ERROR" }, isLoading: false },
      now: NOW,
    });
    expect(rows[0]).toMatchObject({ balance: { label: "7d", percentage: 10, stale: true }, status: null });
    expect(rows[1].balance).toMatchObject({ percentage: 20, stale: true });
    expect(rows[2].balance).toMatchObject({ percentage: 12, stale: true });
    expect(rows[3].balance).toMatchObject({ percentage: 30, stale: true });
  });

  it("uses the first amount-only pool and does not rank different units", () => {
    const rows = buildProviderStrip({
      claude: idle(), openai: idle(), grok: idle(),
      antigravity: {
        data: antigravity([
          quota({ name: "units-a", remainingPercent: null, remainingAmount: 50, resetTime: null }),
          quota({ name: "units-b", remainingPercent: null, remainingAmount: 1, resetTime: null }),
        ]),
        isLoading: false,
      },
      now: NOW,
    });
    expect(rows[3].balance).toBeNull();
    expect(rows[3].status).toContain("units-a");
    expect(rows[3].status).not.toContain("units-b");
  });

  it("does not turn a reset Grok window or an expired Antigravity pool into zero", () => {
    const rows = buildProviderStrip({
      claude: idle(),
      openai: idle(),
      grok: { data: grok({ weekly: null, windowReset: true, stale: true }), isLoading: false },
      antigravity: {
        data: antigravity([quota({ remainingPercent: 5, resetTime: "2026-11-29T11:00:00Z" })], "2026-11-29T10:00:00Z"),
        isLoading: false,
      },
      now: NOW,
    });
    expect(rows[2]).toMatchObject({ balance: null, status: "Reset · stale" });
    expect(rows[3]).toMatchObject({ balance: null, status: "Reset · stale" });
  });

  it("keeps a stale Antigravity balance and a null reset, and skips an out-of-range percent", () => {
    const fresh = buildProviderStrip({
      claude: idle(), openai: idle(), grok: idle(),
      antigravity: { data: antigravity([quota({ remainingPercent: 60, resetTime: null })], "2026-11-29T11:00:00Z"), isLoading: false },
      now: NOW,
    });
    expect(fresh[3].balance).toMatchObject({ percentage: 40, stale: true, resetTime: null, label: "gemini-5h" });

    const invalid = buildProviderStrip({
      claude: idle(), openai: idle(), grok: idle(),
      antigravity: { data: antigravity([quota({ remainingPercent: 140, resetTime: null })]), isLoading: false },
      now: NOW,
    });
    expect(invalid[3].balance).toBeNull();
    expect(invalid[3].status).toBe("Unavailable");
  });
});
