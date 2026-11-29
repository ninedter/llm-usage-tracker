import { describe, expect, it, vi } from "vitest";
import { GET } from "../analytics/session-analysis/route";

const analysis = vi.hoisted(()=>vi.fn(()=>({ records:[], recordCount:0 })));
vi.mock("@/lib/analytics/session-analysis", ()=>({sessionAnalysis:analysis}));
const request=(s:string)=>new Request("http://tracker.test/api/analytics/session-analysis?"+s);
describe("unified session API",()=>{
  it("passes all four sources the same bounds and machine filter",async()=>{
    const res=GET(request("from=0&to=500&machine=edge-1&tab=sessions&sort=tokens&offset=20"));
    expect(res.status).toBe(200);
    expect(analysis).toHaveBeenLastCalledWith(["anthropic","openai","grok","antigravity"],
      {from:0,to:500,machine:"edge-1",tab:"sessions",sort:"tokens",order:"desc",limit:20},20);
  });
  it.each(["provider=invalid","machine=%2F","sort=no","order=up","limit=-1","offset=1.2","tab=history"])("rejects invalid scope or pagination %s",async suffix=>{
    expect(GET(request("from=10&to=50&"+suffix)).status).toBe(400);
  });
});
