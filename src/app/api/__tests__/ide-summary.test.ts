import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({
  getMonitorStats: () => ({ events_today: 12, total_sessions: 3, total_agents: 8 }),
  getAnalyticsOverview: () => ({ session_count: 2, total_input_tokens: 41, total_output_tokens: 8, tool_call_count: 9, top_model: "test-model" }),
}));
const providers = vi.hoisted(() => ({
  getClaudeUsage: vi.fn(), getOpenAIUsage: vi.fn(), getGrokUsage: vi.fn(), getAntigravityUsage: vi.fn(),
}));
vi.mock("@/lib/providers/usage-service", () => providers);

import { GET } from "@/app/api/ide/v1/summary/route";

describe("IDE summary v1", () => {
  it("keeps provider failures isolated and exposes only formatted display fields", async () => {
    const window = { percentage: 1, level: "safe", resetTime: null };
    providers.getClaudeUsage.mockResolvedValue({ ok: true, data: {
      hideSessionWindow: true, session: { ...window, percentage: 99 }, weekly: window,
      modelBreakdown: [{ modelName: "Scoped", utilization: 77 }], resetCreditsAvailable: 2,
      prepaidBalance: { currency: "USD", amount: 15 }, private: "secret-payload",
    } });
    providers.getOpenAIUsage.mockRejectedValue(new Error("secret-payload"));
    providers.getGrokUsage.mockResolvedValue({ ok: true, data: {
      weekly: null, stale: true, windowReset: true, readAt: "2025-01-01T00:00:00Z", onDemand: null,
    } });
    providers.getAntigravityUsage.mockResolvedValue({ ok: true, data: {
      history: { conversations: 3, steps: 30, lastActivity: null, observedAt: "2024-01-01T00:00:00Z" },
      session: { model: "Gemini", inputTokens: 0, outputTokens: 4, contextPercent: null, observedAt: "2024-01-01T00:00:00Z", quotas: [
        { name: "reset bucket", remainingPercent: 0, remainingAmount: null, disabled: false, resetTime: "2024-01-02T00:00:00Z" },
        { name: "disabled", remainingPercent: 1, remainingAmount: null, disabled: true, resetTime: null },
        { name: "weekly", remainingPercent: 21, remainingAmount: null, disabled: false, resetTime: null },
      ] }, warnings: [],
    } });
    const response = await GET();
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { data } = await response.json();
    expect(data.version).toBe(1);
    expect(data.sections.map((s: { id: string }) => s.id)).toEqual(["claude", "openai", "grok", "antigravity", "activity"]);
    expect(data.sections[0]).toMatchObject({ state: "ok", summary: "7d · 1% used" });
    expect(data.sections[0].details.join(" ")).toContain("Scoped · 77% used");
    expect(data.sections[1].state).toBe("unavailable");
    expect(data.sections[2].state).toBe("stale");
    expect(data.sections[3]).toMatchObject({ state: "stale", summary: "weekly · 21% left" });
    expect(data.sections[3].details).toContain("Session input · 0 tokens");
    expect(data.sections[4].summary).toBe("12 events today");
    expect(JSON.stringify(data)).not.toMatch(/secret-payload|99%/);
  });
});
