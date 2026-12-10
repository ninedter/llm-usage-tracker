# Grok Per-call Telemetry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Grok becomes a database provider (`xai`) whose sessions, agents, per-turn calls, ID-keyed tool steps, turns, reply and tool previews and weekly quota history are stored and synced like Claude's, without changing any total the tracker shows today.
**Architecture:** The tracker process reads `~/.grok/sessions/<project>/<session>/`: `usage.json` gives per-turn tokens, `updates.jsonl` gives stable tool-call IDs with `rawInput`/`rawOutput`, assistant reply text and the per-turn API duration, and `events.jsonl` gives tool outcome, duration and turn bounds. The three are joined by tool-call ID, by token tuple and by end time, never by turn-number arithmetic. A dirty-first, time-budgeted poller with persisted per-file cursors does the work.
**Tech Stack:** Next.js 16 server code, strict TypeScript, synchronous better-sqlite3, Vitest.
**Spec:** docs/superpowers/specs/2026-12-10-per-call-telemetry-design.md
**Contract:** docs/superpowers/plans/2026-12-10-per-call-00-contract.md
**Depends on:** Plan 1 (foundation: tables, `store.ts`, `redact.ts`, widened `DbProvider`, sync streams). The Antigravity plan (04b) depends on this plan for `session-rows.ts` and `tail.ts`.

## Global Constraints

- Provider `xai`. Never write `token_usage` for it in part 1; the existing snapshot screens stay on snapshots.
- Ids (contract): session `grok:${rawId}` (`rawId` = the `<session>` directory name, equal to `grokHookSessionIds()` entries); main agent id = session id; call and turn both `${session_id}:turn:${events turn_number}` (the event log's own 0-based number, per the contract's decisions); a usage turn with no matching event turn gets call id `${session_id}:turn:u${usage turnNumber}` and no turn id; step = Grok `toolCallId`.
- One call row per `usage.json` turn, `granularity = 'turn'`, counted exactly once. `input_tokens = inputTokens − cachedReadTokens`, `output_tokens = outputTokens` (reasoning is a subset: `totalTokens = inputTokens + outputTokens`), `reasoning_tokens = reasoningTokens`, `cache_write_tokens = cacheCreationTokens`, `usage_quality = 'exact'`. `request_count = modelCalls`. Model: the single `modelUsage` key; several keys → `"mixed:<sorted keys joined by +>"` with `model_usage` = JSON `{model: {input, output, cache_read, cache_write, reasoning}}` (fresh input; burn prices each model); no valid split → `"unsplit"` (unpriced), `model_usage` NULL.
- Latency: `usage.apiDurationMs` of the `turn_completed` update that matches the turn, `latency_source = 'turn_api_duration'`.
- `updates.jsonl` `timestamp` is **epoch seconds** (10 digits); `timestamp_us` is microseconds. Normalize at the parser boundary: `timestamp_us/1000` when present, else `timestamp * 1000` when `< 1e11`.
- Previews: `toPreview` (plan 1), masked **before** the 2,000-character cap, only for activity ended within 30 days (`30 * 86_400_000` ms). Snapshots stay text-free.
- Timestamps INTEGER epoch ms; unavailable = NULL. Row origin `'backfill'` for bytes/turns that existed when a file was first seen, `'live'` afterwards.
- Legacy reads (Sessions list, Monitor stats, legacy analytics) skip `xai`/`google` unless a provider is requested explicitly.
- Quota: window `grok:weekly`, `source = 'file'`, `observed_at` = the cache's `readAtMs`, `used_percent` from `percentUsed`; unchanged re-reads write nothing.
- Tests: DB tests set `process.env.LLM_DATA_DIR = mkdtempSync(...)` before `await import("@/lib/db")`; fixtures are hand-written synthetic lines with the real shape.

## Review Focus

1. A Grok tool is attached to the wrong turn or call because turn numbers differ between files (event turn 3 ended with usage turn 6 on this Mac). Task 6, `maps turns by end time, not by offset`.
2. Latency or previews silently disappear: update timestamps in seconds, a 200-entry cache evicting a verified latency, a day-old session whose previews fall outside a retry window. Tasks 3 and 4, `joins seconds-valued updates` and `keeps a verified latency`; Task 7, `backfills previews for old activity`.
3. A new `xai` session changes a number the tracker already shows (Sessions list, Monitor stats, analytics). Task 1, `keeps legacy reads unchanged`.
4. The first sweep never finishes or starves live sessions: one oversized line, thousands of sessions, a live append during catch-up. Task 2 `skips an oversized record`; Task 8 `serves dirty live sessions first within the budget`.
5. Quota is skipped on a host that has the cache but no session root, or merges two accounts. Task 9 and Task 10.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/lib/telemetry/session-rows.ts` (create) | `ensureTelemetrySession`, `closeIdleTelemetrySessions`: truthful active/idle/completed `xai`/`google` session + agent rows, change-only writes. |
| `src/lib/telemetry/tail.ts` (create) | `readAppended`: bounded, no-follow read up to the last newline with oversized-record skipping. |
| `src/lib/telemetry/grok-calls.ts` (create) | Pure Grok parsers and row builders: `grokCallRows`, `parseGrokEvents`, `parseGrokUpdates`, `mapGrokTurns`. |
| `src/lib/telemetry/grok-ingest.ts` (create) | `mergeGrokStep`, `ingestGrokSession`, `pollGrokSessions`. |
| `src/lib/telemetry/grok-quota.ts` (create) | `recordGrokQuota`. |
| `src/lib/telemetry/grok-watcher.ts` (create) | `startGrokTelemetryWatcher`. |
| `src/lib/db.ts` (modify 484–526, 771–806, 886–904, 1399–1944) | Legacy reads skip `xai`/`google` unless a provider is passed. The `analytics_sessions` view stays hook-copy-only. |
| `src/lib/providers/grok-client.ts` (modify 7–45) | Also return the matched blob key (account discriminator). |
| `src/lib/monitor/grok-live.ts` (modify 100) | Export `sessionRoot`. |
| `src/instrumentation.ts` (modify 9–21) | Start the watcher. |
| Tests | `src/lib/telemetry/__tests__/{session-rows,tail,grok-calls,grok-ingest,grok-quota,grok-watcher,grok-sync}.test.ts` |

---

### Task 1: Truthful session rows with legacy reads unchanged
**Files:** Create `src/lib/telemetry/session-rows.ts`, `src/lib/telemetry/__tests__/session-rows.test.ts`. Modify `src/lib/db.ts` (`listAgents` 484–526, `listSessions` 771–806, `getMonitorStats` 886–904, `getAnalyticsDb()` helpers 1399–1944). Do not edit the `analytics_sessions` view body (1366–1371).
**Interfaces:** Consumes `createSession`, `createAgent`, `getSession`, `getAgent`, `updateSession`, `updateAgent` (`src/lib/db.ts:345-480`), `setAgentFields` (plan 1). Produces:
```ts
export const TELEMETRY_LIVE_WINDOW_MS = 300_000;
export interface TelemetrySessionInput { provider: "xai" | "google"; sessionId: string; project: string; cwd: string;
  entrypoint: string; startedAt: number; lastActivityAt: number; description: string;
  agentState: "working" | "idle" | "completed"; model?: string | null; metadata?: Record<string, unknown> }
