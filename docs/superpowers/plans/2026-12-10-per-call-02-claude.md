# Claude Per-call Telemetry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn Claude Code transcripts into one `model_calls` row per API call, one `tool_steps` row per tool use and one `turns` row per turn, within about 5 s of the call, and derive `token_usage` from those rows.
**Architecture:** A pure parser (`claude-calls.ts`) turns transcript lines plus a small carried state into rows. `claude-ingest.ts` reads one file from its `file_ingest` byte cursor, resolves the agent from the subagent meta file, and writes rows, agent links, totals and the cursor in one transaction. `claude-watcher.ts` schedules it under a per-tick byte budget: live appends first, history with what is left. The hook passes `transcript_path` and `tool_use_id` so a new session is tailed at once and hook and transcript name a subagent identically.
**Tech Stack:** TypeScript strict, Next.js 16 route handlers, better-sqlite3 (synchronous), Vitest, Python 3 standard library (`python3 -S` hook).
**Spec:** docs/superpowers/specs/2026-12-10-per-call-telemetry-design.md
**Contract:** docs/superpowers/plans/2026-12-10-per-call-00-contract.md
**Depends on:** Plan 1 (`2026-12-10-per-call-01-foundation.md`), by its task numbers: 1–2 (schema, row types), 3 (masking, `toPreview`), 4 (record upserts and lists), 5 (agent links and fields, `file_ingest` cursors), 7 (`deriveTokenUsage`, which writes its own tombstones through Task 6), 9 (preview expiry), 10–11 (`validateSyncRow`, `readOutboxPage`, used by two tests), 14 (the session purge also deletes the new records).

## Global Constraints

- Provider is `"anthropic"`. Every row the transcript reader writes uses `LOCAL_MACHINE_ID` (`local`); only `processMonitorEvent` passes another machine id through.
- Ids: `session_id` = transcript `sessionId`; main agent id = `session_id`; subagent agent id = `${session_id}:sub:${toolUseId}`; `call_id` = `message.id`; `step_id` = `tool_use` id. A subagent file with no launching `toolUseId` gets `${session_id}:sub:agent-<file id>` and no link. Old `:sub:<ms>` agent rows stay as they are.
- Timings: tail every 2 s for files active in the last 5 min (`5 * 60_000`); discovery scan every 60 s; target a call visible locally in ~5 s and on the hub in ~7 s.
- Previews are masked and capped at 2,000 characters by `toPreview` before any write, and are written only for records ending within the last 30 days (`30 * 86_400_000` ms). Never store full text. `file_ingest.state` never holds prompt, reply or tool text.
- Never read `session-owner`, `session_context`, `instructions` or `wireToolInputs` into a record (`DROP_FIELDS`); never read `toolUseResult.usage` or `toolUseResult.totalTokens`.
- Token convention (contract): `output_tokens` includes thinking; `reasoning_tokens` is that subset and is never added on top. `request_count` and `model_usage` are `NULL` on every Claude row.
- A value the transcript does not carry is `NULL`, never 0 and never estimated: no latency without a matching `api-request`, no turn duration without `turn_duration`, no `cache_write_1h_tokens`, `service_tier`, `speed` or `attribution_plugin` unless reported.
- Unknown or malformed rows are skipped and counted in the file's `state.skipped`; they never throw and never hold the cursor back.
- Work per tick is bounded: `TICK_BYTE_BUDGET = 16 * 1024 * 1024` bytes for every read in one 2 s tick, of which history may use at most 12 MiB (`LIVE_RESERVE_BYTES = 4 * 1024 * 1024`). A tick exceeds the budget only to finish one line (`MAX_LINE_BYTES = 8 * 1024 * 1024`). better-sqlite3 blocks the event loop.
- `token_usage` rows for Claude keep `cost = 0` and come only from `deriveTokenUsage(sessionId, "anthropic")`, called once every transcript of the session has been read to its end.
- Ingesters never broadcast `telemetry_updated`: plan 6's post-commit store notifier is the only local producer.
- Claude-specific hook writes (deterministic subagent ids, links, hook steps) need a verified Claude origin: provider `anthropic` and a `transcript_path` inside the Claude projects directory whose file name is the event's session id.
- The hook stays one `python3 -S` process with no new network call and unchanged budgets (3 s per port, 0.75 s for the port-file candidate).
- The transcript directory is mounted read-only (`~/.claude/projects` → `/claude-projects`, `CLAUDE_PROJECTS_DIR`); the DB stays in the `llm-tracker-data` named volume.
- Fixtures are hand-written synthetic lines with the real key names. Never copy prompt, reply, file or command text from a real transcript.
- DB tests set `process.env.LLM_DATA_DIR = mkdtempSync(...)` before `await import("@/lib/db")`. Raw SQL, prepared statements, timestamps in epoch ms.

## Review Focus

Measured on this Mac on 2026-12-10: 2,040 transcript files, 2.5 GB, longest line 2.73 MB, largest file 44.9 MB.

1. Every live call arrives in pieces: its rows, and a `tool_use` and its `tool_result`, land in different 2 s tails. Task 5, `merges a call and its tool result across two tails`.
2. Resumed and forked sessions copy history: 822 `message.id` values sit in more than one session file here; 113 rows (48 ids) are rewritten with the new session id and marked with `requestSessionId`. Task 8, `keeps each call with the session that made it` (both read orders).
3. First start reads 2.5 GB while sessions are running, and the running session's own transcript is tens of MB that nobody has read. Task 11, `keeps every tick inside its byte budget, serves live appends first and still moves history`.
4. The upgrade meets sessions that already have totals from the old watcher; a half-read session must not replace them. Task 7, `keeps legacy totals until the whole session is read, then replaces them and tombstones the stale model`.
5. A machine with the opt-in retention purge on: transcripts of purged sessions are still on disk and get touched, copied and resumed. Task 9, `does not bring back a purged session when its transcript is touched or copied` and `records only the new work of a purged session that is resumed`.

---

## File Structure

| Create | Responsibility |
|---|---|
| `src/lib/telemetry/claude-calls.ts` | Pure parser: transcript lines + carried state → call, step and turn rows. Also the nudge registry and host-to-container path mapping. No DB, no file reads. |
| `src/lib/telemetry/claude-ingest.ts` | Read one transcript file from its cursor; resolve its agent from the meta file; write rows, session, agents, links, totals and cursor in one transaction. Hook-first step rows. |
| `src/lib/telemetry/__tests__/fixtures/claude-lines.ts` | Synthetic transcript line builders shared by the four test files. |
| `src/lib/telemetry/__tests__/claude-calls.test.ts` | Parser and path-mapping tests (no DB). |
| `src/lib/telemetry/__tests__/claude-ingest.test.ts` | Cursor, agent, link, totals, ownership and retention tests (temp DB + temp projects dir). |
| `src/lib/telemetry/__tests__/claude-watcher.test.ts` | Discovery, live-first scheduling, byte budget, idle files, cutover. |
| `src/lib/telemetry/__tests__/claude-hook.test.ts` | Python hook body, `processMonitorEvent` subagent ids and hook steps, events-route nudge. |

| Modify / delete | Responsibility in this plan |
|---|---|
| `src/lib/providers/claude-watcher.ts:1-278` | Rewritten: file discovery, live set, history queue, timers. `claudeProjectsDir()` (33-41) and `startClaudeUsageWatcher` keep their names (`src/instrumentation.ts:14-15`, plan 6). |
| `src/lib/providers/claude-transcript.ts`, `src/lib/__tests__/claude-transcript.test.ts` | Deleted in Task 11; their still-valid cases are ported in Tasks 1, 6 and 7. |
| `src/lib/monitor-ingest.ts:28-44,128-196` | New hook inputs, verified-origin gate, deterministic subagent id, hook-first steps. |
| `src/app/api/monitor/events/route.ts:37-62` | Call `nudgeClaudeTranscript`. |
| `hooks/agent-monitor-hook.py:61-170` | Send `tool_use_id`, `transcript_path`, `caller_agent_id`, `tool_outcome`; read `tool_response`; treat `Task` like `Agent`. |
| `CLAUDE.md:24` | Describe the new Claude ingestion. |

Shared fixture module, created in Task 1 (used by every test below):

```ts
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
```

---

### Task 1: Calls from assistant rows

**Files:** Create `src/lib/telemetry/claude-calls.ts`, `src/lib/telemetry/__tests__/fixtures/claude-lines.ts` (above). Test `src/lib/telemetry/__tests__/claude-calls.test.ts`. Field paths: research `claude-transcript-fields.md` §1 (lines 18–44); the validation being ported is `src/lib/providers/claude-transcript.ts:89-115`.

**Interfaces:** Consumes `ModelCallRow`, `ToolStepRow`, `TurnRow`, `SourceRef` (`@/types`, plan 1 Task 2) and `toPreview(value, max?)` (`@/lib/telemetry/redact`, plan 1 Task 3). Produces:

```ts
export interface ClaudeFileCtx { sessionId: string; agentId: string; relPath: string; sidechain: boolean;
  cutoverAt: number; previewSince: number; now: number;
  owns?: (callId: string) => boolean;     // false = another session already stored this call (Task 8 supplies it)
  provisional?: boolean }                 // true = no turn tracking: calls and steps get turn_id NULL, turns stay [] (Task 3)
export interface ClaudeFileState { v: 1; line: number; firstTs: number | null; lastTs: number | null; model: string | null;
  calls: Record<string, OpenCall>;        // message.id → numbers, times, ids and source position; never reply text; newest 16 kept
  dropped: string[];                      // message ids skipped because another session owns them; newest 64 kept
  requests: Record<string, number>;       // api-request id → timestamp ms; newest 64 kept
  turn: OpenTurn | null; pendingCompact: { pre: number | null; post: number | null } | null;
  openSteps: string[];                    // tool_use ids with no result yet; newest 64 kept
  skipped: Record<string, number>;        // malformed, other_type, synthetic, no_usage, foreign_session, copied_history, duplicate_other_session,
                                          // orphan_marker, orphan_result, oversize_line, retention_skipped
  // Owned by claude-ingest.ts (Tasks 5 and 9); the parser copies them through unchanged.
  ino: string | null; head: string | null; mark: string | null; skipLine: boolean; eof: boolean; seen: number | null;
  tail: { offset: number; state: ClaudeFileState } | null }
export interface RawLine { text: string; offset: number }          // offset = byte offset of the line start in the file
export interface StepResult { step_id: string; ended_at: number | null; outcome: "ok" | "error" | "cancelled" | "unknown";
  native_duration_ms: number | null; result_preview: string | null; result_bytes: number | null }
export interface ParseOutput { calls: ModelCallRow[];
  continued: string[];                    // call ids whose first row was in an earlier chunk: `preview` holds only this chunk's text
  steps: ToolStepRow[]; late: StepResult[]; turns: TurnRow[]; state: ClaudeFileState;
  info: { cwd: string | null; entrypoint: string | null } }
export function newClaudeState(): ClaudeFileState
export function parseClaudeLines(lines: RawLine[], state: ClaudeFileState, ctx: ClaudeFileCtx): ParseOutput   // input state is not mutated
```

`OpenCall` and `OpenTurn` are private. This task fills `calls`, `continued`, `info` and `state`; `steps`, `late` and `turns` stay `[]` until Tasks 2 and 3.

- [ ] **Step 1: Write the failing tests**

```ts
it("stores one call per message.id with the last row's usage and the newer fields", () => {
  const out = parseClaudeLines(lines(
    apiRequest("req-1", T0),
    asst({ mid: "m1", at: T0 + 2813, ref: "req-1", block: text("hello"), u: usage(4, 120, 63502, 5036, NEWER), stop: null, skill: "superpowers:brainstorming" }),
    asst({ mid: "m1", at: T0 + 3209, ref: "req-1", block: toolUse("toolu_1", "Read", { file_path: "/a/b.ts" }), u: usage(4, 1031, 63502, 5036, NEWER), stop: "tool_use" }),
  ), newClaudeState(), ctx());
  expect(out.calls).toEqual([expect.objectContaining({ provider: "anthropic", call_id: "m1", session_id: SID, agent_id: SID, granularity: "call",
    request_count: null, model_usage: null, model: "claude-fable-5", started_at: T0, ended_at: T0 + 3209, latency_ms: 3209, latency_source: "api_request",
    input_tokens: 4, output_tokens: 1031, cache_read_tokens: 63502, cache_write_tokens: 5036, cache_write_1h_tokens: 5000, reasoning_tokens: 385,
    usage_quality: "exact", stop_reason: "tool_use", skill: "superpowers:brainstorming", attribution_plugin: "superpowers",
    service_tier: "standard", speed: "fast", context_tokens: 68542, context_window: null, preview: "hello", origin: "live", updated_at: T0 + 60_000 })]);
  expect(JSON.parse(out.calls[0].source_ref!)).toEqual({ path: `-Users-me-myproj/${SID}.jsonl`, offset: 1000, line: 2 });
  expect(out.info).toEqual({ cwd: "/Users/me/myproj", entrypoint: "cli" });
  expect([out.state.firstTs, out.state.lastTs]).toEqual([T0 + 2813, T0 + 3209]);
});

it("skips rows it cannot trust without inventing calls", () => {
  const out = parseClaudeLines(lines(
    asst({ mid: "syn", at: T0, model: "<synthetic>", u: usage(0, 0) }),            // API-error placeholder
    asst({ mid: "nou", at: T0 + 1, u: null }),                                     // no usage object
    asst({ mid: "other", at: T0 + 2, sid: SID2 }),                                 // copied row that kept the other session's id
    asst({ mid: "copy", at: T0 + 2, extra: { requestSessionId: SID2 } }),          // copied row rewritten with this session's id
    asst({ mid: "nomodel", at: T0 + 2, model: null }),                             // valid JSON, no model
    asst({ mid: "badusage", at: T0 + 2, u: "12" }),                                // usage is not an object
    "null", "[]",                                                                  // valid JSON, not a record
    '{"type":"assistant","sessionId":"' + SID + '","message":{"id":"cut"',         // half-written line
    JSON.stringify({ type: "mode", sessionId: SID }),                              // bookkeeping row
    asst({ mid: "old", at: T0 + 3, stop: null, u: { ...usage(7, 3, 20, 1), output_tokens: "3" } }),   // old CLI shape; a non-numeric counter reads as 0
  ), newClaudeState(), ctx());
  expect(out.calls.map((c) => c.call_id)).toEqual(["old"]);
  expect(out.calls[0]).toMatchObject({ stop_reason: null, started_at: null, latency_ms: null, latency_source: null, input_tokens: 7, output_tokens: 0,
    reasoning_tokens: 0, cache_write_1h_tokens: null, service_tier: null, speed: null, skill: null, attribution_plugin: null, context_tokens: 28, ended_at: T0 + 3 });
  expect(out.state.skipped).toMatchObject({ synthetic: 1, no_usage: 1, foreign_session: 1, copied_history: 1, malformed: 5, other_type: 1 });
  expect(out.state.line).toBe(11);
});

it("carries an open call across chunks without keeping reply text in the state", () => {
  const a = parseClaudeLines(lines(apiRequest("req-1", T0),
    asst({ mid: "m1", at: T0 + 1000, ref: "req-1", skill: "superpowers:brainstorming", stop: "tool_use", block: text("one-fixture") })), newClaudeState(), ctx());
  const b = parseClaudeLines(lines(asst({ mid: "m1", at: T0 + 1500, ref: "req-1", stop: null, block: text("two") }),
    asst({ mid: "m2", at: T0 + 4000 })), a.state, ctx());
  expect(b.calls.map((c) => [c.call_id, c.skill, c.stop_reason, c.preview, c.started_at, c.latency_ms])).toEqual([
    ["m1", "superpowers:brainstorming", "tool_use", "two", T0, 1500], ["m2", null, "tool_use", null, null, null]]);
  expect(b.continued).toEqual(["m1"]);                                             // the caller prepends the stored preview (Task 5)
  expect(JSON.parse(b.calls[0].source_ref!).line).toBe(2);                         // still the call's first row
  expect(JSON.stringify(a.state)).not.toContain("one-fixture");
  expect([a.state.line, b.state.line]).toEqual([2, 4]);                            // a.state was not mutated by the second parse
});

it("labels history, withholds its previews, and drops a call another session owns", () => {
  const out = parseClaudeLines(lines(asst({ mid: "m1", at: T0, block: text("old") }), asst({ mid: "m2", at: T0 + 20_000, block: text("new") }),
    asst({ mid: "dup", at: T0 + 20_001 }), asst({ mid: "dup", at: T0 + 20_002 })),
    newClaudeState(), ctx({ cutoverAt: T0 + 10_000, previewSince: T0 + 10_000, owns: (id) => id !== "dup" }));
  expect(out.calls.map((c) => [c.call_id, c.origin, c.preview])).toEqual([["m1", "backfill", null], ["m2", "live", "new"]]);
  expect([out.state.skipped.duplicate_other_session, out.state.dropped]).toEqual([1, ["dup"]]);
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-calls.test.ts -t "stores one call per message.id"`. Expected: cannot resolve `@/lib/telemetry/claude-calls`.
- [ ] **Step 3: Implement `parseClaudeLines(lines, state, ctx)` in `src/lib/telemetry/claude-calls.ts`** — `structuredClone` the state, `JSON.parse` every line, dispatch on the top-level `type`, and emit one merged row per `message.id` touched in this chunk, in order of first appearance. Rules the tests don't spell out:
  - **Line gate**, in order, each counted once: not parseable or not a plain object → `malformed`; `type` not `assistant`, `user`, `system` or `api-request` → `other_type`; `sessionId` (or `session_id`) differs from `ctx.sessionId`, case-insensitively → `foreign_session`; an `assistant`/`user`/`system` row with an unparsable `timestamp` or no `uuid` → `malformed`. Rows past the gate (except `api-request`) widen `state.firstTs`/`lastTs` and supply the first `cwd` and `entrypoint`.
  - **Assistant gate**, in order: `requestSessionId` is a string naming another session → `copied_history` (the marker Claude Code puts on history it copies into a resumed session); `message` not an object, `message.id` or `message.model` not a non-empty string, or `message.usage` present but not a plain object → `malformed`; model `<synthetic>` → `synthetic`; no `message.usage` → `no_usage`; id in `state.dropped` → skipped silently; first row of an id for which `ctx.owns?.(id) === false` → `duplicate_other_session` and the id joins `state.dropped`. Only a row that passes is a call row. A skipped row changes nothing but `skipped`, `dropped`, `line` and the time bounds; the one exception is the API-error placeholder in Task 3's rule 4.
  - Per call keep, as numbers and ids only: first and last row time, the usage of the **last** row, the last **non-null** `stop_reason`, `attributionSkill` and `attributionPlugin` from any of its own rows, `requestRef`, the first row's `SourceRef`, and its turn id (Task 3). `started_at` = `requests[requestRef]` captured on first match, else `NULL`; `ended_at` = last row time.
  - Usage: a counter that is not a finite number ≥ 0 reads as 0. `reasoning_tokens` = `output_tokens_details.thinking_tokens ?? 0`; `cache_write_1h_tokens` = `cache_creation.ephemeral_1h_input_tokens` when `cache_creation` is an object, else `NULL`; `service_tier` and `speed` as reported strings, else `NULL`; `context_tokens` = input + cache read + cache write.
  - `preview`: only when `ended_at >= ctx.previewSince`: `toPreview` of this chunk's `text` blocks joined by `"\n"` in file order (thinking blocks excluded), `NULL` when there are none.
  - `origin` = `ended_at < ctx.cutoverAt ? "backfill" : "live"`. `state.line` counts every line consumed; `SourceRef.line` is 1-based.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-calls.test.ts` → 4 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-calls.ts src/lib/telemetry/__tests__/fixtures/claude-lines.ts src/lib/telemetry/__tests__/claude-calls.test.ts` and `git commit -m "feat(claude): parse transcript rows into per-call records"`.

