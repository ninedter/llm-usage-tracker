import { LOCAL_MACHINE_ID } from "@/lib/machine";
import type { DbProvider } from "@/types";
import { grokHookSessionIds } from "./grok-live";

/** Exclude local Claude-compatible hook copies when the original Grok session exists. */
export function grokHookScope(provider?: DbProvider, machine?: string) {
  const ids = provider === "openai" || (machine && machine !== LOCAL_MACHINE_ID) ? [] : grokHookSessionIds();
  return ids.length ? {
    sql: " AND NOT (s.provider = 'anthropic' AND s.machine_id = ? AND s.id IN (SELECT value FROM json_each(?)))",
    args: [LOCAL_MACHINE_ID, JSON.stringify(ids)],
  } : { sql: "", args: [] };
}