export function ensureTelemetrySession(input: TelemetrySessionInput, machine?: MachineCtx): void
export function closeIdleTelemetrySessions(nowMs: number): number
```
Legacy scoping: `listSessions`, `listAgents` and `getMonitorStats` gain `AND provider NOT IN ('xai','google')` when no provider is requested; an explicit provider returns its rows. Do not bake that predicate into the unparameterized `analytics_sessions` temp view: it keeps excluding only local Grok hook copies (`machine_id <> 'local' OR provider <> 'anthropic' OR id NOT IN (SELECT id FROM analytics_grok_ids)`). Apply the default `xai`/`google` exclusion inside the `getAnalyticsDb()` helpers only when no provider is passed.
- [ ] **Step 1: Write the failing test** — `keeps legacy reads unchanged` and `tracks the lifecycle`. The test is `async` and imports `NextRequest` from `next/server`. Seed one anthropic session+agent in range, then:
```ts
ensureTelemetrySession({ provider: "xai", sessionId: "grok:g1", project: "demo", cwd: "/work/demo", entrypoint: "cli", startedAt: 1_000,
  lastActivityAt: NOW - 10_000, description: "demo (Grok)", agentState: "working", model: "grok-4.7-build", metadata: { announced_skill_names: ["a"] } });
expect(getSession("grok:g1", "local")).toMatchObject({ provider: "xai", status: "active", ended_at: NOW - 10_000 });
expect(getAgent("grok:g1", "local")).toMatchObject({ type: "main", status: "working", model: "grok-4.7-build" });
// legacy reads: totals identical to the anthropic-only state
expect(listSessions(50).map(r => r.provider)).toEqual(["anthropic"]);
expect(listSessions(50, "xai")).toHaveLength(1);
expect(getMonitorStats()).toMatchObject({ total_sessions: 1, active_sessions: 1, total_agents: 1 });
expect(getMonitorStats("xai")).toMatchObject({ total_sessions: 1, working_agents: 1 });
expect(listAgents({ current: true }).map(a => a.id)).not.toContain("grok:g1");
expect(listAgents({ current: true, provider: "xai" }).map(a => a.id)).toEqual(["grok:g1"]);   // plan 6's live tree can still ask
expect(getAnalyticsOverview(0, 1e13).session_count).toBe(1);
// GET /api/analytics/overview?provider=xai counts the Grok session (started_at 1_000, ended_at NOW-10_000).
// `to` is the decimal form of 1e13: the route uses parseInt, which reads "1e13" as 1. Plan 1's readProvider already accepts xai.
const xaiOverview = await (await import("@/app/api/analytics/overview/route")).GET(
  new NextRequest("http://localhost/api/analytics/overview?from=0&to=10000000000000&provider=xai"));
expect(xaiOverview.status).toBe(200);
expect(await xaiOverview.json()).toEqual({ success: true, data: {
  total_cost: 0, cost_change_pct: 0, session_count: 1, avg_session_duration_ms: NOW - 11_000,
  total_input_tokens: 0, total_output_tokens: 0, top_model: "N/A", top_model_pct: 0,
  tool_call_count: 0, tool_success_rate: 100 } });
// idle → completed by the sweep; unchanged calls write nothing; metadata merge keeps foreign keys
expect(closeIdleTelemetrySessions(NOW + TELEMETRY_LIVE_WINDOW_MS)).toBe(1);
expect(getSession("grok:g1", "local")!.status).toBe("completed"); expect(getAgent("grok:g1","local")!.status).toBe("completed");
const seq = () => d.prepare("SELECT sync_seq FROM sessions WHERE id='grok:g1'").pluck().get();
const before = seq(); ensureTelemetrySession({ ...completedInput }); expect(seq()).toBe(before);
d.prepare("UPDATE sessions SET metadata=? WHERE id='grok:g1'").run(JSON.stringify({ launch: { host: "h" } }));
ensureTelemetrySession({ ...input, metadata: { announced_skill_names: ["a", "b"] } });
expect(JSON.parse(getSession("grok:g1","local")!.metadata!)).toEqual({ launch: { host: "h" }, announced_skill_names: ["a", "b"] });
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/session-rows.test.ts` → module not found.
- [ ] **Step 3: Implement** — `ensureTelemetrySession`: create via `createSession`/`createAgent` (`INSERT OR IGNORE`) with `started_at` = `startedAt`; on an existing row write only differences: `status` (`agentState !== 'completed'` ⇒ session `active`), `ended_at` = `lastActivityAt` (never lowered), agent `status`, `model` via `setAgentFields`, shallow metadata merge written only when the serialized result differs. `closeIdleTelemetrySessions`: for `provider IN ('xai','google')`, `status = 'active'` and `COALESCE(ended_at, started_at) < nowMs − TELEMETRY_LIVE_WINDOW_MS`, set session and its working/idle agents `completed` in one transaction; return the count. Then the `db.ts` edits. Leave `CREATE TEMP VIEW analytics_sessions` and `analytics_events` unchanged (hook copies only). Do not change shared `pSql`: `getMonitorStats` calls `pSql("a.", undefined, machineId)` and `agents` has no `provider` column. In `getAnalyticsOverview`, `getAnalyticsTrends`, `getSessionAnalytics`, `getToolAnalytics`, `getFileAnalytics`, `getModelAnalytics` and `getUsageInsights`, append ` AND ${prefix}provider NOT IN ('xai','google')` immediately after each existing `pSql` fragment, using that fragment's prefix, only when `provider` is omitted; when `provider` is passed keep only `pSql`'s `AND ${prefix}provider = ?`. Do not add the clause to the `daily_usage` query (no provider column). `providerCostRows`, `readDbSessionSource` and `dbProviderMetrics` already require a provider and stay equality filters, so an explicit `xai` still sees Grok rows.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/session-rows.test.ts src/lib/__tests__/analytics-queries.test.ts src/lib/__tests__/db-session-source.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/session-rows.ts src/lib/telemetry/__tests__/session-rows.test.ts src/lib/db.ts` and `git commit -m "feat(telemetry): lifecycle-true xai/google sessions, legacy reads unchanged"`.