### Task 2: Tool steps

**Files:** Modify `src/lib/telemetry/claude-calls.ts`. Test `src/lib/telemetry/__tests__/claude-calls.test.ts`. Field paths: research `claude-transcript-fields.md` §5 and `check-claude-transcript-fields.md` (timing sources, the `api-request-blob` trap).

**Interfaces:** Consumes Task 1's parser. Produces `ParseOutput.steps` (a `tool_use` seen in this chunk, already merged with its result when that is in the same chunk), `ParseOutput.late` (results whose `tool_use` is not in this chunk), and:

```ts
export function applyStepResult(step: ToolStepRow, r: StepResult, now: number): ToolStepRow
export function mcpServerOf(toolName: string): string | null      // "mcp__<server>__<tool>" → "<server>", split at the first "__" after the prefix
```

- [ ] **Step 1: Write the failing tests**

```ts
it("pairs tool_use with tool_result and records where each duration came from", () => {
  const out = parseClaudeLines(lines(
    asst({ mid: "m1", at: T0, block: toolUse("toolu_bash", "Bash", { command: "x", description: "d" }) }),
    asst({ mid: "m1", at: T0, block: toolUse("toolu_web", "WebSearch", { query: "q" }) }),
    asst({ mid: "m1", at: T0, block: toolUse("toolu_agent", "Agent", { description: "d", subagent_type: "Explore", prompt: "p" }) }),
    asst({ mid: "m1", at: T0, block: toolUse("toolu_mcp", "mcp__claude_ai_Notion__notion-search", { query: "q" }) }),
    asst({ mid: "m1", at: T0, block: toolUse("toolu_skill", "Skill", { skill: "superpowers:brainstorming" }) }),
    asst({ mid: "m1", at: T0, block: toolUse("toolu_edit", "Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" }) }),
    result({ id: "toolu_bash", at: T0 + 172 }),
    blob("toolu_bash"),                                                              // untimestamped copy: must change nothing
    result({ id: "toolu_web", at: T0 + 5465, tur: { durationSeconds: 5.276 } }),
    result({ id: "toolu_agent", at: T0 + 56505, tur: { status: "completed", totalDurationMs: 56143, totalTokens: 113787,
      usage: { input_tokens: 2, output_tokens: 7504, cache_read_input_tokens: 74366, cache_creation_input_tokens: 31915 } } }),
    result({ id: "toolu_edit", at: T0 + 300, isError: true, content: "boom" }),
  ), newClaudeState(), ctx());
  const step = (id: string) => out.steps.find((s) => s.step_id === id)!;
  expect(step("toolu_bash")).toMatchObject({ provider: "anthropic", session_id: SID, agent_id: SID, call_id: "m1", tool_name: "Bash",
    mcp_server: null, skill: null, child_agent_id: null, outcome: "ok", exit_code: null, started_at: T0, ended_at: T0 + 172,
    duration_ms: 172, duration_source: "timestamps", result_preview: "ok", result_bytes: 2, files_affected: null, origin: "live" });
  expect(step("toolu_web")).toMatchObject({ duration_ms: 5276, duration_source: "native" });
  expect(step("toolu_agent")).toMatchObject({ duration_ms: 56143, duration_source: "native", outcome: "ok", child_agent_id: `${SID}:sub:toolu_agent` });
  expect(step("toolu_mcp")).toMatchObject({ tool_name: "mcp__claude_ai_Notion__notion-search", mcp_server: "claude_ai_Notion",
    outcome: "running", ended_at: null, duration_ms: null, duration_source: null });
  expect(step("toolu_skill")).toMatchObject({ tool_name: "Skill", skill: "superpowers:brainstorming" });
  expect(step("toolu_edit")).toMatchObject({ outcome: "error", files_affected: '["/repo/a.ts"]', result_preview: "boom" });
  expect(JSON.parse(step("toolu_web").source_ref!)).toEqual({ path: `-Users-me-myproj/${SID}.jsonl`, offset: 1000, line: 2 });
  expect(out.calls).toHaveLength(1);                                                  // the Agent result's usage made no call
  expect(out.calls[0]).toMatchObject({ input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 });
  expect(out.state.openSteps).toEqual(["toolu_mcp", "toolu_skill"]);
});

it("returns a result whose tool_use it has not seen as late, and opens no step for a dropped call", () => {
  const a = parseClaudeLines(lines(asst({ mid: "m1", at: T0, block: toolUse("toolu_1", "Bash", { command: "x" }) })), newClaudeState(), ctx());
  const b = parseClaudeLines(lines(result({ id: "toolu_1", at: T0 + 250, tur: { interrupted: true } })), a.state, ctx());
  expect(b.steps).toEqual([]);
  expect(b.late).toEqual([{ step_id: "toolu_1", ended_at: T0 + 250, outcome: "cancelled", native_duration_ms: null, result_preview: "ok", result_bytes: 2 }]);
  expect(applyStepResult(a.steps[0], b.late[0], T0 + 300)).toMatchObject({ outcome: "cancelled", ended_at: T0 + 250,
    duration_ms: 250, duration_source: "timestamps", result_preview: "ok", updated_at: T0 + 300 });
  expect(b.state.openSteps).toEqual([]);
  const c = parseClaudeLines(lines(asst({ mid: "dup", at: T0, block: toolUse("toolu_x", "Bash") }), result({ id: "toolu_x", at: T0 + 5 })),
    newClaudeState(), ctx({ owns: () => false }));
  expect([c.calls, c.steps, c.state.openSteps]).toEqual([[], [], []]);
  expect(c.late.map((r) => r.step_id)).toEqual(["toolu_x"]);                          // the caller checks who owns the stored step (Task 8)
  expect(mcpServerOf("mcp__plugin_brand-voice_figma__authenticate")).toBe("plugin_brand-voice_figma");
  expect(mcpServerOf("Bash")).toBeNull();
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-calls.test.ts -t "pairs tool_use with tool_result"`. Expected: `step("toolu_bash")` is undefined (`out.steps` is empty).
- [ ] **Step 3: Implement step extraction, `applyStepResult(step, r, now)` and `mcpServerOf(toolName)` in `src/lib/telemetry/claude-calls.ts`** — a `tool_use` block in a call row opens a step; a `tool_result` block in a `type: "user"` row closes it. Rules the tests don't spell out:
  - `started_at` = the assistant row's time; `input_preview`/`input_bytes` from `toPreview(block.input)`; `child_agent_id` only for tool names `Agent` and `Task`; `skill` only for `Skill` with a string `input.skill`.
  - `files_affected` = `JSON.stringify` of the masked string values of `input.file_path`, `input.notebook_path`, `input.path` that are present, else `NULL`.
  - Result outcome: `toolUseResult.interrupted === true` → `cancelled`; else `is_error === true` → `error`; else `ok`. Native duration: finite `toolUseResult.totalDurationMs`, else `Math.round(toolUseResult.durationSeconds * 1000)`; used only when the row holds exactly one `tool_result` block.
  - `applyStepResult`: native → `duration_source: "native"`; else both times known → `ended_at - started_at`, `"timestamps"`; else both `NULL`. A result with `ended_at: null` (Task 3's `unknown`) leaves time fields alone.
  - Previews follow `ctx.previewSince` (step time = `started_at`); origin = `started_at < ctx.cutoverAt ? "backfill" : "live"`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-calls.test.ts` → 6 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-calls.ts src/lib/telemetry/__tests__/claude-calls.test.ts` and `git commit -m "feat(claude): reconstruct tool steps with duration source"`.

### Task 3: Turns

**Files:** Modify `src/lib/telemetry/claude-calls.ts`. Test `src/lib/telemetry/__tests__/claude-calls.test.ts`. Field paths: research `claude-transcript-fields.md` §2; line 35 for "every row of a call carries the final `stop_reason`".

**Interfaces:** Produces `ParseOutput.turns` (one `TurnRow` per turn changed in this chunk, last version), `turn_id` on calls and steps, and `unknown` outcomes for steps a closed turn left open. `turn_id` = `${sessionId}:turn:${uuid of the row that opened it}`; `ttft_ms` is always `NULL` for Claude.

- [ ] **Step 1: Write the failing tests**

```ts
it("closes a turn from turn_duration and adds hook and compaction figures", () => {
  const out = parseClaudeLines(lines(
    prompt({ at: T0, uuid: "u-1" }),
    asst({ mid: "m1", at: T0 + 1000, block: toolUse("toolu_1", "Bash") }),
    result({ id: "toolu_1", at: T0 + 1200 }),
    sys("compact_boundary", T0 + 1300, { compactMetadata: { trigger: "auto", preTokens: 1001146, postTokens: 52000 } }),
    asst({ mid: "m2", at: T0 + 2000, stop: "end_turn", block: text("done") }),
    sys("stop_hook_summary", T0 + 2100, { hookCount: 2, hookInfos: [
      { command: "CLAUDE_HOOK_TYPE=Stop /x/hooks/agent-monitor-hook.sh", durationMs: 41 }, { command: "/x/other.sh", durationMs: 9 }] }),
    sys("turn_duration", T0 + 2200, { durationMs: 173766, messageCount: 126 }),
  ), newClaudeState(), ctx());
  expect(out.turns).toEqual([expect.objectContaining({ provider: "anthropic", turn_id: `${SID}:turn:u-1`, session_id: SID, agent_id: SID,
    started_at: T0, ended_at: T0 + 2200, duration_ms: 173766, ttft_ms: null, outcome: "completed",
    compact_pre_tokens: 1001146, compact_post_tokens: 52000, hook_ms: 50, tracker_hook_ms: 41, origin: "live" })]);
  expect(out.calls.map((c) => c.turn_id)).toEqual([`${SID}:turn:u-1`, `${SID}:turn:u-1`]);
  expect(out.steps[0].turn_id).toBe(`${SID}:turn:u-1`);
});

it("keeps one turn when every row of the last call says end_turn and the rows arrive in two tails", () => {
  const a = parseClaudeLines(lines(prompt({ at: T0, uuid: "u-1" }),
    asst({ mid: "m1", at: T0 + 1000, stop: "end_turn", block: text("a") })), newClaudeState(), ctx());
  const b = parseClaudeLines(lines(asst({ mid: "m1", at: T0 + 1400, stop: "end_turn", block: text("b") }),
    sys("stop_hook_summary", T0 + 1500, { hookInfos: [{ command: "/x/hooks/agent-monitor-hook.sh", durationMs: 12 }] }),
    sys("turn_duration", T0 + 1600, { durationMs: 1600 })), a.state, ctx());
  expect(a.turns).toEqual([expect.objectContaining({ turn_id: `${SID}:turn:u-1`, outcome: "completed", ended_at: T0 + 1000, duration_ms: null })]);
  expect(b.turns).toEqual([expect.objectContaining({ turn_id: `${SID}:turn:u-1`, outcome: "completed", ended_at: T0 + 1600, duration_ms: 1600,
    hook_ms: 12, tracker_hook_ms: 12 })]);
  expect(b.calls).toEqual([expect.objectContaining({ call_id: "m1", turn_id: `${SID}:turn:u-1`, ended_at: T0 + 1400 })]);
});

it("ends a turn without turn_duration and never leaves its steps running", () => {
  const main = parseClaudeLines(lines(
    sys("turn_duration", T0 - 9, { durationMs: 5 }),                                             // no turn yet: counted, ignored
    sys("compact_boundary", T0 - 5, { compactMetadata: { preTokens: 900, postTokens: 100 } }),   // between turns: lands on the next one
    prompt({ at: T0, uuid: "u-1" }),
    asst({ mid: "m1", at: T0 + 1000, block: toolUse("toolu_1", "Bash") }),                       // interrupted: no result, no end_turn
    prompt({ at: T0 + 5000, uuid: "u-2" }),
    asst({ mid: "syn", at: T0 + 6000, model: "<synthetic>", u: usage(0, 0), extra: { isApiErrorMessage: true } }),
    prompt({ at: T0 + 7000, uuid: "u-3" }),                                                      // no call, no error: no turn row
  ), newClaudeState(), ctx());
  expect(main.turns.map((t) => [t.turn_id, t.outcome, t.ended_at, t.duration_ms, t.compact_pre_tokens, t.hook_ms])).toEqual([
    [`${SID}:turn:u-1`, "aborted", T0 + 1000, null, 900, null], [`${SID}:turn:u-2`, "error", T0 + 6000, null, null, null]]);
  expect(main.steps[0]).toMatchObject({ step_id: "toolu_1", outcome: "unknown", ended_at: null, duration_ms: null });
  expect(main.state.skipped.orphan_marker).toBe(1);

  const sub = parseClaudeLines(lines(prompt({ at: T0, uuid: "u-9", sub: "a1" }),
    asst({ mid: "s1", at: T0 + 800, sub: "a1", block: toolUse("toolu_h", "SubagentHandback") })),
    newClaudeState(), ctx({ sidechain: true, agentId: `${SID}:sub:toolu_A` }));
  expect(sub.turns[0]).toMatchObject({ turn_id: `${SID}:turn:u-9`, agent_id: `${SID}:sub:toolu_A`, outcome: "completed", ended_at: T0 + 800, duration_ms: null });
  expect(sub.steps[0].outcome).toBe("running");                                                  // the closing tool's own step is left alone

  const dup = parseClaudeLines(lines(asst({ mid: "dup", at: T0, block: toolUse("toolu_x", "Bash") })), newClaudeState(), ctx({ owns: () => false }));
  expect([dup.turns, dup.state.turn]).toEqual([[], null]);                                       // a dropped call opens no turn
  const tail = parseClaudeLines(lines(prompt({ at: T0, uuid: "u-1" }), asst({ mid: "m1", at: T0 + 1 })), newClaudeState(), ctx({ provisional: true }));
  expect([tail.turns, tail.calls[0].turn_id, tail.state.turn]).toEqual([[], null, null]);
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-calls.test.ts -t "closes a turn from turn_duration"`. Expected: `out.turns` is `[]`.
- [ ] **Step 3: Implement the turn rules in `parseClaudeLines`** — one `OpenTurn` in state (the current turn, or the last closed one), applied in file order. With `ctx.provisional` none of this runs.

  1. **Open.** The first row of a new call, or a `user` row that is neither a `tool_result` row nor `isCompactSummary`, opens a turn when none is open: `started_at` = row time, `outcome: "running"`, taking `pendingCompact` if set. Every `assistant` or `user` row seen while a turn is open sets that turn's last row time.
  2. **New prompt.** A `user` row that is not a `tool_result` row, not `isMeta` and not `isCompactSummary`, arriving while a turn is open: if that turn has a call, close it `aborted` at its last row time and open a new one; if it has no call, replace it.
  3. **Call.** The first row of a message id binds the call to the open turn for good. `stop_reason === "end_turn"` on a row of the call closes that turn `completed` at the row's time if it is still open. A later row of an already bound call never opens a turn: it moves its own turn's last row time, and that turn's `ended_at` when the turn is closed with no `duration_ms` yet. In a sidechain file only, a `tool_use` named `SubagentHandback` or `StructuredOutput` closes the turn like `end_turn` (subagent files have no `turn_duration`; measured 0 of 1,717).
  4. **API error.** A `<synthetic>` row with `isApiErrorMessage === true` closes the open turn `error` at that time; with no open turn it does nothing. `error` survives rule 5.
  5. **`turn_duration`.** On the current or last turn, when its `duration_ms` is still `NULL`: set `duration_ms = durationMs`, `ended_at` = row time, close it `completed`. With no such turn, count `orphan_marker`.
  6. **`stop_hook_summary`.** On the current or last turn: `hook_ms += Σ hookInfos[].durationMs`; `tracker_hook_ms += Σ durationMs` of entries whose `command` contains `agent-monitor-hook`. Both start from `NULL`.
  7. **`compact_boundary`.** `compactMetadata.preTokens` / `postTokens` go on the open turn (last wins); with no open turn they wait in `pendingCompact`.
  8. **Sweep.** When rules 2, 3 (`end_turn`), 4 or 5 close a turn, every id still in `openSteps` becomes a `StepResult` with `outcome: "unknown"`, `ended_at: null` (merged into `steps` when the `tool_use` is in this chunk, else `late`).

  A turn is emitted only once it has a call or an error. Turn origin = `(ended_at ?? last row time) < ctx.cutoverAt ? "backfill" : "live"`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-calls.test.ts` → 9 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-calls.ts src/lib/telemetry/__tests__/claude-calls.test.ts` and `git commit -m "feat(claude): derive turns, compaction and stop-hook timing"`.

### Task 4: Subagent identity from the meta file

**Files:** Create `src/lib/telemetry/claude-ingest.ts`. Test `src/lib/telemetry/__tests__/claude-ingest.test.ts`. Layout: research `claude-transcript-fields.md` §0 and §4 (lines 86–104); session-file patterns at `src/lib/providers/claude-watcher.ts:16-17`.

**Interfaces:** Consumes `maskSecrets` (`@/lib/telemetry/redact`). Produces:

```ts
export interface ClaudeAgentRef { sessionId: string; agentId: string; sidechain: boolean;
  mainFile: string;                    // <projectsDir>/<slug>/<sessionId>.jsonl, whether or not it exists
  parentAgentId: string | null;        // agents.parent_agent_id (same-session FK, src/lib/db.ts:81): null only for the main agent
  parentFile: string | null;           // transcript path of the parent when the parent is itself a subagent
  linked: boolean;                     // the meta names the launching Agent/Task tool_use: the parent edge is exact
  hasMeta: boolean;
  transcriptAgentId: string | null;    // the <id> of agent-<id>.jsonl; null for the main agent
  agentType: string | null; description: string }
export function resolveClaudeAgent(filePath: string, projectsDir: string): ClaudeAgentRef | null   // works from the path and meta; the .jsonl need not exist
export function sessionGroupFiles(mainFile: string): string[]   // the main transcript if it exists, then every agent-*.jsonl under its <sessionId>/ folder, sorted
```

- [ ] **Step 1: Write the failing test** — build this tree in a temp projects dir (`P = <root>/-Users-me-myproj`; every `.jsonl` an empty file, created by this test itself): `main = P/<SID>.jsonl`; `a1 = P/<SID>/subagents/agent-a1.jsonl` + `agent-a1.meta.json` `{"agentType":"Explore","toolUseId":"toolu_A","description":"d","spawnDepth":1}`; `b2 = …/agent-b2.jsonl` + meta `{"agentType":"general-purpose","toolUseId":"toolu_B","parentAgentId":"a1","spawnDepth":2}`; `w3 = …/subagents/workflows/wf_1/agent-w3.jsonl` + meta `{"agentType":"workflow-subagent","spawnDepth":1}`; `n4 = …/subagents/agent-n4.jsonl` with no meta; `P/<SID>/notes.jsonl`.

```ts
it("gives a subagent without toolUseId a file-based id and no launch claim", () => {
  expect(resolveClaudeAgent(main, root)).toEqual({ sessionId: SID, agentId: SID, sidechain: false, mainFile: main, parentAgentId: null, parentFile: null,
    linked: false, hasMeta: false, transcriptAgentId: null, agentType: null, description: "" });
  expect(resolveClaudeAgent(a1, root)).toEqual({ sessionId: SID, agentId: `${SID}:sub:toolu_A`, sidechain: true, mainFile: main, parentAgentId: SID, parentFile: null,
    linked: true, hasMeta: true, transcriptAgentId: "a1", agentType: "Explore", description: "d" });
  expect(resolveClaudeAgent(b2, root)).toMatchObject({ agentId: `${SID}:sub:toolu_B`, parentAgentId: `${SID}:sub:toolu_A`, parentFile: a1, linked: true });
  expect(resolveClaudeAgent(w3, root)).toMatchObject({ agentId: `${SID}:sub:agent-w3`, parentAgentId: SID, linked: false, hasMeta: true, agentType: "workflow-subagent" });
  expect(resolveClaudeAgent(n4, root)).toMatchObject({ agentId: `${SID}:sub:agent-n4`, parentAgentId: SID, linked: false, hasMeta: false, agentType: null });
  expect(resolveClaudeAgent(join(P, SID, "notes.jsonl"), root)).toBeNull();
  expect(resolveClaudeAgent(join(P, "random.jsonl"), root)).toBeNull();
  expect(sessionGroupFiles(main)).toEqual([main, a1, b2, n4, w3]);
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts -t "gives a subagent without toolUseId"`. Expected: cannot resolve `@/lib/telemetry/claude-ingest`.
- [ ] **Step 3: Implement `resolveClaudeAgent` and `sessionGroupFiles` in `src/lib/telemetry/claude-ingest.ts`** — classify by path relative to `projectsDir`: `<slug>/<uuid>.jsonl` is the main agent; `<slug>/<uuid>/**/agent-<id>.jsonl` is a subagent whose meta is the sibling `agent-<id>.meta.json` (missing or unparsable = `{}`, `hasMeta: false`); anything else is `null`. `sessionId` is the lower-cased `<uuid>`. A depth-2 parent resolves through the sibling `agent-<parentAgentId>` meta, at most 4 levels deep, falling back to the session id. `description` = `maskSecrets(meta.description ?? "").slice(0, 200)`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts` → 1 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-ingest.ts src/lib/telemetry/__tests__/claude-ingest.test.ts` and `git commit -m "feat(claude): resolve subagent ids from transcript meta files"`.

### Task 5: Read one transcript from its `file_ingest` cursor

**Files:** Modify `src/lib/telemetry/claude-ingest.ts`. Test `src/lib/telemetry/__tests__/claude-ingest.test.ts`. Pattern: `readAppended` at `src/lib/providers/codex-ingest.ts:41-62`; read-failure mocking at `src/lib/providers/__tests__/antigravity-stale-dentry.test.ts:7-10` (import from `"node:fs"` in `claude-ingest.ts` so that mock applies).

**Interfaces:** Consumes `parseClaudeLines`, `applyStepResult`, `resolveClaudeAgent`; from `@/lib/telemetry/store`: `upsertModelCall`, `upsertToolStep`, `upsertTurn` (plan 1 Task 4), `getFileIngest`, `upsertFileIngest` (plan 1 Task 5). Tests also use `clearExpiredPreviews` (plan 1 Task 9), `readOutboxPage` (plan 1 Task 11) and `validateSyncRow` (plan 1 Task 10). Produces:

```ts
export const MAX_LINE_BYTES = 8 * 1024 * 1024;      // longest line parsed; a longer one is skipped and counted
export const LIVE_WINDOW_MS = 5 * 60_000;
export const PREVIEW_WINDOW_MS = 30 * 86_400_000;
export const META_GRACE_MS = 10_000;                // a new subagent file waits this long for its meta file
export interface IngestOptions { projectsDir: string; cutoverAt: number; now?: number;
  maxBytes?: number;                // scheduling slice for the sequential read; default MAX_LINE_BYTES; 0 = no sequential read. A line that starts inside the slice is always finished.
  tailBytes?: number;               // default 0. > 0: when unread bytes remain after the sequential read, also read up to this many of the newest bytes provisionally
  retentionFloor?: number | null;   // Task 9
  maxLineBytes?: number }           // tests only
export interface IngestResult { status: "ok" | "unchanged" | "waiting" | "missing" | "error";
  bytesRead: number;                // every transcript byte read in this call, sequential and provisional
  remaining: number;                // bytes after the sequential cursor when the read stopped at its slice; 0 once it reached the end (a half-written line is not counted)
  progressed: boolean;              // a cursor offset moved or a stored row changed
  calls: number; steps: number; turns: number;   // rows handed to the store
  sessionId: string | null }
export function ingestClaudeFile(filePath: string, opts: IngestOptions): IngestResult
```

- [ ] **Step 1: Write the failing tests** — helpers in the test file: `write(path, ...rows)` creates parent directories, writes `rows.join("\n") + "\n"` and calls `touch(path, T0)`; `touch(path, ms)` is `utimesSync(path, ms / 1000, ms / 1000)`; `ingest(path, over?)` calls `ingestClaudeFile(path, { projectsDir: root, cutoverAt: 0, now: T0 + 60_000, ...over })`; `state(path)` parses `getFileIngest("anthropic", path)!.state`; `callIds(sid = SID)` maps `listSessionCalls(sid)` to `call_id` (plan 1 lists calls by `ended_at`, then `call_id`). `actualOpenSync` is `(await vi.importActual<typeof import("node:fs")>("node:fs")).openSync`. In this and the two later DB test files, `beforeEach` builds the Task 4 tree without its `.jsonl` files (folders and meta files only) in a new projects dir and deletes all rows from `model_calls`, `tool_steps`, `turns`, `file_ingest`, `token_usage`, `daily_usage`, `sync_deletions`, `agent_events`, `agents`, `sessions` and `app_settings`.

```ts
it("merges a call and its tool result across two tails", () => {
  write(main, apiRequest("req-1", T0), asst({ mid: "m1", at: T0 + 1000, ref: "req-1", block: text("hello-fixture"), u: usage(4, 120, 63502, 5036) }));
  expect(ingest(main)).toMatchObject({ status: "ok", calls: 1, remaining: 0, sessionId: SID, progressed: true });
  expect(store.getFileIngest("anthropic", main)!.state).not.toContain("hello-fixture");            // the cursor never holds reply text
  const u = usage(4, 1031, 63502, 5036), half = result({ id: "toolu_1", at: T0 + 1672 });
  appendFileSync(main, [asst({ mid: "m1", at: T0 + 1400, ref: "req-1", block: text("again"), u }),
    asst({ mid: "m1", at: T0 + 1500, ref: "req-1", block: toolUse("toolu_1", "Bash", { command: "x" }), u })].join("\n") + "\n" + half.slice(0, 40));
  ingest(main);
  const held = store.getFileIngest("anthropic", main)!;
  expect(held).toMatchObject({ byte_offset: statSync(main).size - 40, file_size: statSync(main).size, status: "active" });
  expect(store.listSessionSteps(SID)[0]).toMatchObject({ step_id: "toolu_1", outcome: "running" });
  expect(ingest(main)).toMatchObject({ status: "unchanged", bytesRead: 0, progressed: false });    // the half line is not read again until the file changes
  expect(store.getFileIngest("anthropic", main)).toEqual(held);
  appendFileSync(main, half.slice(40) + "\n");
  ingest(main);
  expect(store.listSessionCalls(SID)).toEqual([expect.objectContaining({ call_id: "m1", output_tokens: 1031, ended_at: T0 + 1500, latency_ms: 1500,
    preview: "hello-fixture\nagain" })]);
  expect(store.listSessionSteps(SID)[0]).toMatchObject({ outcome: "ok", duration_ms: 172, duration_source: "timestamps" });
});

it("replays after truncation, a rewrite behind the cursor, or a replaced file", () => {
  write(main, asst({ mid: "m1", at: T0 }), asst({ mid: "m2", at: T0 + 1 }));
  ingest(main);
  write(main, asst({ mid: "m9", at: T0 + 2 }));                                     // shorter: truncated
  ingest(main);
  expect(state(main).line).toBe(1);
  const k1 = asst({ mid: "k1", at: T0 + 3, u: usage(100, 10) }), k2x = asst({ mid: "k2x", at: T0 + 4, block: text("longer") }), k3 = asst({ mid: "k3", at: T0 + 5 });
  write(main, k1, asst({ mid: "k2", at: T0 + 4 }));
  ingest(main);
  writeFileSync(main, [k1, k2x, k3].join("\n") + "\n");                             // same inode, same opening bytes, larger; the bytes before the cursor changed
  ingest(main);
  expect(callIds()).toEqual(["m1", "m2", "m9", "k1", "k2", "k2x", "k3"]);          // read again from 0; calls already stored stay (they were billed)
  writeFileSync(main + ".new", [k1.replace('"input_tokens":100', '"input_tokens":900'), k2x, k3, asst({ mid: "k4", at: T0 + 6 })].join("\n") + "\n");
  renameSync(main + ".new", main);                                                  // new inode; a same-length change mid-file leaves both fingerprints intact
  ingest(main);
  expect(store.listSessionCalls(SID).find((c) => c.call_id === "k1")!.input_tokens).toBe(900);
  expect(callIds()).toContain("k4");
});

it("finishes a line that outruns its slice and skips only a line over the limit", () => {
  const big = JSON.stringify({ type: "attachment", pad: "x".repeat(4000) });
  write(main, asst({ mid: "m1", at: T0 }), big, asst({ mid: "m2", at: T0 + 1 }));
  let r = ingest(main, { maxBytes: 64 });                                           // a slice far smaller than any line
  expect(r.bytesRead).toBeGreaterThan(64);
  expect(callIds()).toEqual(["m1"]);                                                // one whole line, never a discarded one
  while (r.remaining > 0) r = ingest(main, { maxBytes: 64 });
  expect(callIds()).toEqual(["m1", "m2"]);
  expect(state(main).skipped.oversize_line).toBeUndefined();
  const other = join(P, `${SID2}.jsonl`);
  write(other, asst({ mid: "o1", at: T0, sid: SID2 }), big, asst({ mid: "o2", at: T0 + 1, sid: SID2 }));
  do { r = ingest(other, { maxBytes: 64, maxLineBytes: 1024 }); } while (r.remaining > 0);
  expect(callIds(SID2)).toEqual(["o1", "o2"]);
  expect(state(other).skipped.oversize_line).toBe(1);
});

it("leaves rows and cursor untouched when the read fails, marks a vanished file missing, and steps over bad records", () => {
  write(main, asst({ mid: "bad", at: T0, model: null }), "null", asst({ mid: "m1", at: T0 + 1 }));
  expect(ingest(main)).toMatchObject({ status: "ok", remaining: 0, calls: 1 });
  expect(store.getFileIngest("anthropic", main)!.byte_offset).toBe(statSync(main).size);          // two malformed records did not hold the cursor back
  expect(state(main).skipped.malformed).toBe(2);
  const before = store.getFileIngest("anthropic", main);
  appendFileSync(main, asst({ mid: "m2", at: T0 + 2 }) + "\n");
  vi.mocked(openSync).mockImplementationOnce(() => { throw Object.assign(new Error("io"), { code: "EIO" }); });
  expect(ingest(main)).toMatchObject({ status: "error", bytesRead: 0 });
  expect(store.getFileIngest("anthropic", main)).toEqual(before);
  rmSync(main);
  expect(ingest(main)).toMatchObject({ status: "missing" });
  expect(store.getFileIngest("anthropic", main)!.status).toBe("missing");
  expect(callIds()).toEqual(["m1"]);
  expect(ingest(join(P, "random.jsonl"))).toMatchObject({ status: "missing", sessionId: null });
});

it("keeps an expired preview out of the call and out of the cursor", () => {
  write(main, asst({ mid: "m1", at: T0, block: text("secret-fixture"), stop: null }));            // the call stays open in the cursor
  ingest(main);
  expect(clearExpiredPreviews(T0 + 31 * 86_400_000)).toMatchObject({ calls: 1 });
  appendFileSync(main, asst({ mid: "m1", at: T0 + 5, block: text("late"), stop: "end_turn" }) + "\n");
  ingest(main, { now: T0 + 31 * 86_400_000 });
  expect(store.listSessionCalls(SID)[0].preview).toBeNull();
  expect(store.getFileIngest("anthropic", main)!.state).not.toContain("secret-fixture");
});

it("shows the newest call of a long unread file before its history", () => {
  const hist = Array.from({ length: 12 }, (_, i) => asst({ mid: `h${i}`, at: T0 + i }));
  write(main, prompt({ at: T0 - 1, uuid: "u-1" }), ...hist, asst({ mid: "new", at: T0 + 100, block: toolUse("toolu_n", "Bash") }));
  const r = ingest(main, { maxBytes: 0, tailBytes: 600 });
  expect(r).toMatchObject({ status: "ok", progressed: true });
  expect([r.remaining > 0, r.bytesRead < 1300]).toEqual([true, true]);
  expect(store.listSessionCalls(SID).map((c) => [c.call_id, c.turn_id])).toEqual([["new", null]]);   // visible now; its turn comes with the history
  appendFileSync(main, result({ id: "toolu_n", at: T0 + 150 }) + "\n");
  ingest(main, { maxBytes: 0, tailBytes: 600 });                                    // the tail keeps its own parser state: the result pairs up
  expect(store.listSessionSteps(SID)[0]).toMatchObject({ step_id: "toolu_n", outcome: "ok", duration_ms: 50 });
  let s; do { s = ingest(main, { maxBytes: 1500 }); } while (s.remaining > 0);       // history catches up on its own budget
  expect(callIds()).toHaveLength(13);
  expect(store.listSessionCalls(SID).every((c) => c.turn_id === `${SID}:turn:u-1`)).toBe(true);
  expect(state(main).tail).toBeNull();
});

it("waits for a new subagent's meta file instead of guessing its id", () => {
  const fresh = join(P, SID, "subagents", "agent-z9.jsonl");
  write(fresh, asst({ mid: "z1", at: T0, sub: "z9" })); touch(fresh, T0 + 59_000);   // one second old
  expect(ingest(fresh)).toMatchObject({ status: "waiting", bytesRead: 0 });
  expect(store.getFileIngest("anthropic", fresh)).toBeNull();
  writeFileSync(fresh.replace(".jsonl", ".meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "toolu_Z" }));
  ingest(fresh);
  expect(store.listSessionCalls(SID)[0].agent_id).toBe(`${SID}:sub:toolu_Z`);
});

it("sends the optional Claude fields through the outbox as reported or NULL", () => {
  write(main, asst({ mid: "full", at: T0, skill: "superpowers:brainstorming", u: usage(4, 1031, 63502, 5036, NEWER) }), asst({ mid: "bare", at: T0 + 1 }));
  ingest(main);
  const sent = readOutboxPage(10, ["model_calls"]).batch.model_calls!;
  expect(sent).toEqual([
    expect.objectContaining({ call_id: "full", request_count: null, model_usage: null, output_tokens: 1031, reasoning_tokens: 385,
      cache_write_1h_tokens: 5000, attribution_plugin: "superpowers", service_tier: "standard", speed: "fast" }),
    expect.objectContaining({ call_id: "bare", request_count: null, model_usage: null, cache_write_1h_tokens: null, attribution_plugin: null, service_tier: null, speed: null })]);
  for (const row of sent) expect(validateSyncRow("model_calls", row)).toBeNull();
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts -t "merges a call and its tool result"`. Expected: `ingestClaudeFile` is not exported.
- [ ] **Step 3: Implement `ingestClaudeFile(filePath, opts)` in `src/lib/telemetry/claude-ingest.ts`** — the algorithm:

  1. `ref = resolveClaudeAgent(...)`; `null` → `missing` with `sessionId: null`, nothing written.
  2. `openSync` + `fstatSync`; the snapshot is `size`, `mtime = Math.floor(mtimeMs)` and `ino = String(st.ino)`. `ENOENT` → rewrite an existing cursor with `status: "missing"`, return `missing`. Any other throw anywhere in the call → `error`, nothing written.
  3. **Waiting.** No cursor, a subagent file, `!ref.hasMeta`, and `0 <= now - mtime < META_GRACE_MS` → `waiting`. The agent id is decided at the first read and never changes afterwards.
  4. **Unchanged.** A cursor whose `file_size` and `mtime_ms` equal the snapshot and whose `state.eof` is true needs no read. Rewrite it only when `status` has to change; return `unchanged`. The inode is not part of this test, so a mount that renumbers inodes on restart does not replay every file.
  5. **Replay or append**, for a snapshot that changed. Start again at byte 0 with `newClaudeState()` when there is no cursor; `size < byte_offset`; `state.ino` differs; the file's first `n` bytes no longer hash to `state.head` (`"<n>:<sha1>"`, `n = min(size, 256)` when stored); or the `len` bytes ending at `byte_offset` no longer hash to `state.mark` (`"<len>:<sha1>"`, `len = min(byte_offset, 256)`). Otherwise continue at `byte_offset`. A replay is safe: every write is an upsert by id, an identical row writes nothing, and stored calls are never deleted. The one change these checks cannot see keeps the inode and the length and ends more than 256 bytes before the cursor; it is read as an append (Claude Code only appends).
  6. **Sequential read** (skipped when `maxBytes` is 0). Read `min(size - byte_offset, maxBytes)` bytes at `byte_offset`. While `state.skipLine`, drop bytes through the next newline. If the buffer holds no newline and unread bytes follow, double the read until one appears or the line passes `maxLineBytes ?? MAX_LINE_BYTES`; past that, advance over what was read, set `skipLine`, count `oversize_line`. Consume through the last newline; a half-written tail stays unread at its offset. `remaining` = `size - byte_offset` when the read stopped at its slice, else 0; `state.eof = remaining === 0`. Refresh `head`, `mark` and `ino`.
  7. Parse the consumed lines with their absolute offsets: `parseClaudeLines(lines, state, { ...ref, relPath, cutoverAt, previewSince: now - PREVIEW_WINDOW_MS, now })`.
  8. **Provisional tail** (`tailBytes > 0` and `remaining > 0`). It makes the newest rows of a long unread file visible; the sequential read later rewrites them with full context. First time: take the last `tailBytes` bytes, widening backwards (doubling, up to `MAX_LINE_BYTES`, never before `byte_offset`) until the window holds one complete line, and start at the first line start in it. Later: continue at `state.tail.offset`. Parse with `state.tail.state` and `provisional: true`. Drop `state.tail` once `remaining === 0` or `byte_offset >= state.tail.offset`.
  9. **Write**, in one `getDb().transaction`:
     - Calls: for an id in `continued`, set `preview = toPreview([stored preview, row.preview].filter(Boolean).join("\n")).preview`, reading the stored preview with a private prepared `SELECT`; then `upsertModelCall`.
     - Steps: `upsertToolStep`. Late results: load the stored step by `(local, anthropic, step_id)` with a private prepared `SELECT *`; apply `applyStepResult` and upsert when it exists, else count `orphan_result`.
     - Turns: `upsertTurn`.
     - A provisional row is written only when no row with that id is stored or the stored row has `turn_id IS NULL` (the sequential read has not written it yet).
     - `upsertFileIngest({ provider: "anthropic", file_path, byte_offset, file_size: size, mtime_ms: mtime, state: JSON.stringify(state), last_seen_at: now, status })`, `status` = `"active"` when `now - mtime < LIVE_WINDOW_MS` or `remaining > 0`, else `"done"`. Skip the write when nothing but `last_seen_at` would change.

  `ctx.owns`, session and agent rows, totals and `retentionFloor` arrive in Tasks 6–9.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts` → 9 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-ingest.ts src/lib/telemetry/__tests__/claude-ingest.test.ts` and `git commit -m "feat(claude): read transcripts incrementally from a byte cursor"`.

### Task 6: Sessions, agents and links

**Files:** Modify `src/lib/telemetry/claude-ingest.ts`. Test `src/lib/telemetry/__tests__/claude-ingest.test.ts`. Session backfill being ported: `src/lib/providers/claude-watcher.ts:160-182`; description rule: `src/lib/db.ts:561-563`; `createAgent` is `INSERT OR IGNORE` (`src/lib/db.ts:427-442`).

**Interfaces:** Consumes `createSession`, `getSession`, `createAgent`, `getAgent` (`@/lib/db`), `setAgentLink`, `setAgentFields` (plan 1 Task 5). Produces, for every file with a row to write: a `sessions` row, an `agents` row for the main agent, the file's agent and its ancestors, `agents.transcript_agent_id` (the bare `<id>`), `agents.model` (the agent's latest call model), and, only for a subagent whose meta names its launching tool use, `launch_method: "agent_tool"` / `link_quality: "exact"` with both parent columns agreeing.

