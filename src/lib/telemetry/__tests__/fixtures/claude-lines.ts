// src/lib/telemetry/__tests__/fixtures/claude-lines.ts — synthetic rows, real key names, no real text
import type { ClaudeFileCtx } from "@/lib/telemetry/claude-calls";
export const SID = "11111111-2222-4333-8444-555555555555";
export const SID2 = "99999999-8888-4777-8666-555555555555";
export const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
let n = 0;
const env = (o: { at: number; sid?: string; uuid?: string; sub?: string }) => ({
  uuid: o.uuid ?? `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, parentUuid: null, sessionId: o.sid ?? SID,
  timestamp: iso(o.at), version: "2.1.341", cwd: "/Users/me/myproj", entrypoint: "cli",
  isSidechain: Boolean(o.sub), ...(o.sub ? { agentId: o.sub } : {}) });
export type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };
// The bare form is the old-CLI shape: no thinking split, tier, speed or cache-write split.
export const usage = (i = 10, o = 5, cr = 0, cw = 0, more: Record<string, unknown> = {}) => ({ input_tokens: i, output_tokens: o,
  cache_read_input_tokens: cr, cache_creation_input_tokens: cw, ...more });
export const NEWER = { output_tokens_details: { thinking_tokens: 385 }, service_tier: "standard", speed: "fast",
  cache_creation: { ephemeral_5m_input_tokens: 36, ephemeral_1h_input_tokens: 5000 } };
export const text = (t: string): Block => ({ type: "text", text: t });
export const toolUse = (id: string, name: string, input: Record<string, unknown> = {}): Block => ({ type: "tool_use", id, name, input });
export function asst(o: { mid: string; at: number; block?: Block; u?: unknown; stop?: string | null; model?: string | null;
  ref?: string; skill?: string; sid?: string; uuid?: string; sub?: string; extra?: Record<string, unknown> }): string {
  return JSON.stringify({ ...env(o), type: "assistant", ...(o.ref ? { requestRef: o.ref } : {}),
    ...(o.skill ? { attributionSkill: o.skill, attributionPlugin: o.skill.split(":")[0] } : {}), ...o.extra,
    message: { id: o.mid, role: "assistant", ...(o.model === null ? {} : { model: o.model ?? "claude-fable-5" }),
      stop_reason: o.stop === undefined ? "tool_use" : o.stop, content: o.block ? [o.block] : [], ...(o.u === null ? {} : { usage: o.u ?? usage() }) } });
}
export const result = (o: { id: string; at: number; content?: unknown; isError?: boolean; tur?: unknown; sid?: string; sub?: string }) =>
  JSON.stringify({ ...env(o), type: "user", toolUseResult: o.tur ?? {}, message: { role: "user",
    content: [{ type: "tool_result", tool_use_id: o.id, content: o.content ?? "ok", ...(o.isError ? { is_error: true } : {}) }] } });
export const prompt = (o: { at: number; uuid?: string; sid?: string; sub?: string; extra?: Record<string, unknown> }) =>
  JSON.stringify({ ...env(o), type: "user", promptId: "p", ...o.extra, message: { role: "user", content: "synthetic prompt" } });
export const sys = (subtype: string, at: number, fields: Record<string, unknown> = {}) =>
  JSON.stringify({ ...env({ at }), type: "system", subtype, ...fields });
export const apiRequest = (id: string, at: number) => JSON.stringify({ type: "api-request", id, sessionId: SID, timestamp: iso(at), params: {} });
export const blob = (toolUseId: string) => JSON.stringify({ type: "api-request-blob", hash: "h",
  messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "copy", is_error: true }] }] });
export const lines = (...rows: string[]) => rows.map((t, i) => ({ text: t, offset: i * 1000 }));
export const ctx = (over: Partial<ClaudeFileCtx> = {}): ClaudeFileCtx => ({ sessionId: SID, agentId: SID,
  relPath: `-Users-me-myproj/${SID}.jsonl`, sidechain: false, cutoverAt: 0, previewSince: 0, now: T0 + 60_000, ...over });