### Task 2: Bounded appended-bytes reader
**Files:** Create `src/lib/telemetry/tail.ts`, `src/lib/telemetry/__tests__/tail.test.ts`. Pattern: `src/lib/providers/codex-ingest.ts:43-62`; open flags as `src/lib/monitor/grok-live.ts:22-24`.
**Interfaces:** Produces
```ts
export interface Appended { text: string; consumed: number; size: number; mtimeMs: number; reset: boolean; skipped: boolean }
export function readAppended(path: string, fromByte: number, opts?: { maxBytes?: number; skipPartial?: boolean }): Appended
```
`consumed` is the new cursor. Opens `O_RDONLY|O_NONBLOCK|O_NOFOLLOW`, regular files only, never returns a partial last line. `reset: true` (and reads from 0) when `size < fromByte`. When `maxBytes` (default 2 MiB) is filled with no newline the record is oversized: return `text: ""`, `skipped: true`, `consumed` = end of the slice; the caller stores `skipPartial: true` and the next call drops bytes through the first `\n` before returning text.
- [ ] **Step 1: Write the failing test** — `skips an oversized record and resumes at the next line`, `stops before a half-written line`, `resets when the file shrinks`:
```ts
writeFileSync(f, "a\n" + "x".repeat(100) + "\nb\n");
const first = readAppended(f, 0, { maxBytes: 10 });          // "a\n" fits; the 100-char line does not
expect(first).toMatchObject({ text: "a\n", consumed: 2, skipped: false });
const second = readAppended(f, 2, { maxBytes: 10 });          // slice has no newline
expect(second).toMatchObject({ text: "", skipped: true, consumed: 12 });
expect(readAppended(f, 12, { maxBytes: 10, skipPartial: true }).text).toBe("b\n");   // drops the rest of the long line
appendFileSync(f, '{"half'); expect(readAppended(f, 14).consumed).toBe(14);
writeFileSync(f, "z\n"); expect(readAppended(f, 14)).toMatchObject({ reset: true, text: "z\n", consumed: 2 });
symlinkSync(f, link); expect(() => readAppended(link, 0)).toThrow();
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/tail.test.ts`.
- [ ] **Step 3: Implement `readAppended`** — as specified; a slice that ends exactly on a newline is complete.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/tail.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/tail.ts src/lib/telemetry/__tests__/tail.test.ts` and `git commit -m "feat(telemetry): bounded appended-bytes reader"`.

### Task 3: Per-turn call rows from `usage.json`
**Files:** Create `src/lib/telemetry/grok-calls.ts`, `src/lib/telemetry/__tests__/grok-calls.test.ts`. Reference: `src/lib/analytics/grok-sessions.ts:149-201` (validation, fresh input).
**Interfaces:** Consumes `ModelCallRow`, `RowOrigin`, `toPreview`. Produces:
```ts
export interface GrokCtx { rawId: string; sessionId: string; agentId: string }      // sessionId = agentId = `grok:${rawId}`
export interface GrokApiRow { at: number; input: number; output: number; cached: number; created: number; reasoning: number; apiDurationMs: number;
  reply: { text: string; bytes: number; offset: number; line: number } | null }
export interface GrokUsageTurn { number: number; endedAt: number; model: string; /* + the six token fields */ }
export function grokCtx(rawId: string): GrokCtx
export function readUsageTurns(usage: unknown): GrokUsageTurn[]
export function grokCallRows(turns: GrokUsageTurn[], ctx: GrokCtx, api: GrokApiRow[], eventTurnByUsage: Map<number, number>,
  opts: { path: string; now: number; origin: (endedAt: number) => RowOrigin }, stored?: Map<string, { latency_ms: number | null; latency_source: string | null }>): ModelCallRow[]
```
- [ ] **Step 1: Write the failing test** — `maps usage.json turns to one call per turn`, `joins seconds-valued updates`, `keeps a verified latency`. Synthetic turns: #1 `endedAt "2026-12-10T10:00:30.250000+00:00"`, tokens 1000/100/cached 400/created 0/reasoning 60, `modelUsage` one key `grok-4.7-build`; #2 `modelUsage` two keys (`grok-4.7-build`, `grok-4.7-fast`); #3 empty `modelUsage` and no valid `primaryModelId`; #4 missing `endedAt`.
```ts
const api = parseGrokUpdates(JSON.stringify({ timestamp: 1796904030 /* seconds */, params: { update: { sessionUpdate: "turn_completed",
  usage: { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 400, cacheCreationTokens: 0, reasoningTokens: 60, apiDurationMs: 8200 } } } }) + "\n", …).api;
const rows = grokCallRows(readUsageTurns(usage), grokCtx("g1"), api, new Map([[1, 0]]), { path: "proj/g1/usage.json", now: NOW, origin: () => "live" });
expect(rows.map(r => r.call_id)).toEqual(["grok:g1:turn:0", "grok:g1:turn:u2", "grok:g1:turn:u3"]);   // one per turn, counted once; unmapped turns use the u-form
expect(rows[0]).toMatchObject({ provider: "xai", session_id: "grok:g1", agent_id: "grok:g1", turn_id: "grok:g1:turn:0", granularity: "turn",
  model: "grok-4.7-build", ended_at: Date.parse("2026-12-10T10:00:30.250Z"), input_tokens: 600, output_tokens: 100, cache_read_tokens: 400,
  cache_write_tokens: 0, reasoning_tokens: 60, request_count: 3, model_usage: null, usage_quality: "exact", latency_ms: 8200, latency_source: "turn_api_duration", started_at: null });