- [ ] **Step 1: Write the failing tests** — `sub` is `a1` from Task 4. `agentRow(id)` selects `parent_agent_id, type, subagent_type, status, description, launch_method, link_quality, link_parent_session_id, link_parent_agent_id, transcript_agent_id, model, started_at, ended_at`. `hookRows(...toolUseIds)` creates what hooks create: `db.createSession({ id: SID, status: "active", project: "hook-proj", cwd: "/hook", entrypoint: "cli", started_at: T0, ended_at: null, metadata: null }, "anthropic")`, a `working` main agent `SID` with description `"hook main"`, and for each id a `working` subagent `${SID}:sub:<id>` with `parent_agent_id: SID`, description `"hook sub"`, `started_at: T0`, plus `setAgentLink(…, { launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: SID, link_parent_agent_id: null })`.

```ts
it("creates the session and agents for a transcript-only subagent, then widens their dates as earlier and later rows arrive", () => {
  write(sub, prompt({ at: T0 + 400, sub: "a1" }), asst({ mid: "s1", at: T0 + 500, sub: "a1", model: "claude-sonnet-5", u: usage(200, 20) }));
  ingest(sub);                                                                     // child first: the parent file is not read yet
  expect(db.getSession(SID, "local")).toMatchObject({ provider: "anthropic", status: "completed", project: "myproj", cwd: "/Users/me/myproj",
    started_at: T0 + 400, ended_at: T0 + 500 });
  expect(agentRow(SID)).toMatchObject({ parent_agent_id: null, type: "main", status: "completed", launch_method: null });
  expect(agentRow(`${SID}:sub:toolu_A`)).toEqual({ parent_agent_id: SID, type: "subagent", subagent_type: "Explore", status: "completed", description: "d",
    launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: SID, link_parent_agent_id: SID, transcript_agent_id: "a1",
    model: "claude-sonnet-5", started_at: T0 + 400, ended_at: T0 + 500 });
  expect(store.listSessionCalls(SID)[0].agent_id).toBe(`${SID}:sub:toolu_A`);
  write(main, prompt({ at: T0, uuid: "u-1" }));                                    // the parent's first tail holds only the prompt
  ingest(main);
  appendFileSync(main, asst({ mid: "p1", at: T0 + 100 }) + "\n"); ingest(main);
  expect(db.getSession(SID, "local")).toMatchObject({ started_at: T0, ended_at: T0 + 500 });
  expect(agentRow(SID)).toMatchObject({ started_at: T0 });
  appendFileSync(main, asst({ mid: "p2", at: T0 + 9000 }) + "\n"); ingest(main);
  expect(db.getSession(SID, "local")!.ended_at).toBe(T0 + 9000);
});

it("fills link columns on hook-created rows without touching their lifecycle", () => {
  hookRows("toolu_A");
  write(sub, asst({ mid: "s1", at: T0 - 500, sub: "a1" }));
  ingest(sub);
  expect(db.getSession(SID, "local")).toMatchObject({ status: "active", project: "hook-proj", started_at: T0, ended_at: null });
  expect(agentRow(`${SID}:sub:toolu_A`)).toMatchObject({ status: "working", description: "hook sub", started_at: T0, ended_at: null,
    link_quality: "exact", link_parent_agent_id: SID, transcript_agent_id: "a1" });
});

it("moves a nested subagent under its real parent from either piece of evidence", () => {
  hookRows("toolu_A", "toolu_B");                                                  // the hook could not tell who launched toolu_B
  write(sub, asst({ mid: "s1", at: T0, sub: "a1", block: toolUse("toolu_B", "Agent", { description: "d", subagent_type: "general-purpose", prompt: "p" }) }));
  ingest(sub);                                                                     // evidence 1: the parent's own Agent step
  const nested = { parent_agent_id: `${SID}:sub:toolu_A`, link_parent_agent_id: `${SID}:sub:toolu_A`, link_quality: "exact", status: "working" };
  expect(agentRow(`${SID}:sub:toolu_B`)).toMatchObject(nested);
  write(b2, asst({ mid: "b1", at: T0 + 10, sub: "b2" })); ingest(b2);              // evidence 2: the child's meta parentAgentId
  expect(agentRow(`${SID}:sub:toolu_B`)).toMatchObject({ ...nested, transcript_agent_id: "b2" });
  db.getDb().exec("DELETE FROM model_calls; DELETE FROM tool_steps; DELETE FROM turns; DELETE FROM file_ingest; DELETE FROM agents; DELETE FROM sessions");
  ingest(b2);                                                                      // transcript first, no hook rows at all
  expect(agentRow(`${SID}:sub:toolu_B`)).toMatchObject({ parent_agent_id: `${SID}:sub:toolu_A`, link_parent_agent_id: `${SID}:sub:toolu_A`, status: "completed" });
  expect(agentRow(`${SID}:sub:toolu_A`)).toMatchObject({ parent_agent_id: SID, transcript_agent_id: "a1", launch_method: "agent_tool" });
});

it("claims no Agent launch for a subagent that has no launching tool_use id", () => {
  write(w3, asst({ mid: "w1", at: T0, sub: "w3" })); write(n4, asst({ mid: "n1", at: T0 + 1, sub: "n4" }));
  ingest(w3); ingest(n4);
  expect(agentRow(`${SID}:sub:agent-w3`)).toMatchObject({ parent_agent_id: SID, subagent_type: "workflow-subagent", launch_method: null, link_quality: null,
    link_parent_agent_id: null, transcript_agent_id: "w3" });
  expect(agentRow(`${SID}:sub:agent-n4`)).toMatchObject({ parent_agent_id: SID, launch_method: null, transcript_agent_id: "n4" });
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts -t "creates the session and agents"`. Expected: `db.getSession(SID, "local")` is `null`.
- [ ] **Step 3: Extend the transaction in `ingestClaudeFile`** — before the row writes, whenever the call has a row to write. Existence is checked every time, never remembered in the cursor.
  - **Session.** When `getSession(sessionId, LOCAL_MACHINE_ID)` is null, `createSession` as the old watcher did: status `completed`, `project: basename(cwd)`, `started_at: state.firstTs`, `ended_at: state.lastTs`, metadata `{"transcript_backfill":true}`.
  - **Agents.** `createAgent` (status `completed`, `started_at: state.firstTs`, `ended_at: state.lastTs`, metadata `{"transcript_backfill":true}`) for the main agent (description by the `ensureAgent` rule), then each ancestor outermost first (follow `ref.parentFile` through `resolveClaudeAgent`), then this file's agent (`type: "subagent"`, `subagent_type: ref.agentType`, `description: ref.description`). Rows that already exist keep every lifecycle field.
  - **Identity and link**, for this file's agent and each ancestor: `setAgentFields(id, { transcript_agent_id })`; and when `linked`: `setAgentLink(id, { launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: sessionId, link_parent_agent_id: parentAgentId })` plus a private prepared `UPDATE agents SET parent_agent_id = ? WHERE machine_id = 'local' AND id = ? AND parent_agent_id IS NOT ?`. A subagent that is not `linked` gets no link.
  - **Parent's step as evidence.** For each written step with a `child_agent_id` whose agent row exists: the same `setAgentLink` and `parent_agent_id` update with the step's `agent_id` as the parent.
  - **Dates.** Rows this reader created are the ones whose `metadata` holds `"transcript_backfill":true`. Widen only those: session and this file's agent to `MIN(started_at, state.firstTs)` and `MAX(ended_at, state.lastTs)`, with private prepared `UPDATE`s that change nothing when the bounds already hold.
  - **Model.** When the last call's model differs from `state.model`: `setAgentFields(agentId, { model })`, update `state.model`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts` → 13 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-ingest.ts src/lib/telemetry/__tests__/claude-ingest.test.ts` and `git commit -m "feat(claude): create sessions and agents from transcripts and reconcile subagent parents"`.

