import { describe, expect, it } from "vitest";
import { antigravityAccount, claudeAccount, grokAccount, mostUsedPool, openaiAccount } from "../analytics/account-windows";
import type { ClaudeUsageData, GrokUsageData, OpenAIUsageData, UsageWindow } from "@/types";

const now = Date.parse("2026-06-01T00:00:00Z");
const window: UsageWindow = { tokensUsed: 0, tokenLimit: 0, percentage: 0, resetTime: null, level: "safe" };
describe("comparable provider windows", () => {
  it("uses actual durations and preserves reported zero", () => {
    const openai: OpenAIUsageData = { windows: [3600, 18000, 604800].map(windowSeconds => ({ ...window, label: "Account", windowSeconds })), featureLimits: [], planType: "", resetCredits: [], resetCreditsAvailable: null, credits: null, creditsDepleted: false, lastUpdated: new Date(now).toISOString() };
    expect(openaiAccount(openai).windows["5h"]).toHaveLength(1);
    expect(mostUsedPool(openaiAccount(openai).windows["7d"],now)?.used).toBe(0);
    const claude = { weekly: window, session: window, hideSessionWindow:true, modelBreakdown:[], extraUsage:null, prepaidBalance:null,cloudCredits:null,resetCredits:[],resetCreditsAvailable:null,lastUpdated:openai.lastUpdated } satisfies ClaudeUsageData;
    expect(claudeAccount(claude).windows["5h"]).toEqual([]);
    expect(claudeAccount(claude).windowStatus?.["5h"]).toBe("Hidden by usage setting");
    expect(claudeAccount(claude).windows["7d"][0].used).toBe(0);
  });

  it("keeps the reported Grok billing amount independent of weekly quota", () => {
    const grok: GrokUsageData = { weekly:null, windowReset:true, onDemand:{used:0,limit:null,currency:"USD"}, planName:"",planLabel:"",isTrial:false,readAt:new Date(now).toISOString(),lastUpdated:new Date(now).toISOString(),stale:true };
    expect(grokAccount(grok)).toMatchObject({ windows:{"5h":[],"7d":[]}, onDemand:{amount:0,currency:"USD"}, stale:true });
    expect(grokAccount(grok).windowStatus?.["7d"]).toBe("Reset since reading");
  });

  it("selects the highest-used eligible Antigravity pool within each window", () => {
    const snapshot = antigravityAccount({ history:null,session:null,warnings:[],quota:{source:"cli-quota-command",observedAt:new Date(now).toISOString(),quotas:[
      {name:"gemini-weekly",remainingPercent:92.691,remainingAmount:null,resetTime:null,disabled:false},
      {name:"3p-weekly",remainingPercent:10,remainingAmount:null,resetTime:"2026-05-30T00:00:00Z",disabled:false},
      {name:"other-weekly",remainingPercent:0,remainingAmount:null,resetTime:null,disabled:true},
      {name:"3p-5h",remainingPercent:null,remainingAmount:14,resetTime:null,disabled:false},
    ]}},now);
    expect(mostUsedPool(snapshot.windows["7d"], now)).toMatchObject({ name:"gemini-weekly", used:7.31 });
    expect(mostUsedPool(snapshot.windows["5h"], now)).toBeUndefined();
  });
});