expect(rows[1]).toMatchObject({ model: "mixed:grok-4.7-build+grok-4.7-fast", turn_id: null, latency_ms: null });
expect(JSON.parse(rows[1].model_usage!)).toEqual({ "grok-4.7-build": { input: 30, output: 3, cache_read: 0, cache_write: 0, reasoning: 0 }, "grok-4.7-fast": { input: 20, output: 2, cache_read: 0, cache_write: 0, reasoning: 0 } });
expect(rows[1].input_tokens).toBe(50);                      // sum of the split, counted once
expect(rows[2]).toMatchObject({ model: "unsplit", model_usage: null });
// a one-to-many rewrite (usage.json turn 2 later gains a second model) updates the same call id in place
// a duplicate tuple inside the window (two candidate usage turns) → no latency; a cached > input turn is skipped
// previous verified latency survives when the update is no longer in `api`
expect(grokCallRows(turns, ctx, [], map, opts, new Map([["grok:g1:turn:0", { latency_ms: 8200, latency_source: "turn_api_duration" }]]))[0].latency_ms).toBe(8200);
```
(`turn_id`/`call_id` come from `eventTurnByUsage`; unmapped turns get `…:turn:u${n}` and a null `turn_id`.)
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/grok-calls.test.ts -t "maps usage.json"`.
- [ ] **Step 3: Implement `grokCtx`, `readUsageTurns`, `grokCallRows`** — Validation as `readTurns` (non-negative safe integers, model regex `/^[A-Za-z0-9][A-Za-z0-9 ._:/()+-]{0,63}$/`, bad turn skipped). An `api` row joins a usage turn when all six token fields are equal, `|at − endedAt| ≤ 5000`, and it is the only such row for that turn **and** the turn is the only such turn for that row; otherwise no latency. `preview` and `source_ref` come from the joined `api.reply` (`toPreview(text)`, only when `endedAt ≥ now − 30 d`; `source_ref` points at `updates.jsonl`), else null and `usage.json` line 0. Latency/preview fall back to `stored` when unjoined.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/grok-calls.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/grok-calls.ts src/lib/telemetry/__tests__/grok-calls.test.ts` and `git commit -m "feat(telemetry): Grok per-turn call rows"`.

### Task 4: ID-keyed tool records and replies from `updates.jsonl`
**Files:** Modify `src/lib/telemetry/grok-calls.ts`; test `src/lib/telemetry/__tests__/grok-calls.test.ts`. Shapes measured on this Mac: `tool_call` `{toolCallId, title, rawInput, _meta["x.ai/tool"]:{name, namespace, kind}}`; `tool_call_update` `{toolCallId, status?: "completed", rawOutput?, rawInput?, content?}`; `agent_message_chunk` `{content:{type,text}}`; `turn_completed` `{usage:{…, apiDurationMs}}`; all under `params.update` with top-level `timestamp` (seconds) and `timestamp_us`.
**Interfaces:** Produces
```ts
export type StepPatch = Partial<ToolStepRow> & { step_id: string };
export interface GrokUpdateState { reply: { text: string; bytes: number; offset: number; line: number } | null }
export const EMPTY_UPDATE_STATE: GrokUpdateState
export function parseGrokUpdates(text: string, at: { offset: number; line: number }, state: GrokUpdateState, ctx: GrokCtx,
  opts: { path: string; now: number }): { steps: StepPatch[]; api: GrokApiRow[]; state: GrokUpdateState }
```
- [ ] **Step 1: Write the failing test** — `keys steps by tool id and assembles replies per turn`. Synthetic lines: `agent_message_chunk` ×2 (text pieces `"Done. "`, `"All set sk-ant-`+X×48`"`), `tool_call` `t1` (`rawInput {path:"/a"}`, meta name `read_file`), `tool_call_update` `t1` (`status:"completed"`, `rawOutput {content:"AAA"}`), `tool_call` `t2` (`run_command`, never completed), `turn_completed` (usage tuple), then a chunk for the next turn and a cancelled `turn_completed` whose tuple matches no usage turn.
```ts
const r = parseGrokUpdates(text, { offset: 0, line: 1 }, EMPTY_UPDATE_STATE, ctx, opts);
expect(r.steps.find(s => s.step_id === "t1")).toMatchObject({ provider: "xai", session_id: "grok:g1", agent_id: "grok:g1", tool_name: "read_file",
  started_at: T1_MS, outcome: "ok", input_preview: '{"path":"/a"}', input_bytes: 13, result_preview: '{"content":"AAA"}',
  source_ref: JSON.stringify({ path: "proj/g1/updates.jsonl", offset: offsetOfToolCallLine, line: 3 }) });
expect(r.steps.find(s => s.step_id === "t2")).toMatchObject({ outcome: "running", ended_at: null, result_preview: null });
expect(r.api[0]).toMatchObject({ at: TURN_MS, apiDurationMs: 8200, reply: { text: "Done. All set [REDACTED]" , bytes: expect.any(Number) } });
expect(r.api[0].reply!.offset).toBe(offsetOfFirstChunk);                         // text-bearing source reference
// chunked: same result when split mid-turn; a reply buffer is capped (8,000 chars) and masked before the 2,000 cut
// two overlapping same-name tools (ids a, b) completed in reverse order keep their own input/output (no time pairing)
// a tool completed in a later chunk than its start patches only result fields
// day-old activity (ts older than 30 days) keeps ids and outcomes but no previews
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/grok-calls.test.ts -t "keys steps by tool id"`.
- [ ] **Step 3: Implement `parseGrokUpdates`** — Skip lines without `"toolCallId"`, `"agent_message_chunk"` or `"turn_completed"`; ms from `timestamp_us/1000` else seconds×1000. `tool_call`/`tool_call_update` with `rawInput` set `started_at` (first sight), `tool_name` (`_meta["x.ai/tool"].name`, safe-name regex else `"other"`), `mcp_server` (`namespace` when it is not a built-in: only when the name starts with `mcp__`), `input_preview/bytes` via `toPreview(rawInput)`; `status:"completed"` sets `outcome: "ok"` (provisional; the events log may later say `error`), `ended_at`, `result_preview/bytes` via `toPreview(rawOutput)`. `agent_message_chunk` text accumulates in `state.reply` (raw ≤ 8,000 characters, `bytes` counts all text, `offset/line` of the first chunk). `turn_completed` emits a `GrokApiRow` carrying the buffer and clears it. Previews only when the activity is within 30 days of `opts.now`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/grok-calls.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/grok-calls.ts src/lib/telemetry/__tests__/grok-calls.test.ts` and `git commit -m "feat(telemetry): Grok tool records and replies from the update stream"`.