### Task 7: Totals after the whole session is read

**Files:** Modify `src/lib/telemetry/claude-ingest.ts`. Test `src/lib/telemetry/__tests__/claude-ingest.test.ts`. The two faults being fixed: `src/lib/providers/claude-watcher.ts:150-155` (a read error still upserts partial totals) and `185-198` (stale model rows survive).

**Interfaces:** Consumes `deriveTokenUsage(sessionId, provider, machineId?)` (plan 1 Task 7: replaces the session's per-model rows with sums over its calls, deletes model rows with no calls through plan 1 Task 6's tombstones, does nothing for a session with no calls) and `sessionGroupFiles`. Produces `token_usage` equal to the sum of the session's calls, replaced only once every transcript of the session on disk has been read to its end.

- [ ] **Step 1: Write the failing tests** — `usageRows(sid)` runs `SELECT model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost FROM token_usage WHERE session_id = ? ORDER BY model`.

```ts
it("derives token_usage from calls across main and subagent files, never from an Agent result", () => {
  const p1 = { mid: "p1", at: T0, u: usage(1000, 1031, 50, 60, NEWER) };
  write(main, asst({ ...p1, block: text("a") }),
    asst({ ...p1, block: toolUse("toolu_A", "Agent", { description: "d", subagent_type: "Explore", prompt: "p" }) }),
    result({ id: "toolu_A", at: T0 + 9000, tur: { status: "completed", totalDurationMs: 8000, totalTokens: 113787,
      usage: { input_tokens: 2, output_tokens: 7504, cache_read_input_tokens: 74366, cache_creation_input_tokens: 31915 } } }));
  write(sub, asst({ mid: "s1", at: T0 + 500, sub: "a1", model: "claude-sonnet-5", u: usage(200, 20) }));
  ingest(main);
  expect(usageRows(SID)).toEqual([]);                                              // the subagent file is on disk and unread
  ingest(sub);
  expect(usageRows(SID)).toEqual([                                                 // one charge for a two-row call; 385 thinking tokens stay inside 1,031
    { model: "claude-fable-5", provider: "anthropic", input_tokens: 1000, output_tokens: 1031, cache_read_tokens: 50, cache_write_tokens: 60, cost: 0 },
    { model: "claude-sonnet-5", provider: "anthropic", input_tokens: 200, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0 }]);
  expect(store.listSessionSteps(SID)[0]).toMatchObject({ step_id: "toolu_A", child_agent_id: `${SID}:sub:toolu_A` });
  appendFileSync(main, asst({ mid: "p2", at: T0 + 10_000, u: usage(500, 50) }) + "\n"); ingest(main);
  expect(usageRows(SID)[0]).toMatchObject({ input_tokens: 1500, output_tokens: 1081 });
});

it("keeps legacy totals until the whole session is read, then replaces them and tombstones the stale model", () => {
  const legacy = (sid: string, model: string, input: number) => {                  // what the old watcher left behind
    if (!db.getSession(sid, "local")) db.createSession({ id: sid, status: "completed", project: "myproj", cwd: "/Users/me/myproj", entrypoint: "cli",
      started_at: T0, ended_at: T0, metadata: '{"transcript_backfill":true}' }, "anthropic");
    db.upsertTokenUsage({ session_id: sid, model, input_tokens: input, output_tokens: 9, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0, updated_at: 1 }, "anthropic");
  };
  legacy(SID, "claude-fable-5", 5000); legacy(SID, "claude-sonnet-5", 300); legacy(SID, "claude-old", 999); legacy(SID2, "claude-x", 7);
  write(main, asst({ mid: "p1", at: T0, u: usage(1000, 100) }), asst({ mid: "p2", at: T0 + 1, u: usage(500, 50) }));
  write(sub, asst({ mid: "s1", at: T0 + 500, sub: "a1", model: "claude-sonnet-5", u: usage(200, 20) }));
  const tombstones = () => db.getDb().prepare("SELECT table_name, row_key FROM sync_deletions").all();
  const totals = () => usageRows(SID).map((r) => [r.model, r.input_tokens]);
  vi.mocked(openSync).mockImplementation((p, ...rest) => { if (p === sub) throw Object.assign(new Error("io"), { code: "EIO" }); return actualOpenSync(p, ...rest); });
  expect(ingest(main, { maxBytes: 64 }).remaining).toBeGreaterThan(0);              // the main file spans two reads
  expect(ingest(sub).status).toBe("error");                                         // the first read of the child fails
  ingest(main);                                                                     // main is complete; the session is not
  expect(totals()).toEqual([["claude-fable-5", 5000], ["claude-old", 999], ["claude-sonnet-5", 300]]);
  expect(tombstones()).toEqual([]);
  vi.mocked(openSync).mockImplementation(actualOpenSync);
  ingest(sub);                                                                      // recovery completes the session
  expect(totals()).toEqual([["claude-fable-5", 1500], ["claude-sonnet-5", 200]]);
  expect(tombstones()).toEqual([{ table_name: "token_usage", row_key: JSON.stringify([SID, "claude-old"]) }]);
  expect(usageRows(SID2)).toHaveLength(1);                                          // no transcript: frozen
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts -t "derives token_usage from calls"`. Expected: `usageRows(SID)` stays `[]` after both files are read.
- [ ] **Step 3: Add the session checkpoint to `ingestClaudeFile`** — at the end of the transaction, after the cursor is written, when this call's sequential read moved and ended at the end of the file (`state.eof`): list `sessionGroupFiles(ref.mainFile)` and read their cursors with one private prepared query (`SELECT file_path, json_extract(state, '$.eof') AS eof FROM file_ingest WHERE provider = 'anthropic' AND (file_path = ? OR (file_path > ? AND file_path < ?))`, bounds `<session folder>/` and `<session folder>0`). When every listed file has `eof = 1`, call `deriveTokenUsage(sessionId, "anthropic")`. A file with no cursor, a failed read, a waiting meta or an unfinished slice leaves the totals exactly as they were.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts` → 15 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-ingest.ts src/lib/telemetry/__tests__/claude-ingest.test.ts` and `git commit -m "feat(claude): derive token totals once a session is fully read"`.

