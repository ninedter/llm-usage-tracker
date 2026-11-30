import { expect, it } from "vitest";
import { sessionAnalysis } from "../analytics/session-analysis";
import { emptySessionSource, type SessionProvider, type SessionQuery } from "../analytics/session-types";

const providers:SessionProvider[]=["anthropic","openai","grok","antigravity"];
const query:SessionQuery={from:0,to:100,tab:"sessions",sort:"time",order:"desc",limit:2};
const reader=(p:SessionProvider,q:SessionQuery)=>{
  const row=emptySessionSource(p);
  row.activity.sessions=p==="antigravity"?null:1;
  const times={anthropic:[10,50],openai:[20,60],grok:[30,70],antigravity:[40,80]}[p];
  row.records=times.reverse().slice(0,q.limit).map(at=>({key:String(at),at,kind:"observation",label:"record",input:null,output:null,tools:null,durationMs:null,status:null}));
  row.recordCount=times.length;
  return row;
};

it("sorts all sources together before paginating and preserves unknown metrics",()=>{
  const first=sessionAnalysis(providers,query,0,reader), second=sessionAnalysis(providers,query,2,reader);
  expect(first.recordCount).toBe(8);
  expect([...first.records,...second.records].map(r=>r.at)).toEqual([80,70,60,50]);
  expect(first.records.map(r=>r.provider)).toEqual(["antigravity","grok"]);
  expect(first.activity.at(-1)?.sessions).toBeNull();
});
it("isolates an unavailable source while retaining machine-scoped provider rows",()=>{
  const fail=(p:SessionProvider,q:SessionQuery)=>{if(p==="grok")throw Error();return reader(p,q)};
  expect(sessionAnalysis(providers,query,0,fail).unavailable).toEqual(["grok"]);
  const remote=sessionAnalysis(providers,{...query,machine:"remote"},0,fail);
  expect(remote.activity.map(a=>a.provider)).toEqual(["anthropic","openai","grok","antigravity"]);
  expect(remote.unavailable).toEqual(["grok"]);
  expect(remote.recordCount).toBe(6);
});