### Task 5: Turns, outcomes and durations from `events.jsonl`
**Files:** Modify `src/lib/telemetry/grok-calls.ts`; test `src/lib/telemetry/__tests__/grok-calls.test.ts`. Reference: `src/lib/analytics/grok-sessions.ts:211-244`.
**Interfaces:** Produces
```ts
export interface GrokEventState { open: { n: number; at: number; ttft: number | null; model: string | null } | null; ends: Record<string, number> }   // ends: eventTurn → end ms, last 500
export const EMPTY_EVENT_STATE: GrokEventState
export function parseGrokEvents(text: string, at: { offset: number; line: number }, state: GrokEventState, ctx: GrokCtx,
  opts: { path: string; now: number }): { steps: StepPatch[]; turns: TurnRow[]; state: GrokEventState }
```
- [ ] **Step 1: Write the failing test** — `emits a running turn, then completes it across chunks`. Events: `turn_started{turn_number:0,model_id}` 10:00:00.000, `first_token` 10:00:02, `tool_started{read_file}`, `tool_completed{tool_name:"read_file",tool_call_id:"t1",outcome:"success",duration_ms:400}` 10:00:05.400, `tool_completed{run_command,"t2",error,3000}` 10:00:09, a replayed `t1` completion, `turn_ended{outcome:"completed"}` 10:00:30.
```ts
const a = parseGrokEvents(firstChunk /* through t2 */, { offset: 0, line: 1 }, EMPTY_EVENT_STATE, ctx, opts);
expect(a.turns).toEqual([expect.objectContaining({ turn_id: "grok:g1:turn:0", started_at: T0, ended_at: null, outcome: "running", ttft_ms: 2_000 })]);
expect(a.steps).toEqual([expect.objectContaining({ step_id: "t1", turn_id: "grok:g1:turn:0", ended_at: T0 + 5_400, duration_ms: 400, duration_source: "native", outcome: "ok" }),
                         expect.objectContaining({ step_id: "t2", outcome: "error" })]);
const b = parseGrokEvents(secondChunk, { offset: a.consumedBytes, line: n }, a.state, ctx, opts);
expect(b.turns).toEqual([expect.objectContaining({ turn_id: "grok:g1:turn:0", ended_at: T0 + 30_000, duration_ms: 30_000, outcome: "completed" })]);
expect(b.state).toMatchObject({ open: null, ends: { "0": T0 + 30_000 } });
```
The replayed completion appears as a patch again (`t1`) — de-duplication is the store's job (identical patch ⇒ `upsertToolStep` returns false). `cancelled` → `aborted`, `error` → `error`; a step outside any turn has `turn_id: null`; an unfinished `tool_started` yields no patch; malformed lines are skipped; ids in patches carry no previews (the update stream owns them).
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/grok-calls.test.ts -t "emits a running turn"`.
- [ ] **Step 3: Implement `parseGrokEvents`** — Patch fields: `tool_name`, `ended_at` = event `ts`, `duration_ms`, `duration_source: "native"`, `started_at = ended_at − duration_ms` (only when the patch has no earlier start), `outcome`, `turn_id` (open turn at completion). Turn rows on `turn_started` (`running`) and `turn_ended`; `ttft_ms` = first `first_token` after the start; record `ends[n]`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/grok-calls.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/grok-calls.ts src/lib/telemetry/__tests__/grok-calls.test.ts` and `git commit -m "feat(telemetry): Grok turns and tool outcomes from events"`.