### Task 8: One owner per call across resumed sessions

**Files:** Modify `src/lib/telemetry/claude-ingest.ts`. Test `src/lib/telemetry/__tests__/claude-ingest.test.ts`.

**Interfaces:** Consumes `ClaudeFileCtx.owns` and the `copied_history` skip (Task 1), `ParseOutput.late` (Task 2). Produces: a call, its steps and its turn stay with the session that made the request, in either read order; a result copied into another session never touches the original's step.

- [ ] **Step 1: Write the failing tests** — `turnIds(sid)` runs `SELECT turn_id FROM turns WHERE session_id = ? ORDER BY started_at` and returns the ids; `resumed` is `join(P, \`${SID2}.jsonl\`)`.

```ts
describe.each([["original first", false], ["resumed session first", true]])("copied history, %s", (_name, resumedFirst) => {
  it("keeps each call with the session that made it", () => {
    write(main, prompt({ at: T0, uuid: "u-1" }), asst({ mid: "m1", at: T0 + 10, u: usage(100, 10), block: toolUse("toolu_1", "Bash") }));
    write(resumed, asst({ mid: "m1", at: T0 + 10, u: usage(100, 10) }),                                // copy that kept the original sessionId
      asst({ mid: "m1", at: T0 + 10, sid: SID2, u: usage(100, 10), block: toolUse("toolu_1", "Bash"), extra: { requestSessionId: SID } }));   // copy rewritten with the new id
    const order = resumedFirst ? [resumed, main] : [main, resumed];
    order.forEach((f) => ingest(f));
    appendFileSync(resumed, [result({ id: "toolu_1", at: T0 + 200, sid: SID2 }),                       // a copied result, on a later tail
      prompt({ at: T0 + 5000, uuid: "u-2", sid: SID2 }), asst({ mid: "m2", at: T0 + 5100, sid: SID2, u: usage(30, 3) })].join("\n") + "\n");   // genuinely new work
    order.forEach((f) => ingest(f));
    expect([callIds(SID), callIds(SID2)]).toEqual([["m1"], ["m2"]]);
    expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining({ step_id: "toolu_1", outcome: "running" })]);   // the copy's result did not close it
    expect(store.listSessionSteps(SID2)).toEqual([]);
    expect([turnIds(SID), turnIds(SID2)]).toEqual([[`${SID}:turn:u-1`], [`${SID2}:turn:u-2`]]);
    expect([usageRows(SID)[0].input_tokens, usageRows(SID2)[0].input_tokens]).toEqual([100, 30]);
    expect(state(resumed).skipped).toMatchObject({ foreign_session: 1, copied_history: 1, orphan_result: 1 });
  });
});

it("leaves a copy that carries no provenance with the session that stored it first", () => {
  write(main, asst({ mid: "m1", at: T0, block: toolUse("toolu_1", "Bash") })); ingest(main);
  write(resumed, asst({ mid: "m1", at: T0, sid: SID2, block: toolUse("toolu_1", "Bash") }), asst({ mid: "m2", at: T0 + 9, sid: SID2 })); ingest(resumed);
  expect([callIds(SID), callIds(SID2)]).toEqual([["m1"], ["m2"]]);
  expect(store.listSessionSteps(SID).map((s) => [s.step_id, s.session_id])).toEqual([["toolu_1", SID]]);
  expect(state(resumed).skipped.duplicate_other_session).toBe(1);
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts -t "keeps each call with the session that made it"`. Expected: the original's step is `ok` (closed by the copied result) and `orphan_result` is undefined.
- [ ] **Step 3: Wire ownership into `ingestClaudeFile`** — two checks, both before anything is written:
  - Pass `owns: (id) => …` to both parses: a private prepared `SELECT session_id FROM model_calls WHERE machine_id = 'local' AND provider = 'anthropic' AND call_id = ?`; owned when there is no row or the row's session is this file's. The parser consults it once per message id, before the call can open a step or a turn.
  - A late result is applied only when the stored step's `session_id` and `agent_id` are this file's; otherwise count `orphan_result`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts` → 18 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-ingest.ts src/lib/telemetry/__tests__/claude-ingest.test.ts` and `git commit -m "fix(claude): keep copied history with the session that made the calls"`.

### Task 9: Purged sessions stay purged

The purge deletes a session by its `started_at` (`src/lib/db.ts:990-993,1033`), after rolling its tokens into `daily_usage` under the day it started (`src/lib/db.ts:1168-1171,1275-1289`). Writing that history again would count it twice or overwrite the kept daily row with a partial one. Plan 1 Task 14 keeps `file_ingest` cursors across a purge for the same reason.

**Files:** Modify `src/lib/telemetry/claude-ingest.ts`. Test `src/lib/telemetry/__tests__/claude-ingest.test.ts`.

**Interfaces:** Consumes `IngestOptions.retentionFloor` (epoch ms of the purge cutoff, or `null` when the purge is off), `purgeOlderThan` (`@/lib/db`, extended by plan 1 Task 14 to delete calls, steps and turns of purged sessions). Produces: no row without a session row; no history of a purged session written again; new work in such a session recorded from where the cursor stood.

