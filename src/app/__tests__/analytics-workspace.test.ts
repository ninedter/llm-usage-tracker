import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, expect, it, vi } from "vitest";
import { AnalyticsWorkspace } from "@/components/analytics/AnalyticsWorkspace";
import { ANALYTICS_PROVIDERS, type AnalyticsTab } from "@/lib/analytics-tabs";
import { emptySessionSource, type SessionAnalysisData } from "@/lib/analytics/session-types";

vi.stubGlobal("React", React);
afterAll(() => vi.unstubAllGlobals());
const state = vi.hoisted(() => ({ data: {} as SessionAnalysisData }));
vi.mock("@/hooks/use-analytics-range", () => ({
  useAnalyticsRange: () => ({ ready: true, range: { from: 0, to: Date.UTC(2026,11,1) }, preset: "all" }),
}));
vi.mock("@/hooks/use-analytics", () => ({useAnalytics: () => state, useAnalyticsDetail: () => ({})}));

const providers = ANALYTICS_PROVIDERS.filter(p=>p!=="all");
state.data = {
  activity:providers.map((p,i)=>({...emptySessionSource(p).activity,provider:p,inputTokens:100*i,outputTokens:1,sessions:i===3?null:i+1,
    avgSessionMs:i<2?(i+1)*60000:null,toolCalls:i<2?5:null,
    outcomes:i===0?{successful:1,total:1}:i===1?{successful:2,total:5}:undefined})),
  days:providers.map((p,i)=>({provider:p,date:"2026-11-29",input:100*i,output:1,sessions:null})),
  models:providers.map((p,i)=>({provider:p,model:p+"-model",input:100*i,output:1,calls:null,medianMs:null,p95Ms:null})),
  records:providers.map((p,i)=>({provider:p,key:p,at:100-i,kind:p==="antigravity"?"model_call":"session",label:p+" record",input:1,output:2,durationMs:null,tools:null,status:null})),
  recordCount:4, tools:[], unavailable:[],
};
const render=(section:"comparison"|"sessions",activeTab:AnalyticsTab)=>renderToStaticMarkup(
  React.createElement(AnalyticsWorkspace,{provider:"all",activeTab,section})
);

it("keeps the comparison and session analysis separate",()=>{
  const comparison=render("comparison","insights");
  expect(comparison).toContain('aria-label="Provider usage metrics"');
  expect(comparison).not.toContain('aria-label="Session analysis views"');
  expect(render("sessions","insights")).not.toContain('aria-label="Provider usage metrics"');
});

it("adds all four sources to one total and one trend",()=>{
  const html=render("sessions","insights");
  expect(html.match(/aria-label="Session totals"/g)).toHaveLength(1);
  expect(html.match(/>Usage trend</g)).toHaveLength(1);
  expect(html).toContain(">604<");
  expect(html).toContain("Avg. 2 min across 3 measured sessions");
  expect(html).toContain("50% successful recorded results");
  expect(html).toContain("2026-11-29 · 604 tokens");
  expect(html).toContain("Reported by Claude, OpenAI, Grok");
  expect(html).not.toMatch(/antigravity-session-title|db-session-title|grok-session-title|Provider details/);
});

it("uses one record table and one model table for all providers",()=>{
  const sessions=render("sessions","sessions"), models=render("sessions","models");
  expect(sessions.match(/<table\b/g)).toHaveLength(1);
  expect(models.match(/<table\b/g)).toHaveLength(1);
  for (const p of providers) {
    expect(sessions).toContain(p+" record"); expect(models).toContain(p+"-model");
  }
});