### Task 6: Merge step patches and map turns by end time
**Files:** Create `src/lib/telemetry/grok-ingest.ts`, `src/lib/telemetry/__tests__/grok-ingest.test.ts`. Modify `src/lib/telemetry/grok-calls.ts` (`mapGrokTurns`).
**Interfaces:** Consumes `upsertToolStep` (plan 1). Produces:
```ts
export function mapGrokTurns(usage: { number: number; endedAt: number }[], ends: Record<string, number>): Map<number, number>   // usage turn number → event turn number
export function mergeGrokStep(patch: StepPatch, ctx: GrokCtx, now: number, origin: RowOrigin): boolean
export function linkGrokSteps(ctx: GrokCtx, map: Map<number, number>, now: number): number
```
`mapGrokTurns` pairs a usage turn with an event turn when their ends differ by ≤ 5000 ms and each is the other's only candidate. `mergeGrokStep` reads the stored row (raw SQL by `machine_id='local'`, provider, step id), applies the patch (a defined patch value overrides; `outcome 'error'|'cancelled'` from events overrides a provisional `ok`; an `ok` never overrides `error`), fills the contract defaults and calls `upsertToolStep`. `linkGrokSteps` sets `call_id = ${sessionId}:turn:${eventN}` (that turn's call row) on steps whose `turn_id` is the mapped event turn.
- [ ] **Step 1: Write the failing test** — `maps turns by end time, not by offset`, `merges the halves of a step in either order`:
```ts
// observed shape: events 0,1,2,3 ended at E0..E3; usage turns 1,2,3,6 ended at ≈E0,E1,E2,E3 (+0.1–2 s); event 4 (cancelled) has no usage turn
expect([...mapGrokTurns(usageTurns, ends)]).toEqual([[1, 0], [2, 1], [3, 2], [6, 3]]);
expect(mapGrokTurns([{ number: 1, endedAt: 1000 }, { number: 2, endedAt: 2000 }], { "0": 1500 }).size).toBe(0);   // ambiguous
// merge: update-stream half first, then the events half → one row with both previews, duration and turn_id
mergeGrokStep({ step_id: "t1", input_preview: "{}", started_at: 5, outcome: "running" }, ctx, NOW, "live");
mergeGrokStep({ step_id: "t1", ended_at: 9, duration_ms: 4, outcome: "error", turn_id: "grok:g1:turn:3" }, ctx, NOW, "live");
expect(step("t1")).toMatchObject({ input_preview: "{}", outcome: "error", duration_ms: 4, turn_id: "grok:g1:turn:3", tool_name: "other" });
mergeGrokStep({ step_id: "t1", outcome: "ok" }, …); expect(step("t1").outcome).toBe("error");        // provisional ok never wins
expect(mergeGrokStep(samePatchAgain, …)).toBe(false);                                                 // no sync churn
expect(linkGrokSteps(ctx, new Map([[6, 3]]), NOW)).toBe(1); expect(step("t1").call_id).toBe("grok:g1:turn:3");
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/grok-ingest.test.ts -t "maps turns by end time"`.
- [ ] **Step 3: Implement the three functions** — as specified; `linkGrokSteps` returns the number of steps written.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/grok-ingest.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/grok-ingest.ts src/lib/telemetry/grok-calls.ts src/lib/telemetry/__tests__/grok-ingest.test.ts` and `git commit -m "feat(telemetry): merge Grok step halves and map turns by end time"`.

### Task 7: Ingest one session with persisted cursors
**Files:** Modify `src/lib/telemetry/grok-ingest.ts`; test `src/lib/telemetry/__tests__/grok-ingest.test.ts`. Consumes Tasks 1–6, `readAppended`, `getFileIngest/upsertFileIngest`, `upsertModelCall`, `upsertTurn`.
**Interfaces:** Produces
```ts
export interface GrokSessionDir { root: string; project: string; session: string }
export interface IngestCounts { calls: number; steps: number; turns: number }
export function ingestGrokSession(dir: GrokSessionDir, opts: { now: number; maxBytes?: number }): IngestCounts & { done: boolean }
```
`done: false` means a file still has unread bytes (the poller keeps the session dirty). Cursors (`file_ingest`, provider `xai`, relative paths `<project>/<session>/{events,updates}.jsonl` and `…/usage.json`); `state` JSON holds `GrokEventState`/`GrokUpdateState`, `skipPartial`, and **`hw`** (the file size when first seen): rows built from bytes before `hw` are `origin 'backfill'`, later ones `'live'`; usage-turn rows are `'backfill'` when `endedAt ≤ firstSeenAt` of the usage cursor.
- [ ] **Step 1: Write the failing test** — `ingests a session once, resumes, and backfills previews for old activity`. Temp `GROK_SESSIONS_DIR/proj%2Fdemo/g1/` with `summary.json` (`{info:{cwd:"/work/demo"},session_kind:"headless",created_at:…}`), `usage.json`, `events.jsonl`, `updates.jsonl`, `announcement_state.json` `{announced_skill_names:["a","b"]}` built from the Task 3–5 fixtures.
```ts
expect(ingestGrokSession(dir, { now: NOW })).toEqual({ calls: 1, steps: 2, turns: 1, done: true });
expect(ingestGrokSession(dir, { now: NOW })).toEqual({ calls: 0, steps: 0, turns: 0, done: true });
expect(listSessionCalls("grok:g1")[0]).toMatchObject({ turn_id: "grok:g1:turn:0", latency_ms: 8200, preview: "Done. All set [REDACTED]", input_tokens: 600 });
expect(steps()).toEqual([expect.objectContaining({ step_id: "t1", call_id: "grok:g1:turn:0", input_preview: '{"path":"/a"}', outcome: "ok", origin: "backfill" }), …]);
expect(getSession("grok:g1","local")).toMatchObject({ provider: "xai", project: "demo", cwd: "/work/demo", entrypoint: "headless" });
expect(JSON.parse(getSession("grok:g1","local")!.metadata!).announced_skill_names).toEqual(["a","b"]);
expect(getAgent("grok:g1","local")!.model).toBe("grok-4.7-build");
appendFileSync(events, completedLine("t3")); expect(ingestGrokSession(dir, { now: NOW + 1 }).steps).toBe(1);
expect(step("t3").origin).toBe("live");                                           // bytes past the first-seen high-water mark
// day-old backfill: events from 20 days ago still get previews; 40 days ago get ids/outcomes only
// a tool seen in updates first (running), completed in events two ticks later, with other tools between
// half-written last line left alone; shrink → reset, rows unchanged; maxBytes small → done:false until caught up, same rows as one pass
// a session with an active turn → agent 'working'; an idle one inside 5 min → 'idle'; older → 'completed'
expect(d.prepare("SELECT COUNT(*) FROM token_usage WHERE provider='xai'").pluck().get()).toBe(0);
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/grok-ingest.test.ts -t "ingests a session once"`.
- [ ] **Step 3: Implement `ingestGrokSession`** — Order: events chunk → `parseGrokEvents` → merge step patches + `upsertTurn`; updates chunk → `parseGrokUpdates` → merge step patches, append `api` rows to `file_ingest.state.api` (last 500); `usage.json` re-read whole when its size/mtime cursor changed or new `api` rows arrived → `mapGrokTurns` (from `ends`) → `grokCallRows` (with `stored` latencies read from the existing call rows) → upsert → `linkGrokSteps` → `ensureTelemetrySession` (`startedAt` = summary `created_at` ‖ first event ‖ first turn; `lastActivityAt` = max of file times and row times; `agentState` = `working` when an open turn or running step exists, else `idle` while within `TELEMETRY_LIVE_WINDOW_MS`, else `completed`; `cwd` = summary `info.cwd` else `decodeURIComponent(project)`, `project` = its basename; skills from `announcement_state.json`). Persist a cursor only after its rows are upserted; on `skipped` set `skipPartial`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/grok-ingest.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/grok-ingest.ts src/lib/telemetry/__tests__/grok-ingest.test.ts` and `git commit -m "feat(telemetry): ingest Grok sessions with persisted cursors"`.