- [ ] **Step 1: Write the failing tests** — `DAY = 86_400_000`, `NOW = T0 + 60_000` (the helper's `now`), `FLOOR = NOW - 30 * DAY`. `orphans()` counts rows of `model_calls`, `tool_steps`, `turns` and `agents` whose `(machine_id, session_id)` has no `sessions` row. `replace(path)` copies the file to `path + ".copy"`, renames the copy over it and sets its mtime one second later than before (same bytes, new inode, new mtime).

```ts
it("does not bring back a purged session when its transcript is touched or copied", () => {
  write(main, prompt({ at: NOW - 40 * DAY, uuid: "u-1" }), asst({ mid: "old1", at: NOW - 40 * DAY + 10, u: usage(100, 10) }));
  ingest(main);                                                                    // read while retention was off
  db.purgeOlderThan(FLOOR);                                                        // the real purge
  expect([db.getSession(SID, "local"), callIds()]).toEqual([null, []]);
  replace(main);
  expect(ingest(main, { retentionFloor: FLOOR })).toMatchObject({ status: "ok", calls: 0 });
  expect([db.getSession(SID, "local"), callIds(), usageRows(SID), orphans()]).toEqual([null, [], [], 0]);
  const never = join(P, `${SID2}.jsonl`);                                          // same age, never read: the first start after the upgrade
  write(never, asst({ mid: "n1", at: NOW - 40 * DAY, sid: SID2 }));
  ingest(never, { retentionFloor: FLOOR });
  expect([db.getSession(SID2, "local"), callIds(SID2), store.getFileIngest("anthropic", never)!.byte_offset]).toEqual([null, [], statSync(never).size]);
});

it("reads every member of a session the purge keeps, however old the file", () => {
  write(main, prompt({ at: NOW - 20 * DAY, uuid: "u-1" }), asst({ mid: "p1", at: NOW - 20 * DAY + 10 }));
  write(sub, asst({ mid: "s1", at: NOW - 20 * DAY + 500, sub: "a1" })); touch(sub, NOW - 35 * DAY);   // file older than the window; its session is not
  ingest(sub, { retentionFloor: FLOOR }); ingest(main, { retentionFloor: FLOOR });
  expect(callIds()).toEqual(["p1", "s1"]);
  expect(db.getSession(SID, "local")!.started_at).toBe(NOW - 20 * DAY);
});

it("records only the new work of a purged session that is resumed", () => {
  write(main, prompt({ at: NOW - 40 * DAY, uuid: "u-1" }), asst({ mid: "old1", at: NOW - 40 * DAY + 10, u: usage(100, 10) }));
  ingest(main); db.purgeOlderThan(FLOOR);
  appendFileSync(main, asst({ mid: "new1", at: NOW - 500, u: usage(30, 3) }) + "\n");
  ingest(main, { retentionFloor: FLOOR });
  const after = () => [callIds(), usageRows(SID).map((r) => r.input_tokens), db.getSession(SID, "local")!.started_at, orphans()];
  expect(after()).toEqual([["new1"], [30], NOW - 500, 0]);                         // the purged 100 is not counted a second time
  replace(main);                                                                   // worst case: the whole file is read again from byte 0
  ingest(main, { retentionFloor: FLOOR });
  expect(after()).toEqual([["new1"], [30], NOW - 500, 0]);
  db.getDb().exec("DELETE FROM model_calls; DELETE FROM tool_steps; DELETE FROM turns; DELETE FROM token_usage; DELETE FROM agents; DELETE FROM sessions");
  db.createSession({ id: SID, status: "active", project: "myproj", cwd: "/Users/me/myproj", entrypoint: "cli", started_at: NOW - 1000, ended_at: null, metadata: null }, "anthropic");
  replace(main);                                                                   // the hook re-created the session first: same outcome
  ingest(main, { retentionFloor: FLOOR });
  expect([callIds(), db.getSession(SID, "local")!.started_at, orphans()]).toEqual([["new1"], NOW - 1000, 0]);
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts -t "does not bring back a purged session"`. Expected: `db.getSession(SID, "local")` is a row again after the replaced file is read.
- [ ] **Step 3: Apply the retention rule in `ingestClaudeFile`** — between the parse and the write, only when `opts.retentionFloor` is a number:

  1. `began` = `Date.parse` of the first `"timestamp":"…"` in the first 65,536 bytes of `ref.mainFile`, or of this file when there is no main transcript.
  2. `began >= retentionFloor` (or unknown): the purge keeps this session. Nothing changes.
  3. `began < retentionFloor`: the purge deletes this session, so its history is never written again. Rows count only from `since`:
     - the session row's `started_at`, when a row exists (not purged yet, or re-created by a hook);
     - else one millisecond after `state.seen`, when the file has been read to its end before;
     - else nothing: the file was never read to its end, so all of it is history the purge has removed or will remove.
  4. Drop calls with `ended_at < since` and steps with `(started_at ?? ended_at) < since`; then drop each turn that started before `since` and that no remaining call or step belongs to. Count dropped calls in `retention_skipped`. With nothing left, skip Task 6 entirely: no session, no agents. The cursor still advances.
  5. For a session with a `since`, Task 6 takes its start from the rows that remain, never from `state.firstTs`: a missing session row and missing agent rows are created with `started_at` = the earliest remaining call or step time (`started_at ?? ended_at`), and no start is widened below it. A session started 40 days ago again would be purged again at once.

  `state.seen` is the newest row time the file held when a sequential read last reached its end: after `since` is computed, set it to `state.lastTs` whenever `state.eof` is true. It is the one field a replay keeps, so a file read again from byte 0, in however many slices, still knows what was history.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-ingest.test.ts` → 21 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-ingest.ts src/lib/telemetry/__tests__/claude-ingest.test.ts` and `git commit -m "fix(claude): never write a purged session's history again"`.

### Task 10: Transcript nudge

**Files:** Modify `src/lib/telemetry/claude-calls.ts`. Test `src/lib/telemetry/__tests__/claude-calls.test.ts`. Mount and env: `docker-compose.local-watchers.yml:14-16`, `Dockerfile:27`. Process-wide state pattern: `src/lib/sync/forwarder.ts:39-45`.

**Interfaces:** Produces:

```ts
export function claudeProjectsRoot(): string                                           // process.env.CLAUDE_PROJECTS_DIR || ~/.claude/projects (no existence check)
export function resolveTranscriptPath(hostPath: unknown, projectsDir: string): string | null
export function claudeTranscriptSession(hostPath: unknown): string | null              // lower-cased session id of a path resolveTranscriptPath accepts under claudeProjectsRoot()
export function nudgeClaudeTranscript(path: string): void                              // contract name
export function drainNudgedTranscripts(): string[]                                     // returns and clears the registered paths
```

- [ ] **Step 1: Write the failing tests**

```ts
it("maps a host transcript path into the projects dir and ignores everything else", () => {
  const D = "/claude-projects", F = `-Users-me-myproj/${SID}.jsonl`;
  expect(resolveTranscriptPath(`/Users/me/.claude/projects/${F}`, D)).toBe(`${D}/${F}`);          // Docker: host path → mount
  expect(resolveTranscriptPath(`${D}/${F}`, D)).toBe(`${D}/${F}`);                                // next dev: already inside
  for (const bad of [`/Users/me/.grok/sessions/x/${SID}.jsonl`, `/Users/me/.claude/projects/../../etc/passwd`,
    `/Users/me/.claude/projects/-p/../../x/${SID}.jsonl`, `/Users/me/.claude/projects/-p/${SID}/subagents/agent-a1.jsonl`,
    `/Users/me/.claude/projects/-p/notes.jsonl`, "", "x".repeat(2000), 42, null]) expect(resolveTranscriptPath(bad, D)).toBeNull();
  process.env.CLAUDE_PROJECTS_DIR = D;
  expect(claudeTranscriptSession(`/Users/me/.claude/projects/-Users-me-myproj/${SID.toUpperCase()}.jsonl`)).toBe(SID);
  expect(claudeTranscriptSession(`/Users/me/.grok/sessions/x/${SID}.jsonl`)).toBeNull();
  nudgeClaudeTranscript(`/Users/me/.claude/projects/${F}`); nudgeClaudeTranscript(`/Users/me/.claude/projects/${F}`);
  nudgeClaudeTranscript("/etc/passwd");
  expect(drainNudgedTranscripts()).toEqual([`${D}/${F}`]);
  expect(drainNudgedTranscripts()).toEqual([]);
});

it("shares the nudge registry between separately loaded copies of the module", async () => {
  process.env.CLAUDE_PROJECTS_DIR = "/claude-projects";
  const a = await import("@/lib/telemetry/claude-calls"); vi.resetModules(); const b = await import("@/lib/telemetry/claude-calls");
  expect(a.nudgeClaudeTranscript).not.toBe(b.nudgeClaudeTranscript);                              // two instances, as a route bundle and instrumentation can be
  a.nudgeClaudeTranscript(`/Users/me/.claude/projects/-Users-me-myproj/${SID}.jsonl`);
  expect(b.drainNudgedTranscripts()).toEqual([`/claude-projects/-Users-me-myproj/${SID}.jsonl`]);
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-calls.test.ts -t "maps a host transcript path"`. Expected: `resolveTranscriptPath` is not a function.
- [ ] **Step 3: Implement the five functions in `src/lib/telemetry/claude-calls.ts`** — `resolveTranscriptPath`: reject non-strings, empty, longer than 1,024 characters or containing `\0`; take the part after `projectsDir + "/"` when the path starts with it, else the part after the **last** `"/.claude/projects/"`, else `null`; `path.resolve(projectsDir, rel)` must still start with `projectsDir + "/"` and its relative form must match `^[^/]+/<uuid>\.jsonl$` (a main transcript, two levels deep). The registry is a `Set` capped at 256 entries (oldest dropped), kept on `globalThis` under `Symbol.for("llm-usage-tracker.claude-nudges")` so every bundle in the server process sees the same one. `nudgeClaudeTranscript` resolves against `claudeProjectsRoot()` and never throws.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-calls.test.ts` → 11 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-calls.ts src/lib/telemetry/__tests__/claude-calls.test.ts` and `git commit -m "feat(claude): register hook transcript paths for immediate tailing"`.

### Task 11: Watcher: discovery, live appends first, bounded history

**Files:** Rewrite `src/lib/providers/claude-watcher.ts:1-278`. Delete `src/lib/providers/claude-transcript.ts` and `src/lib/__tests__/claude-transcript.test.ts`. Modify `CLAUDE.md:24`. Test `src/lib/telemetry/__tests__/claude-watcher.test.ts`.

**Interfaces:** Consumes `ingestClaudeFile`, `sessionGroupFiles`, `LIVE_WINDOW_MS`, `drainNudgedTranscripts`, `claudeProjectsRoot`, `getFileIngest`, `getSetting`/`setSetting` (`src/lib/db.ts:929-940`). Produces:

```ts
export const TAIL_INTERVAL_MS = 2_000;
export const DISCOVERY_INTERVAL_MS = 60_000;
export const TICK_BYTE_BUDGET = 16 * 1024 * 1024;       // every read in one tick
export const LIVE_RESERVE_BYTES = 4 * 1024 * 1024;      // the share of a tick history may never use
export const LIVE_SLICE_BYTES = 1024 * 1024;            // a live file further behind than this gets a provisional tail read and its backlog joins the history queue
export function claudeProjectsDir(): string | null                                     // unchanged behaviour: claudeProjectsRoot() if it exists
export interface TranscriptFile { path: string; size: number; mtimeMs: number }         // mtimeMs is a whole number, as stored in file_ingest.mtime_ms
export function discoverTranscriptFiles(projectsDir: string): TranscriptFile[]          // sorted by mtimeMs ascending
export function claudeCutoverAt(now: number): number                                   // app_settings key "claude_calls_cutover_at", set once
export interface ClaudeTailer { discover(now: number): number; tick(now: number): { files: string[]; bytes: number } }
export function createClaudeTailer(projectsDir: string, opts: { cutoverAt: number; budgetBytes?: number; liveReserveBytes?: number; liveSliceBytes?: number }): ClaudeTailer
export function startClaudeUsageWatcher(opts?: { tailMs?: number; discoveryMs?: number }): () => void
```

- [ ] **Step 1: Write the failing tests** — `write`, `touch`, `callIds`, `main`, `sub`, `P` and the meta files as in Tasks 5–6. `NOW = T0 + 86_400_000`; `cursor(p)` = `getFileIngest("anthropic", p)`; `atEnd(p)` = `JSON.parse(cursor(p)!.state!).eof === true`; `sidOf(c)` = `` `${c.repeat(8)}-0000-4000-8000-000000000000` ``; `fileOf(c)` = `join(P, sidOf(c) + ".jsonl")`; `row(c, mid, at)` = `asst({ mid, at, sid: sidOf(c) })`.

```ts
it("discovers main and agent transcripts and nothing else, and does not requeue a finished file over a fraction of a millisecond", () => {
  write(main, asst({ mid: "m1", at: T0 })); write(sub, asst({ mid: "s1", at: T0, sub: "a1" })); write(w3, asst({ mid: "w1", at: T0, sub: "w3" }));
  write(join(P, SID, "notes.jsonl"), "{}"); write(join(P, "random.jsonl"), "{}"); write(join(P, SID, "tool-results", "x.txt"), "x");
  for (const f of [main, sub, w3]) utimesSync(f, (NOW - 3_600_000) / 1000 + 0.0004567, (NOW - 3_600_000) / 1000 + 0.0004567);
  const found = discoverTranscriptFiles(root);
  expect(found.map((f) => f.path).sort()).toEqual([main, sub, w3].sort());
  expect(found.every((f) => Number.isInteger(f.mtimeMs))).toBe(true);
  const tailer = createClaudeTailer(root, { cutoverAt: NOW });
  expect(tailer.discover(NOW)).toBe(3);
  tailer.tick(NOW);
  expect([main, sub, w3].map((f) => cursor(f)!.status)).toEqual(["done", "done", "done"]);
  expect(tailer.discover(NOW + 60_000)).toBe(0);
  expect(store.listSessionCalls(SID).every((c) => c.origin === "backfill")).toBe(true);
});

it("keeps every tick inside its byte budget, serves live appends first and still moves history", () => {
  for (const c of ["a", "b", "c"]) { write(fileOf(c), row(c, `${c}0`, NOW - 9000)); touch(fileOf(c), NOW - 1000); }     // three live sessions
  for (const c of ["e", "f"]) { write(fileOf(c), row(c, `${c}0`, T0)); touch(fileOf(c), NOW - 3 * 3_600_000); }          // two finished ones
  const BUDGET = 4000, LONGEST = 700;                                               // every fixture line is shorter than LONGEST bytes
  const tailer = createClaudeTailer(root, { cutoverAt: NOW - 60_000, budgetBytes: BUDGET, liveReserveBytes: 1000, liveSliceBytes: 1000 });
  tailer.discover(NOW); for (let i = 0; i < 5; i++) tailer.tick(NOW);              // everything so far is read
  expect(["a", "b", "c", "e", "f"].every((c) => atEnd(fileOf(c)))).toBe(true);
  for (const c of ["a", "b", "c"]) appendFileSync(fileOf(c), row(c, `${c}1`, NOW - 100) + "\n");
  const hist = Array.from({ length: 12 }, (_, i) => row("d", `d${i}`, T0 + i));     // a resumed transcript nobody has read: about 6 KB of history, one new call
  write(fileOf("d"), prompt({ at: T0 - 1, uuid: "u-1", sid: sidOf("d") }), ...hist, row("d", "dnew", NOW - 50));
  process.env.CLAUDE_PROJECTS_DIR = root; nudgeClaudeTranscript(fileOf("d"));
  let t = tailer.tick(NOW);
  expect(t.bytes).toBeLessThanOrEqual(BUDGET + LONGEST);
  for (const c of ["a", "b", "c"]) expect(callIds(sidOf(c))).toEqual([`${c}0`, `${c}1`]);   // every live append is visible after one tick
  expect(callIds(sidOf("d"))).toContain("dnew");                                    // and so is the newest call of the unread transcript
  expect(atEnd(fileOf("d"))).toBe(false);                                           // its history waits for the history share
  let ticks = 1;
  while (!atEnd(fileOf("d")) && ticks < 20) { t = tailer.tick(NOW + ticks++ * 2000);
    expect(t.bytes).toBeLessThanOrEqual(BUDGET + LONGEST); expect(t.bytes).toBeGreaterThan(0); }   // bounded, and always moving forward
  expect(atEnd(fileOf("d"))).toBe(true);
  expect(callIds(sidOf("d"))).toHaveLength(13);
  expect(store.listSessionCalls(sidOf("d")).every((c) => c.turn_id === `${sidOf("d")}:turn:u-1`)).toBe(true);
});

it("spends no read and no cursor write on an idle file, even one with a half-written last line", () => {
  const m2 = asst({ mid: "m2", at: NOW - 1000 });
  write(main, asst({ mid: "m1", at: NOW - 2000 })); appendFileSync(main, m2.slice(0, 50)); touch(main, NOW - 1000);
  const tailer = createClaudeTailer(root, { cutoverAt: NOW - 60_000 });
  tailer.discover(NOW);
  expect(tailer.tick(NOW).bytes).toBeGreaterThan(0);
  const held = cursor(main)!;
  expect(tailer.tick(NOW + 2000)).toEqual({ files: [], bytes: 0 });
  expect(cursor(main)).toEqual(held);
  const later = NOW + LIVE_WINDOW_MS + 60_000;                                      // still half-written five minutes on: no longer tailed, offset kept
  tailer.discover(later); tailer.tick(later);
  expect(cursor(main)).toMatchObject({ byte_offset: held.byte_offset, status: "done" });
  expect(tailer.tick(later + 2000)).toEqual({ files: [], bytes: 0 });
  expect(tailer.discover(later + 60_000)).toBe(0);
  appendFileSync(main, m2.slice(50) + "\n"); touch(main, later + 119_000);
  tailer.discover(later + 120_000); tailer.tick(later + 120_000);
  expect(callIds()).toEqual(["m1", "m2"]);
});

it("tails a nudged transcript and its new subagent file without waiting for a discovery scan", () => {
  process.env.CLAUDE_PROJECTS_DIR = root;
  const tailer = createClaudeTailer(root, { cutoverAt: NOW - 60_000 });
  write(main, asst({ mid: "m1", at: NOW - 500 })); touch(main, NOW);
  nudgeClaudeTranscript(main);
  expect(tailer.tick(NOW).files).toEqual([main]);
  write(sub, asst({ mid: "s1", at: NOW + 1000, sub: "a1" })); touch(sub, NOW + 1000);
  expect(tailer.tick(NOW + 2000).files).toEqual([sub]);
  expect(callIds()).toEqual(["m1", "s1"]);
});

it("applies the purge window to discovered and nudged files alike, and fixes the cutover time once", () => {
  write(main, asst({ mid: "m1", at: NOW - 40 * 86_400_000 })); touch(main, NOW - 1000);   // an old session whose file was just touched
  db.setSetting("retention_enabled", "1"); db.setSetting("retention_days", "30");
  process.env.CLAUDE_PROJECTS_DIR = root; nudgeClaudeTranscript(main);
  const tailer = createClaudeTailer(root, { cutoverAt: NOW });
  tailer.discover(NOW); tailer.tick(NOW);
  expect([db.getSession(SID, "local"), callIds()]).toEqual([null, []]);
  expect(cursor(main)!.byte_offset).toBe(statSync(main).size);                      // read once, written nowhere
  expect(tailer.tick(NOW + 2000).bytes).toBe(0);
  expect([claudeCutoverAt(NOW), claudeCutoverAt(NOW + 5000)]).toEqual([NOW, NOW]);
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-watcher.test.ts -t "discovers main and agent transcripts"`. Expected: `discoverTranscriptFiles` is not exported.
- [ ] **Step 3: Rewrite `src/lib/providers/claude-watcher.ts`** — keep `claudeProjectsDir`, the two UUID patterns and the "polling, not fs.watch" and "backfill off the boot path" comments; drop the group recompute. The tailer:

  - State: `active: Map<path, lastActiveAt>`, `history: string[]`, and a rotating start index for the live phase.
  - `discover(now)`: for each `discoverTranscriptFiles` entry, oldest first: `now - mtimeMs < LIVE_WINDOW_MS` → add to `active` (an existing entry keeps its time); otherwise queue it in `history` (no duplicates) when it has no cursor, the cursor's `status` is `"active"`, or `file_size`/`mtime_ms` differ from the entry's `size`/`mtimeMs`. Returns `active.size + history.length`. File age never decides retention: every read passes `retentionFloor` and Task 9 decides per session.
  - `tick(now)`, with `budget = budgetBytes ?? TICK_BYTE_BUDGET`, `reserve = liveReserveBytes ?? LIVE_RESERVE_BYTES`, `slice = liveSliceBytes ?? LIVE_SLICE_BYTES`, `retentionFloor` = `now - retention_days * 86_400_000` when `getSetting("retention_enabled") === "1"` (`retention_days` default 30, as `runRetentionIfDue`), else `null`:
    1. `drainNudgedTranscripts()` → `active.set(path, now)`.
    2. For each active main transcript, add the files of `sessionGroupFiles` modified within `LIVE_WINDOW_MS`: a new subagent is tailed within one tick.
    3. **Live phase.** Visit the active files once, starting one position later each tick, until `used >= budget`. `unread` = stat size minus the cursor's `byte_offset` (0 without a cursor). `unread <= slice` → `ingestClaudeFile(f, { maxBytes: slice, … })`. Otherwise → `ingestClaudeFile(f, { maxBytes: 0, tailBytes: slice, … })` and move the file to the front of `history`. `used += bytesRead`. `progressed` → `active.set(f, now)`. Drop entries with `now - lastActiveAt >= LIVE_WINDOW_MS`.
    4. **History phase.** `left = budget - Math.max(used, reserve)`. While `left > 0` and `history` is not empty: `ingestClaudeFile(head, { maxBytes: left, … })`; `left -= bytesRead`; shift the head when `remaining === 0`, the status is not `"ok"`, or nothing was read.
    5. Return `files` (paths that read bytes, in order) and `bytes`. No broadcast.
  - `startClaudeUsageWatcher`: no projects dir → log and return a no-op, as today. Otherwise `createClaudeTailer(dir, { cutoverAt: claudeCutoverAt(Date.now()) })`, first `discover` after 2 s, then `discover` every `discoveryMs ?? DISCOVERY_INTERVAL_MS` and `tick` every `tailMs ?? TAIL_INTERVAL_MS`, sharing one `running` flag, each in `try/catch`, all timers `unref`'d.

  Replace `CLAUDE.md:24` with: "`src/lib/providers/claude-watcher.ts` + `src/lib/telemetry/claude-ingest.ts` + `claude-calls.ts` — Claude per-call ingestion: reads `~/.claude/projects` transcripts (`CLAUDE_PROJECTS_DIR` in Docker, mounted ro) from a `file_ingest` byte cursor. Every 2 s it tails files active in the last 5 min, then spends the rest of a 16 MiB tick budget on history; discovery runs every 60 s. Writes `model_calls`, `tool_steps`, `turns` and subagent links; `token_usage` (provider `anthropic`, cost 0) is derived from the calls once a session is fully read. Hook events nudge it with `transcript_path`."
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-watcher.test.ts src/lib/telemetry/__tests__/claude-ingest.test.ts` → all passed; `npx tsc --noEmit` reports no reference to `claude-transcript`.
- [ ] **Step 5: Commit** — `git add src/lib/providers/claude-watcher.ts src/lib/telemetry/__tests__/claude-watcher.test.ts CLAUDE.md`, `git rm src/lib/providers/claude-transcript.ts src/lib/__tests__/claude-transcript.test.ts`, and `git commit -m "feat(claude): replace group recompute with live tail and bounded backfill"`.

### Task 12: Hook fields, deterministic subagent ids, events-route nudge

**Files:** Modify `hooks/agent-monitor-hook.py:61-170`, `src/lib/monitor-ingest.ts:28-44,128-196`, `src/app/api/monitor/events/route.ts:37-62`. Test `src/lib/telemetry/__tests__/claude-hook.test.ts`. Route-test pattern: `src/app/api/__tests__/ingest-route.test.ts:1-45`.

**Interfaces:** Consumes `nudgeClaudeTranscript`, `claudeTranscriptSession`, `setAgentLink`. Produces `MonitorEventInput` fields `tool_use_id`, `transcript_path`, `caller_agent_id`, `tool_outcome` (each `string | null`, optional); the same keys in the hook body, present only when the payload supplies them; subagent rows named `${session_id}:sub:${tool_use_id}` for events of verified Claude origin.

- [ ] **Step 1: Write the failing tests** — `hookBody(hookType, payload)` runs the real hook in one child: `execFileSync("python3", ["-S", "-c", 'import json,runpy,sys; m=runpy.run_path(sys.argv[1]); print(json.dumps(m["build_body"](json.load(sys.stdin))))', join(process.cwd(), "hooks/agent-monitor-hook.py")], { input: JSON.stringify(payload), env: { ...process.env, CLAUDE_HOOK_TYPE: hookType } })`, parsed as JSON. `beforeEach` sets `process.env.CLAUDE_PROJECTS_DIR = root` and empties the nudge registry. `TP` = `` `/Users/me/.claude/projects/-Users-me-myproj/${SID}.jsonl` ``; `G` = `"019e0000-aaaa-7bbb-8ccc-dddddddddddd"`, `GP` = `` `/Users/me/.grok/sessions/x/${G}.jsonl` ``. `start(over)` = `processMonitorEvent({ agent_id: SID, session_id: SID, event_type: "subagent_start", tool_name: "Agent", transcript_path: TP, content: JSON.stringify({ subagent_type: "Explore", description: "d" }), ...over })`. `subRow(toolUseId)` selects `parent_agent_id, launch_method, link_quality, link_parent_session_id, link_parent_agent_id` of `${SID}:sub:<toolUseId>`; `subIds(sid)` lists subagent ids of a session.

```ts
it("sends the tool use id, the transcript path and the calling subagent, and reads tool_response", () => {
  const p = { session_id: SID, transcript_path: TP, cwd: "/Users/me/myproj", hook_event_name: "PreToolUse", tool_name: "Task", tool_use_id: "toolu_01B",
    agent_id: "a1", agent_type: "Explore", tool_input: { description: "d", subagent_type: "general-purpose", prompt: "p" } };
  expect(hookBody("PreToolUse", p)).toMatchObject({ event_type: "subagent_start", agent_id: SID, session_id: SID, tool_use_id: "toolu_01B",
    transcript_path: TP, caller_agent_id: "a1" });                                   // Task launches a subagent just as Agent does
  const bare = hookBody("PreToolUse", { session_id: SID, tool_name: "Bash", tool_input: { command: "x" }, tool_use_id: 7, transcript_path: "" });
  expect(["tool_use_id", "transcript_path", "caller_agent_id", "tool_outcome"].filter((k) => k in bare)).toEqual([]);
  const post = hookBody("PostToolUse", { session_id: SID, tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: "x" },
    tool_response: { stdout: "synthetic-out", interrupted: true } });
  expect(post).toMatchObject({ event_type: "tool_result", tool_outcome: "cancelled" });
  expect(post.content).toContain("synthetic-out");
  expect(hookBody("PostToolUse", { session_id: SID, tool_name: "Bash", tool_result: "legacy-out" }).content).toBe("legacy-out");
});

