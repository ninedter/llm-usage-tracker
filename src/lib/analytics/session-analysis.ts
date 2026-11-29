import { LOCAL_MACHINE_ID } from "../machine";
import { readDbSessionSource } from "./db-session-source";
import { readGrokSessionSource } from "./grok-sessions";
import { readAntigravitySessionSource } from "./antigravity-session-source";
import { compareSessionRecords, emptySessionSource, type SessionAnalysisData, type SessionProvider, type SessionQuery, type SessionSource } from "./session-types";

type Reader = (provider: SessionProvider, query: SessionQuery) => SessionSource;
const readSource: Reader = (provider, query) => {
  if (provider === "grok") return readGrokSessionSource(query);
  if (provider === "antigravity") return readAntigravitySessionSource(query);
  return readDbSessionSource(provider, query);
};

export function sessionAnalysis(providers: SessionProvider[], query: SessionQuery, offset: number, reader: Reader = readSource): SessionAnalysisData {
  const data: SessionAnalysisData = { activity: [], days: [], models: [], tools: [], records: [], recordCount: 0, unavailable: [] };
  for (const provider of providers) {
    if (query.machine && query.machine !== LOCAL_MACHINE_ID && (provider === "grok" || provider === "antigravity")) continue;
    let source: SessionSource;
    try {
      source = reader(provider, { ...query, limit: query.limit + offset });
    } catch {
      source = emptySessionSource(provider);
      data.unavailable.push(provider);
    }
    data.activity.push({ ...source.activity, ...(source.outcomes && { outcomes: source.outcomes }), provider });
    for (const day of source.days) data.days.push({ ...day, provider });
    for (const model of source.models) data.models.push({ ...model, provider });
    for (const tool of source.tools) data.tools.push({ ...tool, provider });
    for (const record of source.records) data.records.push({ ...record, provider });
    data.recordCount += source.recordCount;
  }
  data.records.sort((a, b) => compareSessionRecords(a, b, query.sort, query.order) || a.provider.localeCompare(b.provider));
  data.records = data.records.slice(offset, offset + query.limit);
  data.models.sort((a, b) => (b.input ?? 0) + (b.output ?? 0) - (a.input ?? 0) - (a.output ?? 0) || (b.calls ?? 0) - (a.calls ?? 0) || a.model.localeCompare(b.model));
  data.tools.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
  return data;
}