### Task 8: Budgeted poller and parity with the snapshot reader
**Files:** Modify `src/lib/telemetry/grok-ingest.ts`, `src/lib/monitor/grok-live.ts:100` (`export const sessionRoot`); test `src/lib/telemetry/__tests__/grok-ingest.test.ts`. Reuse the fixture `src/lib/__tests__/fixtures/grok-session-source-fixture.ts`.
**Interfaces:** Produces
```ts
export function pollGrokSessions(opts: { now: number; budgetMs?: number; maxBytes?: number }): { sessions: number; pending: number } & IngestCounts
```
Enumerate every `<root>/<project>/<session>/` (symlinks skipped, hard cap 50,000), mark a session **dirty** when any of its three files' `(size, mtime)` differs from its cursor (or it has none), process dirty sessions newest-mtime first until `budgetMs` (default 250) is spent, and report `pending` = dirty sessions left. A session that returns `done: false` stays dirty. One failing session is logged `[grok-telemetry]` and skipped.
- [ ] **Step 1: Write the failing test** — `matches the snapshot reader for the same fixture files` and `serves dirty live sessions first within the budget`:
```ts
writeGrokSessionSourceFixture(root, (day, hour) => Date.UTC(2026, 10, day, hour));
const scan = scanGrokInputs(loadGrokSessions()!, { from: 0, to: 8.64e15 });
while (pollGrokSessions({ now: NOW }).pending > 0) {}
for (const m of scan.models) expect(sumByModel(m.model))        // mixed turns: per-model sums come from model_usage.toEqual({ i: m.input, o: m.output, r: m.cacheRead, w: m.cacheWrite });
expect(sumAll()).toEqual({ i: scan.activity.inputTokens, o: scan.activity.outputTokens });
expect(d.prepare("SELECT COUNT(*) FROM model_calls WHERE provider='xai'").pluck().get()).toBe(turnsInFixture);         // one call per turn, counted once
for (const t of scan.tools.filter(t => t.success !== null)) expect([n(t.name,"ok"), n(t.name,"error")]).toEqual([t.success, t.failed]);
expect(d.prepare("SELECT COUNT(*) FROM sessions WHERE provider='xai'").pluck().get()).toBe(3);
expect(d.prepare("SELECT SUM(request_count) FROM model_calls WHERE provider='xai'").pluck().get()).toBe(scan.models.reduce((n, m) => n + (m.calls ?? 0), 0));   // provider-reported inner calls
// budget: 400 sessions, budgetMs tiny → pending > 0, and a session whose events.jsonl was appended this second is processed in the first call
// past 5,000 directories every session is eventually visited; an oversized line followed by a valid line still yields the valid step; a live append during catch-up lands as origin 'live'
```
Parity covers per-model tokens (single-model rows by column, mixed rows through `model_usage`), the summed `request_count` against the reader's per-model `calls`, one call per turn, and tool outcomes.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/grok-ingest.test.ts -t "matches the snapshot reader"`.
- [ ] **Step 3: Implement `pollGrokSessions`** — as specified; `sessionRoot` exported from `grok-live.ts`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/grok-ingest.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/grok-ingest.ts src/lib/monitor/grok-live.ts src/lib/telemetry/__tests__/grok-ingest.test.ts` and `git commit -m "feat(telemetry): budgeted Grok poller with snapshot parity"`.

### Task 9: Grok weekly quota samples
**Files:** Create `src/lib/telemetry/grok-quota.ts`, `src/lib/telemetry/__tests__/grok-quota.test.ts`. Modify `src/lib/providers/grok-client.ts:7-45` so a new `readGrokUsageBlob(): { key: string; raw: unknown } | null` returns the chosen blob's decoded key and `readGrokUsageRaw` delegates to it.
**Interfaces:** Consumes `recordQuotaSample` (plan 1). Produces `export function recordGrokQuota(): boolean`. `account_key` = first 12 hex of SHA-256 of the decoded blob key, so two accounts never merge and one account keeps its series.
- [ ] **Step 1: Write the failing test** — `records the cache reading at its own time and separates accounts`. Use the encoder from `src/lib/providers/__tests__/grok-client.test.ts:8-22` and a key like `sand.client.slice.<acct>.slot.weekly-usage.cache`; no sessions root exists.
```ts
writeBlob("acctA", { readAtMs: R1, usage: { percentUsed: 12, nextResetMs: RESET } });
expect(recordGrokQuota()).toBe(true);
expect(rows()).toEqual([{ provider: "xai", account_key: hash("…acctA…weekly-usage.cache"), window_key: "grok:weekly", used_percent: 12, resets_at: RESET, observed_at: R1, source: "file" }]);
expect(recordGrokQuota()).toBe(false);                                                    // unchanged file
rewrite("acctA", { readAtMs: R1 + 60_000, percentUsed: 12 }); expect(recordGrokQuota()).toBe(false);   // new read, same value
rewrite("acctA", { readAtMs: R1 + 120_000, percentUsed: 15 }); expect(recordGrokQuota()).toBe(true);
writeBlob("acctB", newer mtime, percentUsed: 3); expect(recordGrokQuota()).toBe(true);   // other account → own series
expect(distinctAccountKeys()).toBe(2);
```
No cache directory → `false`, no throw.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/grok-quota.test.ts`.
- [ ] **Step 3: Implement `recordGrokQuota` and `readGrokUsageBlob`** — `percentUsed` clamped to 0–100, `nextResetMs` or null, no `heartbeatMs`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/grok-quota.test.ts src/lib/providers/__tests__/grok-client.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/grok-quota.ts src/lib/providers/grok-client.ts src/lib/telemetry/__tests__/grok-quota.test.ts` and `git commit -m "feat(telemetry): Grok weekly quota samples per account"`.

### Task 10: Watcher with independent quota and root discovery
**Files:** Create `src/lib/telemetry/grok-watcher.ts`, `src/lib/telemetry/__tests__/grok-watcher.test.ts`. Modify `src/instrumentation.ts:9-21`. Pattern: `src/lib/providers/codex-watcher.ts`.
**Interfaces:** Produces `export function startGrokTelemetryWatcher(opts?: { intervalMs?: number; quotaMs?: number }): () => void` (4000 ms and 60 000 ms; returns `stop`). Each tick: existence of `sessionRoot()` is checked **every tick**, `pollGrokSessions`, `closeIdleTelemetrySessions`; quota is timed separately and never depends on the root.
- [ ] **Step 1: Write the failing test** — `reads quota without a sessions root and discovers the root later` (fake timers):
```ts
const stop = startGrokTelemetryWatcher();                    // no GROK_SESSIONS_DIR contents, cache present
expect(quotaRows()).toBe(1); expect(pollSpy).not.toHaveBeenCalled();
createSessionDir(); vi.advanceTimersByTime(4_000); expect(pollSpy).toHaveBeenCalled();     // root appeared after startup
appendFileSync(events, completedLine("t9")); vi.advanceTimersByTime(4_000); expect(step("t9").origin).toBe("live");
vi.advanceTimersByTime(60_000); expect(quotaSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
pollSpy.mockImplementationOnce(() => { throw new Error("boom"); }); vi.advanceTimersByTime(4_000);
const n = pollSpy.mock.calls.length; vi.advanceTimersByTime(4_000); expect(pollSpy.mock.calls.length).toBe(n + 1);   // a throwing tick does not stop the timer
stop(); vi.advanceTimersByTime(20_000); expect(pollSpy.mock.calls.length).toBe(n + 1);
```
Idle sessions close after 5 minutes without writes (`closeIdleTelemetrySessions` is called each tick).
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/grok-watcher.test.ts`.
- [ ] **Step 3: Implement the watcher** — `unref()` timers, per-tick `try/catch` with `[grok-telemetry]` logging; register in `src/instrumentation.ts` after the Claude watcher.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/grok-watcher.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/grok-watcher.ts src/lib/telemetry/__tests__/grok-watcher.test.ts src/instrumentation.ts` and `git commit -m "feat(telemetry): Grok telemetry watcher"`.

### Task 11: Sync acceptance gate and full verification
**Files:** Create `src/lib/telemetry/__tests__/grok-sync.test.ts`. Consumes plan 1's `readOutboxPage`, `commitOutboxPage`, `applySyncBatch`, `validateSyncRow` and the exclusion at `src/lib/sync/outbox.ts:78-85`.
**Interfaces:** None new. This is an integration gate: a failing shared-stream assertion is a plan 1 defect and is routed there; a failure about `xai` ids is fixed here.
- [ ] **Step 1: Write the test** — `ships xai rows live and backfill, excludes the hook copy, and applies under a collector id`. Seed: a local `anthropic` hook-copy session `g1` (listed by `GROK_SESSIONS_DIR` so `grokHookSessionIds()` is `["g1"]`) **with** a call row, a step row and a turn row; run `pollGrokSessions` twice (first sweep `backfill`, later append `live`); write one Grok cache blob and call `recordGrokQuota()`.
```ts
const live = readOutboxPage(500, ["sessions", "agents", "model_calls", "tool_steps", "turns"]);
const hist = readOutboxPage(500, ["model_calls_backfill", "tool_steps_backfill", "turns_backfill"]);
expect(live.batch.sessions!.map(s => s.id)).toEqual(["grok:g1"]);                           // not "g1"
expect(live.batch.model_calls!.map(r => r.call_id)).toEqual([]);                            // only backfill calls so far
expect(hist.batch.model_calls!.map(r => r.call_id)).toEqual(["grok:g1:turn:0"]);
expect(hist.batch.tool_steps!.map(r => r.step_id).sort()).toEqual(["t1", "t2"]);
expect(live.batch.tool_steps!.map(r => r.step_id)).toEqual(["t3"]);
expect(outbox(["quota_samples"]).batch.quota_samples!.map(q => q.window_key)).toEqual(["grok:weekly"]);
expect([...live.batch.model_calls!, ...hist.batch.model_calls!].some(r => r.session_id === "g1")).toBe(false);
// apply under collector "edge", then replay: accepted once, listSessionCalls("grok:g1","edge") has the call, "local" copy untouched, replay writes nothing
```
- [ ] **Step 2: Run it** — `npx vitest run src/lib/telemetry/__tests__/grok-sync.test.ts`. It can pass on the first run if plan 1 is correct; if it fails, the failing assertion names the owner.
- [ ] **Step 3: Fix only what is owned here** — id prefixes (`grok:`), origin tagging, or the `agents` columns; anything else goes back to plan 1.
- [ ] **Step 4: Run everything** — `npx vitest run src/lib/telemetry/__tests__/grok-sync.test.ts`, then `npm test`, `npx tsc --noEmit`, `npm run lint`. All green.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/__tests__/grok-sync.test.ts` and `git commit -m "test(telemetry): Grok rows sync live and backfill, hook copies stay excluded"`.

---

## Self-review

- **Coverage.** Spec §2 Grok column: calls (Task 3), latency (3/4), steps with IDs, outcome, duration (4–6), previews and replies (4), turns (5), `announced_skill_names` (7), ids per contract, hook-scope interplay (Tasks 1, 11). §4 Grok quota (9, 10). §5 previews with 30-day gate (3, 4, 7). §7 DB provider and parity (8).
- **Left out on purpose:** hook-copy previews (the update stream supersedes them), `skill` per call (session-level only), Grok `token_usage` (part 2).
- **Step scan.** Every step names a file, signature and command; code blocks are tests and the matching rules the tests cannot determine.

## Contract changes

None requested. This plan builds against the contract's *Decisions from plan reviews* section (hashed Grok `account_key`, `mixed:<a+b>` rows with `model_usage`, `unsplit`, event-numbered Grok turn/call ids, legacy-read scoping, shared helpers in this plan) and the `request_count` / `model_usage` columns of `model_calls`.

## Review responses

- **1** Fixed in Tasks 3–4: seconds/µs normalization, six-field tuple with reasoning, unique both ways, carry-over of a stored latency; seconds-valued test.
- **2** Fixed in Tasks 5–6: `mapGrokTurns` by end time with persisted `ends`; steps get `call_id` via `linkGrokSteps`; observed offset-3 test.
- **3** Fixed with the contract's new columns: one stable id per turn (`…:turn:${eventN}`, `u`-form when unmapped), no suffix ids, mixed turns → `mixed:a+b` with `model_usage` (priced per model), missing split → `unsplit` (unpriced), `request_count = modelCalls`, totals counted once; parity covers per-model tokens, summed `request_count` and in-place rewrites.
- **4** Fixed in Tasks 4–7: ID-keyed steps from `updates.jsonl` (`rawInput`, `rawOutput`, running state, text-bearing `source_ref`), reply previews per matched turn, original byte sizes from the raw values. Hook-copy previews are dropped because every completed ID on this Mac matched the update stream; the hook copies stay excluded from sync and analytics.
- **9** Fixed in Task 1: truthful `active`/`working`/`idle`/`completed` lifecycle with an idle sweep; legacy reads scoped at their query boundaries with an explicit-provider opt-in; the live-tree predicate still sees active `xai` rows when asked.
- **10** Fixed in Tasks 2, 7, 8: per-file `hw` high-water mark decides origin, dirty-first time-budgeted polling with a 50,000 directory ceiling, oversized records skipped to the next newline.
- **15 (Grok)** Fixed in Tasks 9–10: quota runs without a sessions root, the root is re-checked each tick, the test key ends in `.weekly-usage.cache`, accounts get distinct keys. The Antigravity fixture part belongs to 04b.
- **16** Fixed in Task 5: the parser emits a `running` turn row then the completed row at the same id; duplicate completions are removed by the store (`upsertToolStep` returns false), asserted in Task 6.
- **18 (Grok)** Task 11 seeds a hook-copy session with telemetry rows, both origins, quota, applies under a collector id and replays. It remains a gate: a shared-stream failure belongs to plan 1.