it("names a hook subagent after the session and its launching tool use, and claims only the parent it knows", () => {
  start({ tool_use_id: "toolu_A" }); start({ tool_use_id: "toolu_A" });              // replayed hook: same row
  start({ tool_use_id: "toolu_B", caller_agent_id: "a1" });                          // launched inside a1, whose transcript is not read yet
  start({ tool_use_id: "../x y" });                                                  // not an id: old naming
  const link = { launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: SID };
  expect(subRow("toolu_A")).toEqual({ ...link, parent_agent_id: SID, link_parent_agent_id: SID });
  expect(subRow("toolu_B")).toEqual({ ...link, parent_agent_id: SID, link_parent_agent_id: null });   // agent unknown inside the session: no false claim
  expect([subIds(SID).length, subIds(SID).filter((id) => /:sub:\d+$/.test(id)).length]).toEqual([3, 1]);
  store.setAgentFields(`${SID}:sub:toolu_A`, { transcript_agent_id: "a1" });         // what reading a1's transcript does (Task 6)
  start({ tool_use_id: "toolu_C", caller_agent_id: "a1" });
  expect(subRow("toolu_C")).toMatchObject({ parent_agent_id: `${SID}:sub:toolu_A`, link_parent_agent_id: `${SID}:sub:toolu_A` });
  store.setAgentLink(`${SID}:sub:toolu_B`, { ...link, link_parent_agent_id: `${SID}:sub:toolu_A` } as AgentLink);   // the transcript reconciled it
  start({ tool_use_id: "toolu_B" });                                                 // a late or replayed hook must not undo that
  expect(subRow("toolu_B").link_parent_agent_id).toBe(`${SID}:sub:toolu_A`);
});

it("keeps Claude-specific ids and links away from a Grok hook copy and from other providers", () => {
  const grok = { agent_id: G, session_id: G, tool_name: "Agent", tool_use_id: "call_1", transcript_path: GP, content: "{}" };
  processMonitorEvent({ ...grok, event_type: "subagent_start" });
  processMonitorEvent({ agent_id: "x1", session_id: "x1", provider: "openai", event_type: "subagent_start", tool_name: "Agent", tool_use_id: "call_3", transcript_path: TP, content: "{}" });
  for (const sid of [G, "x1"]) expect(subIds(sid)).toEqual([expect.stringMatching(/:sub:\d+$/)]);
  const sent = readOutboxPage(100, ["agents"]).batch.agents ?? [];
  expect(sent.filter((a) => a.launch_method != null || a.link_quality != null)).toEqual([]);       // nothing Claude-specific leaves the machine either
  expect((db.getDb().prepare("SELECT COUNT(DISTINCT session_id) n FROM agent_events WHERE session_id IN (?, ?)").get(G, "x1") as { n: number }).n).toBe(2);   // ordinary handling kept
});

