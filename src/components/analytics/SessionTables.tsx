import type { ReactNode } from "react";
import type { SessionAnalysisData, SessionSort } from "@/lib/analytics/session-types";
import { number, ProviderName } from "./SessionOverview";

const cell = "px-3 py-2";
const numeric = cell + " text-right tabular-nums";
const rule = "border-t border-zinc-800";
const tokenTotal = (input: number | null, output: number | null) => input === null || output === null ? null : input + output;
const dollars = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const currency = (value?: number | null) => value == null ? "—" : dollars.format(value);
function duration(ms: number | null) {
  if (ms == null) return "—";
  if (ms < 1000) return number(ms) + " ms";
  if (ms < 60000) return (ms / 1000).toLocaleString(undefined,{maximumFractionDigits:1}) + " s";
  const mins = Math.floor(ms/60000);
  return mins < 60 ? mins + " min" : Math.floor(mins/60) + " h " + mins%60 + " min";
}
function Table({ title, columns, children }: { title: string; columns: ReactNode[]; children: ReactNode }) {
  return <div className="min-w-0 overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-900" role="region" aria-label={title} tabIndex={0}>
    <table aria-label={title} className="w-full whitespace-nowrap text-left text-sm text-zinc-200">
      <thead className="bg-zinc-800/50 text-xs text-zinc-400"><tr>{columns.map((name,i)=><th key={i} scope="col" className={i < 2 ? cell : numeric}>{name}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}
function Empty({ text }: { text:string }) { return <p role="status" className="py-4 text-sm text-zinc-400">{text}</p>; }

export function SessionRecords({data, sort, order, changeSort, page, pageSize, changePage}: {
  data:SessionAnalysisData; sort:SessionSort; order:"asc"|"desc"; changeSort:(key:SessionSort)=>void; page:number; pageSize:number; changePage:(page:number)=>void;
}) {
  const column = (label:string, key:SessionSort) => <button className="hover:text-white" onClick={()=>changeSort(key)}
    aria-label={`Sort by ${label.toLowerCase()}`}>{label}{sort===key && (order==="asc"?" ↑":" ↓")}</button>;
  if (!data.recordCount) return <Empty text="No session activity recorded in this period." />;
  return <>
    <Table title="Session activity" columns={["Provider","Recorded activity",column("Time","time"),column("Tokens","tokens"),column("Duration","duration"),column("Tools","tools"),column("Recorded cost","cost"),"Status"]}>
      {data.records.map(r => <tr key={r.provider+":"+r.key} className={rule}>
        <td className={cell}><ProviderName provider={r.provider}/></td>
        <td className={cell+" min-w-40 max-w-sm whitespace-normal break-words"}><strong className="font-medium">{r.label}</strong>
          <span className="block text-xs text-zinc-400">{[r.kind.replaceAll("_", " "),r.detail,r.machine && r.machine !== "local" ? r.machine : null].filter(Boolean).join(" · ")}</span></td>
        <td className={numeric}><time dateTime={new Date(r.at).toISOString()}>{new Date(r.at).toLocaleString()}</time></td>
        <td className={numeric} title={`${number(r.input)} input · ${number(r.output)} output`}>{number(tokenTotal(r.input,r.output))}</td>
        <td className={numeric}>{duration(r.durationMs)}</td><td className={numeric}>{number(r.tools)}</td>
        <td className={numeric}>{currency(r.cost)}</td><td className={numeric}>{r.status ?? "—"}</td>
      </tr>)}
    </Table>
    <div className="flex flex-wrap items-center justify-end gap-3 text-sm text-zinc-400">
      <span>{number(page*pageSize+1)}–{number(page*pageSize+data.records.length)} of {number(data.recordCount)} records</span>
      <button className="rounded px-2 py-1 hover:bg-zinc-800 disabled:opacity-40" disabled={page===0} onClick={()=>changePage(page-1)}>Previous</button>
      <button className="rounded px-2 py-1 hover:bg-zinc-800 disabled:opacity-40" disabled={(page+1)*pageSize>=data.recordCount} onClick={()=>changePage(page+1)}>Next</button>
    </div>
  </>;
}

export function SessionModels({ data }: { data:SessionAnalysisData }) {
  if (!data.models.length) return <Empty text="No model measurements reported for this period." />;
  const total = data.models.reduce((sum, m) => sum + (tokenTotal(m.input, m.output) ?? 0), 0);
  const share = (m: SessionAnalysisData["models"][number]) => {
    const tokens = tokenTotal(m.input, m.output);
    if (tokens == null || !total) return "—";
    return (tokens / total).toLocaleString(undefined, { style: "percent", maximumFractionDigits: 1 });
  };
  return <Table title="Model usage" columns={["Provider","Model","Total tokens","Token share","Input tokens","Output tokens","Cache reads","Cache writes","Recorded cost","Model calls","Median duration","95th percentile"]}>
    {data.models.map(m=><tr className={rule} key={m.provider+":"+m.model}>
      <td className={cell}><ProviderName provider={m.provider}/></td><th className={cell+" font-medium"} scope="row">{m.model}</th>
      <td className={numeric}>{number(tokenTotal(m.input,m.output))}</td><td className={numeric}>{share(m)}</td>
      <td className={numeric}>{number(m.input)}</td><td className={numeric}>{number(m.output)}</td>
      <td className={numeric}>{number(m.cacheRead)}</td><td className={numeric}>{number(m.cacheWrite)}</td>
      <td className={numeric}>{currency(m.cost)}</td>
      <td className={numeric}>{number(m.calls)}</td><td className={numeric}>{duration(m.medianMs)}</td><td className={numeric}>{duration(m.p95Ms)}</td>
    </tr>)}
  </Table>;
}

export function SessionTools({ data }: { data:SessionAnalysisData }) {
  if (!data.tools.length) return <Empty text="No named tool calls reported for this period." />;
  return <Table title="Tool activity" columns={["Provider","Tool","Calls","Successful results","Failed results","Success rate","Average duration"]}>
    {data.tools.map(t=><tr className={rule} key={t.provider+":"+t.name}>
      <td className={cell}><ProviderName provider={t.provider}/></td><th scope="row" className={cell+" font-medium"}>{t.name}</th>
      <td className={numeric}>{number(t.calls)}</td><td className={numeric}>{number(t.success)}</td>
      <td className={numeric}>{number(t.failed)}</td>
      <td className={numeric}>{t.success != null && t.failed != null && t.success + t.failed > 0
        ? (t.success / (t.success + t.failed)).toLocaleString(undefined, {style:"percent",maximumFractionDigits:1}) : "—"}</td>
      <td className={numeric}>{duration(t.averageMs)}</td>
    </tr>)}
  </Table>;
}