it("nudges the watcher from the local events route only for paths inside the projects dir", async () => {
  const post = (session: string, transcript_path: unknown) => route.POST(new NextRequest("http://x/api/monitor/events", { method: "POST",
    body: JSON.stringify({ agent_id: session, session_id: session, event_type: "tool_call", tool_name: "Bash", transcript_path }) }));
  for (const [s, p] of [[SID, TP], [G, GP], [SID, 42]] as const) expect((await post(s, p)).status).toBe(201);
  expect(drainNudgedTranscripts()).toEqual([join(root, "-Users-me-myproj", `${SID}.jsonl`)]);
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-hook.test.ts -t "sends the tool use id"`. Expected: the body has no `tool_use_id`.
- [ ] **Step 3: Implement the three changes** —
  - `build_body(d)` in `hooks/agent-monitor-hook.py`: read the PostToolUse output from `d.get("tool_response", d.get("tool_result", ""))`; treat `tool_name in ("Agent", "Task")` as a subagent launch; add to the returned dict `tool_use_id` (a non-empty `str` of at most 128 characters), `transcript_path` (non-empty `str`, at most 1,024), `caller_agent_id` (payload `agent_id` when it is a non-empty `str` of at most 128 characters other than the session id: the subagent the hook fired in) and, for PostToolUse, `tool_outcome: "cancelled"` when `tool_response` is a dict with `interrupted is True`. Nothing else in the hook changes: same single process, same posts, same budgets.
  - `processMonitorEvent` in `src/lib/monitor-ingest.ts`: `fromClaude` = the validated provider is `anthropic`, the caller did not name another provider, and `claudeTranscriptSession(input.transcript_path) === sid.toLowerCase()`. `tool_use_id` and `caller_agent_id` count only when `fromClaude` and they match `^[A-Za-z0-9_-]{1,128}$`. In the `subagent_start` branch, with an accepted `tool_use_id`: the id is `${sid}:sub:${tool_use_id}`; if that agent row already exists, change nothing. Otherwise resolve the parent: no `caller_agent_id` → the main agent, also as `link_parent_agent_id`; a `caller_agent_id` found by a private prepared `SELECT id FROM agents WHERE machine_id = ? AND session_id = ? AND transcript_agent_id = ?` → that agent for both columns; not found → `parent_agent_id` = the main agent and `link_parent_agent_id: null`. Then `createAgent` and `setAgentLink(id, { launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: sid, link_parent_agent_id }, machine.id)`. Without an accepted id the branch is today's code. The routing exception at line 135 covers `Task` as well as `Agent`. `subagent_stop` is unchanged.
  - `POST` in `src/app/api/monitor/events/route.ts`: after `processMonitorEvent`, `if (typeof body.transcript_path === "string") nudgeClaudeTranscript(body.transcript_path)`. The hub route `/api/ingest/v1` does not nudge: it cannot read a collector's files.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-hook.test.ts src/app/api/__tests__/ingest-route.test.ts` → all passed.
- [ ] **Step 5: Commit** — `git add hooks/agent-monitor-hook.py src/lib/monitor-ingest.ts src/app/api/monitor/events/route.ts src/lib/telemetry/__tests__/claude-hook.test.ts` and `git commit -m "feat(hook): pass tool_use_id and transcript_path for exact subagent ids and instant tailing"`.

### Task 13: Hook-first step rows

Spec §6: "Steps appear immediately from hooks … and now carry the tool-use id, so the transcript-derived step can be merged into the same row later." The shared row is the `tool_steps` row keyed by the `tool_use` id.

**Files:** Modify `src/lib/telemetry/claude-ingest.ts`, `src/lib/monitor-ingest.ts:128-196`. Test `src/lib/telemetry/__tests__/claude-hook.test.ts`.

**Interfaces:** Consumes `upsertToolStep`, `toPreview`, `mcpServerOf`, Task 12's `fromClaude`. Produces:

```ts
export interface HookStepEvent { kind: "start" | "end"; stepId: string; sessionId: string; agentId: string; toolName: string; at: number;
  content: string | null; filesAffected: string | null; childAgentId: string | null; skill: string | null;   // skill: written by a start only
  outcome?: "ok" | "error" | "cancelled" }
export function recordHookStep(e: HookStepEvent, machineId?: string): boolean      // false = nothing written
```

- [ ] **Step 1: Write the failing tests** — `pre(id)` = `processMonitorEvent({ ...hookBody("PreToolUse", { session_id: SID, transcript_path: TP, tool_name: "Bash", tool_use_id: id, tool_input: { command: "x" } }), timestamp: T0 })`; `post(id, at, tool_response)` is the same through `hookBody("PostToolUse", { …, tool_response })` with `timestamp: at`: both go through the real Python body. `step(id)` finds a row in `listSessionSteps(SID)`; `write`, `ingest` and `main` are Task 5's.

```ts
it("shows a step from the hook at once and lets the transcript take the row over, in either order", () => {
  pre("toolu_1");                                                                    // order 1: hook start, hook end, then the transcript
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining({ step_id: "toolu_1", provider: "anthropic", agent_id: SID, tool_name: "Bash",
    call_id: null, outcome: "running", started_at: T0, duration_source: null, source_ref: null, origin: "live" })]);
  post("toolu_1", T0 + 250, { stdout: "synthetic-out", interrupted: false });
  expect(step("toolu_1")).toMatchObject({ outcome: "ok", ended_at: T0 + 250, duration_ms: 250, duration_source: "hook" });
  write(main, asst({ mid: "m1", at: T0 - 20, block: toolUse("toolu_1", "Bash", { command: "x" }) }),
    asst({ mid: "m1", at: T0 - 20, block: toolUse("toolu_2", "Bash", { command: "y" }) }));
  ingest(main);
  expect(step("toolu_1")).toMatchObject({ call_id: "m1", started_at: T0 - 20, outcome: "ok", duration_ms: 250, duration_source: "hook" });   // hook completion kept on the transcript's row
  post("toolu_2", T0 + 400, { stdout: "", interrupted: true });                      // order 2: the transcript recorded the start first; the hook end is on time
  expect(step("toolu_2")).toMatchObject({ call_id: "m1", outcome: "cancelled", ended_at: T0 + 400, duration_ms: 420, duration_source: "hook" });
  expect(JSON.parse(step("toolu_2").source_ref!).line).toBe(2);                      // the transcript's identity and input stay
  appendFileSync(main, [result({ id: "toolu_1", at: T0 + 240 }), result({ id: "toolu_2", at: T0 + 390, tur: { interrupted: true } })].join("\n") + "\n");
  ingest(main);
  const done = store.listSessionSteps(SID);
  expect(done.map((s) => [s.step_id, s.outcome, s.duration_ms, s.duration_source])).toEqual([
    ["toolu_1", "ok", 260, "timestamps"], ["toolu_2", "cancelled", 410, "timestamps"]]);   // the transcript's own result supersedes the hook's timing
  post("toolu_1", T0 + 900, { stdout: "late" });                                     // a late hook cannot regress a finished step
  expect(store.listSessionSteps(SID)).toEqual(done);
  processMonitorEvent({ agent_id: SID, session_id: SID, tool_name: "Read", event_type: "tool_call", transcript_path: TP });        // no tool_use_id
  processMonitorEvent({ agent_id: G, session_id: G, tool_name: "Bash", event_type: "tool_call", tool_use_id: "call_2", transcript_path: GP });   // Grok hook copy
  processMonitorEvent({ agent_id: "x1", session_id: "x1", provider: "openai", tool_name: "shell", event_type: "tool_call", tool_use_id: "call_3", transcript_path: TP });
  expect((db.getDb().prepare("SELECT COUNT(*) n FROM tool_steps").get() as { n: number }).n).toBe(2);
  expect((readOutboxPage(100, ["tool_steps"]).batch.tool_steps ?? []).map((s) => s.session_id)).toEqual([SID, SID]);
});

it("names the skill on a hook-first Skill step before the transcript lands", () => {
  const hook = (type: "PreToolUse" | "PostToolUse", id: string, tool_name: string, tool_input: Record<string, unknown>, at = T0) =>
    processMonitorEvent({ ...hookBody(type, { session_id: SID, transcript_path: TP, tool_name, tool_use_id: id, tool_input,
      ...(type === "PostToolUse" ? { tool_response: { success: true } } : {}) }), timestamp: at });
  const brain = { skill: "superpowers:brainstorming", args: "a" }, long = { skill: "superpowers:writing-plans", args: "x ".repeat(1500) };
  hook("PreToolUse", "toolu_skill", "Skill", brain);
  hook("PreToolUse", "toolu_bash", "Bash", { command: "x", skill: "not-a-skill" });   // only the Skill tool names a skill
  hook("PreToolUse", "toolu_long", "Skill", long);                                    // the hook cuts the input at 2,000 characters: nothing to parse, the step still shows
  expect(["toolu_skill", "toolu_bash", "toolu_long"].map((id) => [step(id).tool_name, step(id).skill, step(id).outcome, step(id).call_id, step(id).source_ref])).toEqual([
    ["Skill", "superpowers:brainstorming", "running", null, null], ["Bash", null, "running", null, null], ["Skill", null, "running", null, null]]);   // no transcript row yet
  hook("PostToolUse", "toolu_skill", "Skill", brain, T0 + 250);
  expect(step("toolu_skill")).toMatchObject({ skill: "superpowers:brainstorming", outcome: "ok", duration_ms: 250, duration_source: "hook", call_id: null });   // a hook end keeps it
  write(main, asst({ mid: "m1", at: T0 - 20, block: toolUse("toolu_long", "Skill", long) }));
  ingest(main);
  expect(step("toolu_long")).toMatchObject({ call_id: "m1", skill: "superpowers:writing-plans", outcome: "running" });   // the transcript carries the whole input
});
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/claude-hook.test.ts -t "shows a step from the hook at once"`. Expected: `listSessionSteps(SID)` is `[]`. Then `-t "names the skill on a hook-first Skill step"`. Expected: `step("toolu_skill")` is undefined.
- [ ] **Step 3: Implement `recordHookStep(e, machineId?)` in `src/lib/telemetry/claude-ingest.ts` and call it from `processMonitorEvent`** —
  - `start`: when no row exists for `(machineId, anthropic, stepId)`, insert one: `outcome: "running"`, `started_at: e.at`, `mcp_server: mcpServerOf(toolName)`, `input_preview` from `toPreview(e.content)`, `files_affected`, `child_agent_id`, `skill: e.skill`, `call_id`/`turn_id`/`source_ref` `NULL`, `origin: "live"`.
  - `end`: when the stored row is still `running`, whoever wrote it: set `ended_at: e.at`, `duration_ms: e.at - started_at` (`NULL` without a start), `duration_source: "hook"`, `outcome: e.outcome ?? "ok"` and the result preview from `toPreview(e.content)`; keep every other column. No row, or a row that is not `running`: write nothing.
  - `ingestClaudeFile`: when a transcript step arrives still `running` and the stored row was finished by the hook (`duration_source = "hook"`), carry the stored `ended_at`, `duration_ms`, `duration_source`, `outcome` and result preview into the row it writes. A transcript result always replaces them.
  - `processMonitorEvent`: only when `fromClaude` and the `tool_use_id` was accepted, call it after the routing block with `kind: "start"` for `tool_call` and `subagent_start` (`agentId` = `effectiveAgentId`, or `agent_id` for `subagent_start`, whose `childAgentId` is the subagent id) and `kind: "end"` for `tool_result` (`outcome` = `tool_outcome` when it is `"cancelled"` or `"error"`). `skill` on a `start`: when `tool_name === "Skill"`, the `skill` property of `content` parsed as a JSON object (the hook sends the tool input there), if it is a string, which is Task 2's rule; every other tool gives `null`. Parse it in its own `try/catch`: content that does not parse (the hook cuts the input at 2,000 characters) gives `null` and the step is still written; the transcript's row supplies the skill when it lands. An `end` passes `null`, which is not written. Wrap the call in `try/catch`: a step failure never fails the hook POST.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/claude-hook.test.ts` → 6 passed. Then the whole suite: `npm test` (all passed), `npx tsc --noEmit` (no output), `npm run lint` (no errors). Last, prove on the built server that a route's nudge reaches the watcher started by instrumentation, on a port no hook posts to:

  ```sh
  npm run build
  D=$(mktemp -d); mkdir -p "$D/projects/-Users-me-smoke"; S=22222222-2222-4222-8222-222222222222; F="$D/projects/-Users-me-smoke/$S.jsonl"
  (cd .next/standalone && PORT=3999 HOSTNAME=127.0.0.1 LLM_DATA_DIR="$D" CLAUDE_PROJECTS_DIR="$D/projects" node server.js) & SERVER=$!
  sleep 8   # boot, and the first discovery scan (2 s after start) finds nothing; the next one is 60 s away
  printf '%s\n' '{"uuid":"u1","sessionId":"'$S'","timestamp":"'$(date -u +%Y-%m-%dT%H:%M:%S.000Z)'","cwd":"/Users/me/smoke","type":"assistant","message":{"id":"msg_smoke","model":"claude-fable-5","stop_reason":"end_turn","content":[],"usage":{"input_tokens":1,"output_tokens":1}}}' > "$F"
  curl -s -X POST http://127.0.0.1:3999/api/monitor/events -H 'content-type: application/json' -d '{"agent_id":"'$S'","session_id":"'$S'","event_type":"tool_call","tool_name":"Bash","transcript_path":"'$F'"}' > /dev/null
  sleep 5; sqlite3 "$D/agent-monitor.db" "SELECT call_id FROM model_calls"; kill $SERVER
  ```

  Expected output: `msg_smoke`. Only the nudge can have found the file that soon.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/claude-ingest.ts src/lib/monitor-ingest.ts src/lib/telemetry/__tests__/claude-hook.test.ts` and `git commit -m "feat(claude): show hook steps immediately and reconcile them with the transcript"`.

---

## Self-review

**Scope map.** Dedupe by `message.id`, last row's usage, `<synthetic>`, null `stop_reason`, optional newer fields, latency by `requestRef`, `context_tokens`, call skill and plugin, the 1-hour cache-write subset, tier and speed → Task 1. Steps, native vs timestamp duration, blob copies, MCP, `Skill`, `child_agent_id`, `toolUseResult.usage` never read → Task 2 (and Task 7's totals test). Turns, compaction, stop-hook timing → Task 3. Subagent ids, depth-2 parents → Task 4. Byte-offset cursor, half-written lines, truncation and replacement, bounded reads, read errors, previews merged without text in the cursor → Task 5. Session and agent rows, `setAgentLink(agent_tool, exact)`, parent reconciliation → Task 6. `deriveTokenUsage` and both recompute faults → Task 7. Copied history → Task 8. Retention → Task 9. Nudge and path mapping → Tasks 10 and 12. 2 s tail, 60 s discovery, backfill with origin and the 30-day preview window → Task 11. Hook fields and deterministic ids → Task 12. Immediate steps → Task 13. Previews and `DROP_FIELDS` go through `toPreview`; `source_ref` is asserted in Tasks 1, 2 and 13.

**Deliberately left out.**
- `requestedModel`, `effort`, `attributionMcpServer`, `attributionAgent`, `usage.inference_geo`: no contract column. `attributionAgent` is read by nothing, so its absence on old versions needs no code.
- A latency fallback when no `api-request` row matches: the research calls it an upper bound, and the contract has no `latency_source` value for it. It stays `NULL`.
- Turn outcomes with no end marker (old CLIs, killed subagents: 279 of 1,717 subagent files here end on a null `stop_reason`): the turn stays `running`. Plan 6 should show a `running` turn of an inactive session as ended, outcome unavailable.
- Routing hook tool events to the exact subagent and matching `SubagentStop` to one subagent (both still "most recent working subagent"). `caller_agent_id` plus `agents.transcript_agent_id` would allow it; not in this plan's brief.
- `attachment/hook_success` per-hook durations: the spec takes hook timing from `stop_hook_summary` only.
- Old Claude cursor rows in `codex_ingest`: no longer read or written; left in place.
- Plan 4a's shared `tail.ts` (`readAppended`): this reader needs fingerprints, line completion past a slice and a provisional tail, and may run before plan 4a. It keeps its own read.
- A copied call whose original transcript is no longer on disk is not counted under the session that copied it.

**Totals that may move.** A call copied into a resumed session with a rewritten `sessionId` (48 ids here) was counted in both sessions; it is now counted once, in the session that made it. Sessions older than the old 90-day window whose transcripts are still on disk gain rows, unless the retention purge is on. With the purge on, a session re-created after a purge used to have its whole transcript counted again; it now gets only the calls made since it was re-created.

**Consistency.** Names match the contract (`nudgeClaudeTranscript`, store functions, id formats, enum values, the four Claude call fields). `ClaudeFileState` fields used by later tasks are declared in Task 1. Every Review Focus line names its test and task.

## Contract changes requested

Requests 1–4 of the first draft are settled by the contract's "Decisions from plan reviews": the token convention, the four Claude call fields (filled in Task 1), private prepared queries instead of new store getters, and no `telemetry_updated` broadcast from this plan. Two additions for the contract owner to record; neither blocks:

1. **Id table, Claude subagent.** A subagent transcript with no launching `toolUseId` (Workflow children, files with no meta) gets `${session_id}:sub:agent-<file id>`, `parent_agent_id` = the main agent, and no link columns.
2. **"Live path hook (plan 2)".** The hook body also carries `tool_use_id`, `caller_agent_id` (payload `agent_id`) and `tool_outcome`; all three and `transcript_path` are honoured only for events of verified Claude origin. Plan 5 edits the same `build_body`.

## Review responses

Findings from `review-02.out.md`, in its numbering.

1. Fixed, Task 7: totals are replaced only once every transcript of the session on disk has been read to its end; tested with a first-read EIO and a main file spanning two reads.
2. Fixed, Tasks 1 and 3: a message id is bound to its turn on first acceptance; tested across two tails with `end_turn` on both rows; Tasks 1 and 5 now use different usage per row.
3. Fixed, Tasks 1, 2, 3 and 8: copies are skipped before any state changes, by Claude Code's own `requestSessionId` marker (present on all 113 rewritten rows here) with a stored-owner check behind it; late results check session and agent. Not fixed: copied `user` and `system` rows carry no marker, so a copied compaction figure can land on the first new turn.
4. Fixed, Tasks 4, 5, 6 and 12: ids use the session prefix, `Task` counts, the caller's native id travels separately, both parent columns are reconciled from meta or the parent's step, and a subagent without a tool-use id gets no link.
5. Fixed, Task 6: bounds are carried in the cursor state and widen only rows this reader created.
6. Fixed, Tasks 5 and 11: one tick-wide budget with a live reserve; a slice is separate from the line limit; a long unread live file gets a provisional tail while its history is read sequentially and rewrites those rows with full context.
7. Fixed, Tasks 5 and 11: whole-millisecond mtimes on both sides, an `unchanged` result with no read and no write, activity renewed only by progress.
8. Fixed, Task 5: inode, a head fingerprint and a fingerprint of the bytes before the cursor; any mismatch on a changed file replays from byte 0. Not detected: an in-place rewrite that keeps the inode and the length and ends more than 256 bytes before the cursor.
9. Fixed, Tasks 9 and 11: the decision is per session (transcript start against the purge floor), applied to every read, with session existence checked on every write. Not fixed: with the purge on, a session that began before the floor, has no session row and was never read to its end is skipped whole, so work done in it before its first read is lost unless a hook created its session row first.
10. Fixed, Tasks 1 and 5: the cursor holds no text; a continued call's preview is merged with the stored one.
11. Fixed, Task 10 (registry on `globalThis`, tested across two module instances) and Task 13 Step 4 (a POST to the built standalone server). The server check is a scripted step, not a Vitest test, because it needs a production build.
12. Fixed, Tasks 12 and 13: the hook reads `tool_response` with the old key as fallback, and a hook end finishes any step still running. The hook reports only an interruption: PostToolUse fires for completed calls, so a failed tool is reported by the transcript's `is_error`.
13. Fixed, Tasks 12 and 13: Claude-specific writes need a verified Claude origin; tested with a Grok hook copy and an explicit `openai` event, local rows and outbox.
14. Fixed, Tasks 1 and 5: records are validated by type before aggregation; a bad record is counted and the cursor moves on.
15. Fixed, Tasks 1, 5 and 7: `request_count` and `model_usage` are `NULL`, the four Claude fields are filled and checked through the outbox and `validateSyncRow`, and 385 thinking tokens leave the derived output at 1,031. Hub apply stays in plan 1's tests.
16. Fixed, Task 11: the watcher broadcasts nothing; the frame-count test is gone. Plan 1 task numbers are used throughout.
