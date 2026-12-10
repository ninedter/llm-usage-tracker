# Per-call telemetry: shared contract for the six plans

**Spec:** `docs/superpowers/specs/2026-12-10-per-call-telemetry-design.md` (approved 2026-12-10). Research: `docs/superpowers/research/2026-12-10-per-call/`.

Every plan in this set builds against the names below. A plan may add private helpers, but it never renames, re-types or redefines anything in this file. If a plan needs a change here, it says so in its own "Contract changes requested" section instead of diverging.

## Plan map

| # | File | Scope | Depends on |
|---|---|---|---|
| 1 | `2026-12-10-per-call-01-foundation.md` | Schema, types, db functions, sync streams, redaction, preview expiry, provider widening | — |
| 2 | `2026-12-10-per-call-02-claude.md` | Claude transcript → calls/steps/turns; incremental watcher; hook `tool_use_id` + `transcript_path` nudge; deterministic subagent ids; `token_usage` derived from calls; recompute fixes | 1 |
| 3 | `2026-12-10-per-call-03-codex.md` | Codex rollout → calls/steps/turns; `token_usage_record` with `token_count` fallback; inherited-prefix exclusion; guardian classification; Codex `rate_limits` → quota samples | 1 |
| 4a | `2026-12-10-per-call-04a-grok.md` | Grok as DB provider: sessions/agents, per-turn calls, ID-keyed steps and reply previews from `updates.jsonl`, weekly quota samples | 1 |
| 4b | `2026-12-10-per-call-04b-antigravity.md` | Antigravity as DB provider: host-collector per-call export (masked previews, reply text, invocation turns), TS reader, hook merge, `invoke_subagent` native links, quota samples | 1 |
| 5 | `2026-12-10-per-call-05-linking.md` | Hook environment allowlist, `hc get` parent terminal, new Codex hook, Antigravity hook launch info, `POST /api/monitor/launch`, the linker that fills agent link columns | 1 |
| 6 | `2026-12-10-per-call-06-quota-burn-api.md` | Hub Claude/OpenAI quota poller, `model_prices` + seed + Settings API, burn ranking, drill-down tree, live tree, call detail + local full text, hook self-timing | 1 (reads data from 2–5 via fixtures) |

Execution order: 1; then 2, 3 and 4a (in any order); then 4b (it consumes 4a's `session-rows.ts` and `tail.ts`; its Python host tasks 1–4 may start earlier); then 5 (its linker places rows that 2–4b create); then 6. (Plan 4 was split into 4a/4b on 2026-12-10; order tightened after the consistency check.)

## Code layout

- New server code lives in `src/lib/telemetry/`: `schema.ts` (DDL + migration), `store.ts` (db functions below), `redact.ts`, `retention.ts`, and per plan: `claude-calls.ts`, `codex-calls.ts`, `grok-calls.ts`, `antigravity-calls.ts`, `linker.ts`, `quota-sampler.ts`, `prices.ts`, `burn.ts`, `tree.ts`.
- Tests: `src/lib/telemetry/__tests__/*.test.ts`, fixtures in `src/lib/telemetry/__tests__/fixtures/` (small, redacted, hand-trimmed real lines). DB tests set `process.env.LLM_DATA_DIR = mkdtempSync(...)` **before** `await import("@/lib/db")`, as `src/lib/__tests__/purge.test.ts` does.
- Python: `hooks/agent-monitor-hook.py` (Claude, also called by Grok), new `hooks/codex-telemetry-hook.py`, `hooks/antigravity-invocation.py`, `integrations/antigravity/collector.py`. Python tests use the repo's existing pattern for those files.
- API envelope `{ success: true, data } | { success: false, error: { code, message } }`. TypeScript strict. Raw SQL, prepared statements. Timestamps are INTEGER epoch milliseconds.

## Providers

`DbProvider = "anthropic" | "openai" | "xai" | "google"` (`src/types/index.ts`). Plan 1 widens the type, `validateSyncRow`, and every exhaustive `switch`/record keyed by provider (display label "Grok" for `xai`, "Antigravity" for `google`).

## Id conventions

| | session_id | main agent id | subagent agent id | call_id | step_id |
|---|---|---|---|---|---|
| Claude | transcript `sessionId` (unchanged) | = session_id (unchanged) | `${session_id}:sub:${toolUseId}`, where `toolUseId` is the launching Agent/Task `tool_use` id. The hook (PreToolUse payload `tool_use_id`) and the transcript parser (`agent-<id>.meta.json` `toolUseId`) both produce it. Old `:sub:<ms>` rows stay as they are. | `message.id` | `tool_use` id |
| Codex | existing `sessionIdFor(threadId)` (unchanged) | existing `agentIdFor(threadId)` = `codex:${threadId}` | native child threads stay their own session (as today); **plan 3** writes the `native_subagent` exact link from `parent_thread_id` | `response_id` | item id (`call_id` when the item has none) |
| Grok | `grok:${grokSessionId}` | = session_id | — | `${session_id}:turn:${turnIndex}` | Grok tool call id from `events.jsonl` |
| Antigravity | `agy:${id16}`, where `id16` is the same 16-hex HMAC id the hook writes to `live.json` | = session_id | `agy:${childId16}`; **plan 4b** writes the `native_subagent` exact link from `invoke_subagent` (only for a verified child-conversation field) | `${session_id}:step:${step_index}` | `${call_id}:tool:${index}` |

`turn_id` formats are each plan's choice, unique per `(machine_id, provider)`, and prefixed with the session id.

## Tables (plan 1 creates them in `src/lib/telemetry/schema.ts`, called from `getDb()` after `migrateSyncStorage`)

```sql
CREATE TABLE IF NOT EXISTS model_calls (
  machine_id          TEXT NOT NULL DEFAULT 'local',
  provider            TEXT NOT NULL,
  call_id             TEXT NOT NULL,
  session_id          TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  turn_id             TEXT,
  granularity         TEXT NOT NULL DEFAULT 'call',   -- 'call' | 'turn' (Grok)
  model               TEXT NOT NULL,
  started_at          INTEGER,
  ended_at            INTEGER NOT NULL,
  latency_ms          INTEGER,
  latency_source      TEXT,                           -- 'api_request' | 'turn_api_duration' | 'hook' | NULL
  input_tokens        INTEGER NOT NULL DEFAULT 0,     -- fresh input only, cache excluded (Codex: input - cached)
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_1h_tokens INTEGER,                      -- subset of cache_write_tokens written with 1-hour TTL (Claude); NULL = not reported
  reasoning_tokens    INTEGER NOT NULL DEFAULT 0,     -- subset of output_tokens, never added on top (see Token convention)
  usage_quality       TEXT NOT NULL DEFAULT 'exact',  -- 'exact' | 'delta' | 'none'
  request_count       INTEGER,                        -- API requests this row covers (Grok turn: modelCalls); NULL = 1
  model_usage         TEXT,                           -- JSON {model: {input,output,cache_read,cache_write,reasoning}} when one row spans several models (Grok mixed turns); NULL otherwise
  stop_reason         TEXT,
  skill               TEXT,                           -- only from this call's own row
  attribution_plugin  TEXT,                           -- Claude attributionPlugin, only from this call's own row
  service_tier        TEXT,                           -- as reported (Claude usage.service_tier); NULL = not reported
  speed               TEXT,                           -- as reported (Claude usage.speed, e.g. fast mode); NULL = not reported
  context_tokens      INTEGER,
  context_window      INTEGER,
  preview             TEXT,                           -- masked reply preview, ≤ 2000 chars
  source_ref          TEXT,                           -- JSON SourceRef
  origin              TEXT NOT NULL DEFAULT 'live',   -- 'live' | 'backfill'
  previews_cleared_at INTEGER,
  row_hash            TEXT NOT NULL,
  updated_at          INTEGER NOT NULL,
  sync_seq            INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, provider, call_id)
);
CREATE TABLE IF NOT EXISTS tool_steps (
  machine_id          TEXT NOT NULL DEFAULT 'local',
  provider            TEXT NOT NULL,
  step_id             TEXT NOT NULL,
  session_id          TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  call_id             TEXT,
  turn_id             TEXT,
  tool_name           TEXT NOT NULL,
  mcp_server          TEXT,
  skill               TEXT,                           -- the skill a Skill tool call loaded
  child_agent_id      TEXT,                           -- agent launched by this step
  started_at          INTEGER,
  ended_at            INTEGER,
  duration_ms         INTEGER,
  duration_source     TEXT,                           -- 'timestamps' | 'native' | 'hook' | NULL
  outcome             TEXT NOT NULL DEFAULT 'unknown',-- 'ok' | 'error' | 'cancelled' | 'running' | 'unknown'
  exit_code           INTEGER,
  input_preview       TEXT,
  result_preview      TEXT,
  input_bytes         INTEGER,
  result_bytes        INTEGER,
  files_affected      TEXT,                           -- JSON string[]
  source_ref          TEXT,
  origin              TEXT NOT NULL DEFAULT 'live',
  previews_cleared_at INTEGER,
  row_hash            TEXT NOT NULL,
  updated_at          INTEGER NOT NULL,
  sync_seq            INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, provider, step_id)
);
CREATE TABLE IF NOT EXISTS turns (
  machine_id          TEXT NOT NULL DEFAULT 'local',
  provider            TEXT NOT NULL,
  turn_id             TEXT NOT NULL,
  session_id          TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  started_at          INTEGER NOT NULL,
  ended_at            INTEGER,
  duration_ms         INTEGER,
  ttft_ms             INTEGER,
  outcome             TEXT NOT NULL DEFAULT 'running',-- 'running' | 'completed' | 'aborted' | 'error'
  compact_pre_tokens  INTEGER,
  compact_post_tokens INTEGER,
  hook_ms             INTEGER,                        -- all hooks in the turn
  tracker_hook_ms     INTEGER,                        -- our own hook only
  origin              TEXT NOT NULL DEFAULT 'live',
  row_hash            TEXT NOT NULL,
  updated_at          INTEGER NOT NULL,
  sync_seq            INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, provider, turn_id)
);
CREATE TABLE IF NOT EXISTS quota_samples (
  machine_id   TEXT NOT NULL DEFAULT 'local',          -- the observer
  provider     TEXT NOT NULL,
  account_key  TEXT NOT NULL DEFAULT 'default',
  window_key   TEXT NOT NULL,                          -- see Window keys
  used_percent REAL NOT NULL,                          -- 0–100, "used" (Antigravity remaining is inverted)
  resets_at    INTEGER,
  observed_at  INTEGER NOT NULL,                       -- the reading's own time
  source       TEXT NOT NULL,                          -- 'poll' | 'heartbeat' | 'rollout' | 'file'
  thread_id    TEXT,                                   -- Codex thread that carried the reading
  sync_seq     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, provider, account_key, window_key, observed_at)
);
CREATE TABLE IF NOT EXISTS model_prices (               -- hub setting, never synced; plan 6 owns contents
  model_pattern        TEXT PRIMARY KEY,                -- exact model id, or prefix ending in '*'
  input_per_mtok       REAL NOT NULL,
  output_per_mtok      REAL NOT NULL,
  cache_read_per_mtok  REAL NOT NULL,
  cache_write_per_mtok REAL NOT NULL,
  reasoning_per_mtok   REAL,                            -- NULL = priced as output
  source               TEXT NOT NULL,
  as_of                TEXT NOT NULL,                   -- YYYY-MM-DD
  updated_at           INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_deletions (            -- tombstones; synced
  machine_id  TEXT NOT NULL DEFAULT 'local',
  table_name  TEXT NOT NULL,                             -- 'token_usage' | 'model_calls' | 'tool_steps' | 'turns'
  row_key     TEXT NOT NULL,                             -- JSON array of the table's key columns, machine_id excluded, in PK order
  deleted_at  INTEGER NOT NULL,
  sync_seq    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, table_name, row_key)
);
CREATE TABLE IF NOT EXISTS file_ingest (                 -- local only, never synced
  provider     TEXT NOT NULL,
  file_path    TEXT NOT NULL,
  byte_offset  INTEGER NOT NULL DEFAULT 0,
  file_size    INTEGER NOT NULL DEFAULT 0,
  mtime_ms     INTEGER NOT NULL DEFAULT 0,
  state        TEXT,                                    -- JSON parser carry-over owned by the parser
  last_seen_at INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active',          -- 'active' | 'done' | 'missing'
  PRIMARY KEY (provider, file_path)
);
```

Indexes: `(machine_id, sync_seq)` on every synced table (including `sync_deletions`); `model_calls(machine_id, session_id)`, `model_calls(ended_at)`, `model_calls(agent_id)`, `tool_steps(machine_id, session_id)`, `tool_steps(call_id)`, `turns(machine_id, session_id)`, `quota_samples(provider, account_key, window_key, observed_at)`.

Sync triggers on `model_calls`, `tool_steps`, `turns`, `quota_samples`, `sync_deletions`: same shape as `migrateSyncStorage`, except the update trigger's condition for the three record tables is

```sql
WHEN NEW.sync_seq = OLD.sync_seq AND NEW.previews_cleared_at IS OLD.previews_cleared_at   -- turns: WHEN NEW.sync_seq = OLD.sync_seq
```

so clearing previews never resends a row.

New `agents` columns (added with `hasColumn` guards; **no foreign key**, because cross-session parents can arrive after their children):

```sql
launch_method          TEXT,   -- 'agent_tool' | 'native_subagent' | 'exec_child' | 'herdr_child' | 'unknown'
link_quality           TEXT,   -- 'exact' | 'strong' | 'guess'
link_parent_session_id TEXT,
link_parent_agent_id   TEXT,   -- NULL = "agent unknown" inside link_parent_session_id
transcript_agent_id    TEXT,
herdr_terminal         TEXT,
model                  TEXT,
kind                   TEXT    -- 'work' | 'approval_review' (Codex guardian) ; NULL = 'work'
```

Same-session Claude subagents keep using `parent_agent_id` as today, and also get `launch_method = 'agent_tool'`, `link_quality = 'exact'`.

### Token convention (all providers)

- `input_tokens` = fresh input only; cached reads go in `cache_read_tokens`, cache writes in `cache_write_tokens` (Codex: input − cached).
- `output_tokens` **includes** reasoning/thinking tokens, as Codex, Grok and Anthropic report and bill them. `reasoning_tokens` is the reported subset, for display only, and is never added to output a second time.
- Burn weight (plan 6): `input×in + cache_read×cr + cache_write×cw + (output − reasoning)×out + reasoning×(reasoning_per_mtok ?? out)`, all per million tokens.
- `cache_write_tokens` is 0 where a provider has no cache-write field (Antigravity); never NULL.

### Decisions from plan reviews (2026-12-10)

- Grok `quota_samples.account_key` = first 12 hex chars of SHA-256 of the decoded Grok Bot cache key (never `default`), so two accounts never merge.
- A row spanning several models sets `model` to `mixed:<sorted models joined by +>` and fills `model_usage`; burn (plan 6) prices `model_usage` per model when present. A turn with totals but no per-model split uses model `unsplit` and is unpriced.
- Grok `turn_id` = `${session_id}:turn:${turn_number}` (the event log's own 0-based number); its `call_id` uses the same value.
- Legacy reads (`getAnalyticsDb`-based analytics, `listSessions`, `listAgents`, `getMonitorStats`) skip `xai`/`google` rows unless a provider is passed explicitly, so today's snapshot-backed screens don't double count (plan 4a). New telemetry queries (plan 6) read the new tables directly and include all four providers.
- Shared helpers for both 4a and 4b live in plan 4a: `src/lib/telemetry/session-rows.ts` (`ensureTelemetrySession`, `closeIdleTelemetrySessions`) and `src/lib/telemetry/tail.ts` (`readAppended`). Plan 4b consumes them and names its own files `antigravity-*`.

- Claude call fields from spec §2 (added after the plan 2 review): `cache_write_1h_tokens` (subset of `cache_write_tokens`), `service_tier`, `speed`, `attribution_plugin`. NULL means not reported, distinct from a measured 0. They sync like every other column. **v1 burn does not price them separately** (1-hour writes are priced at the ordinary cache-write rate, fast mode at the normal rate); they are shown in call detail and can be priced later without a schema change.
- **One local producer of `telemetry_updated`:** plan 6's post-commit store notifier (coalesced per `(machine, session)`, emitted only after the outer transaction commits with a changed row hash; nothing for replays, rollbacks, preview expiry or backfill-only writes). Hub apply keeps plan 1's emitter. Ingesters (plans 2, 3, 4a, 4b) do **not** broadcast it themselves. Until plan 6 lands, the new rows appear on the next poll, which is acceptable because the views come in part 2.

- **Plan 5 additions (accepted):** `src/lib/telemetry/linker.ts` also exports `sanitizeLaunch`, `drainPendingLaunches`, `launchObservations`, `readAntigravityLaunches`, `stepCommand`, `invokesCli`, `startLinker`. `recordLaunch` returns `"stored" | "unchanged" | "parked" | "conflict"`. `sessions.metadata.launch` is the first observation (written once); later resumes append to `metadata.launch_resumes`. A local-only `launch_pending` table (created lazily, never synced) holds launches that arrive before their session. New files: `hooks/launch_info.py`, `ANTIGRAVITY_USAGE_DIR/launches.json`. `LaunchInfo.hc_terminal_id` means the terminal this agent owns (omitted when merely inherited).
- **Link quality on child-process links:** on `exec_child` / `herdr_child` rows, `link_quality` rates the parent-*session* evidence. A non-NULL `link_parent_agent_id` there is an inferred placement inside that session (spec §3 "strong"); views label it from `launch_method`, not from `link_quality`.
- **`setAgentLink` behaviour relied on by plan 5 (plan 1 Task 5 must test all four):** returns `false` for an identical link; accepts `link_parent_agent_id: null`; accepts an equal-quality rewrite that adds a parent agent id or restates the same parent session; never replaces an exact link with a weaker one.
- `CODEX_THREAD_ID` stays out of `ENV_ALLOWLIST` in v1, so `codex exec` children of a non-Claude orchestrator link only through a Herdr terminal. Revisit later.

- **Claude subagent without a launching tool call** (Workflow children, transcripts with no meta file): id `${session_id}:sub:agent-<file id>`, `parent_agent_id` = the session's main agent, no link columns (no `agent_tool` claim without evidence).
- **Hook body (plans 2 and 5 both extend `build_body` in `hooks/agent-monitor-hook.py`):** plan 2 adds `tool_use_id`, `caller_agent_id` (payload `agent_id`), `tool_outcome` and `transcript_path`, honoured only for events of verified Claude origin; plan 5 adds `launch` on SessionStart. Whichever plan is built second keeps the other's fields, the single `python3 -S` process and the 0.75 s / 3 s port budgets.

- **Consistency-check rules (2026-12-10):**
  - *Environment maps in previews:* any object under a key named `env`, `environment` or `envVars`, at any depth of a tool input or result, is reduced to `ENV_ALLOWLIST` keys before preview serialization, in both `toPreview` (TS) and the hook's Python preview path.
  - *Versions:* `updated_at` is a row's version. The hub keeps the highest version seen per key even when content is identical (an identical-hash upsert with a newer `updated_at` updates only `updated_at`, with no `sync_seq` bump and no broadcast). A tombstone deletes only if `deleted_at` > the stored `updated_at`. A derived `token_usage` row's version = max(previous version + 1, latest tombstone `deleted_at` + 1 for that key, max contributing call `updated_at`).
  - *Version-only updates:* the sync triggers on `model_calls`, `tool_steps`, `turns` and `token_usage` do not bump `sync_seq` for an UPDATE that changes only `updated_at` (plan 1 Task 1 replaces the legacy `token_usage_sync_upd` trigger accordingly). Local writers must not rely on such an update being resent.
  - *Wire validation:* `reasoning_tokens` ≤ `output_tokens` (row and each `model_usage` entry); `cache_write_1h_tokens` is NULL or ≤ `cache_write_tokens`; `model_usage` is non-NULL exactly when `model` starts with `mixed:`, and then its sorted keys (at least two) joined by `+` equal the label after `mixed:`.

- **OpenAI quota account:** every `openai` sample with a `codex:*` window, from Codex rollouts (plan 3) and from the hub poll (plan 6), uses the account id from that machine's `$CODEX_HOME/auth.json` (`readCodexAuth()?.accountId`), falling back to `"default"` only when it cannot be read. Same account → one series; a different account stays visible as its own series (spec §4).
- **Quota reset times:** store `resets_at` raw (epoch ms, e.g. OpenAI `reset_at * 1000`, no rounding at the producer). Every comparator that buckets a reset (`recordQuotaSample` in plan 1, `measureWindows` in plan 6) uses the **nearest** minute, `Math.round(resets_at / 60_000)`, so ±1 s jitter around a minute boundary never looks like a new window.
- **Antigravity full text:** the container only sees the masked 2,000-char export under `calls/planner/<s16>/<step>.jsonl`, so plan 6's "show full" returns `{available:false}` for `google` calls (the preview is all there is). Plan 6 allows that path shape for reading previews only.
- **Open turns of finished sessions:** a `turns` row with `outcome='running'` and `ended_at IS NULL` counts as ongoing only while its session is `active` and inside the stale window; otherwise its end is bounded by `COALESCE(sessions.ended_at, sessions.updated_at)` and views show it as ended, outcome unavailable.
- **Shared edit points (whichever plan is built later keeps the earlier one's additions):** `src/app/api/monitor/events/route.ts` POST (plan 2 `nudgeClaudeTranscript`, plan 5 `recordLaunch`); `hooks/antigravity-invocation.py` `handle` (plan 4b rewrite, plan 5 launch read/publication); `src/instrumentation.ts` (plans 1, 4a, 4b, 5, 6; plan 1's privacy maintenance stays first, before watchers and the forwarder); `hooks/agent-monitor-hook.py` `build_body` (plans 2 and 5, above).
- **Known v1 gaps (for release notes and the part 2 brief):** no Antigravity `native_subagent` edge until a child-conversation field is verified (child `agy -p` processes still link through plan 5); prices are editable through `/api/settings/prices` only, with the Settings screen in part 2; Antigravity has no full text beyond the 2,000-char preview, which expires after 30 days, because the mounted export is its only source.

### Window keys

`claude:5h`, `claude:7d`, `claude:7d:<model-family>` (e.g. `claude:7d:opus`), `codex:<window_minutes>m` (e.g. `codex:10080m`, `codex:300m`), `grok:weekly`, `antigravity:<pool>` (e.g. `antigravity:gemini-weekly`, `antigravity:3p-5h`).

## Types (`src/types/index.ts`)

```ts
export type DbProvider = "anthropic" | "openai" | "xai" | "google";
export type RowOrigin = "live" | "backfill";
export interface SourceRef { path: string; offset: number; line: number }   // path relative to the provider root
export interface ModelCallRow { provider: DbProvider; call_id: string; session_id: string; agent_id: string; turn_id: string | null;
  granularity: "call" | "turn"; request_count: number | null; model_usage: string | null; model: string; started_at: number | null; ended_at: number; latency_ms: number | null;
  latency_source: "api_request" | "turn_api_duration" | "hook" | null; input_tokens: number; output_tokens: number;
  cache_read_tokens: number; cache_write_tokens: number; cache_write_1h_tokens: number | null; reasoning_tokens: number; usage_quality: "exact" | "delta" | "none";
  stop_reason: string | null; skill: string | null; attribution_plugin: string | null; service_tier: string | null; speed: string | null; context_tokens: number | null; context_window: number | null;
  preview: string | null; source_ref: string | null; origin: RowOrigin; updated_at: number }
export interface ToolStepRow { provider: DbProvider; step_id: string; session_id: string; agent_id: string; call_id: string | null;
  turn_id: string | null; tool_name: string; mcp_server: string | null; skill: string | null; child_agent_id: string | null;
  started_at: number | null; ended_at: number | null; duration_ms: number | null; duration_source: "timestamps" | "native" | "hook" | null;
  outcome: "ok" | "error" | "cancelled" | "running" | "unknown"; exit_code: number | null; input_preview: string | null;
  result_preview: string | null; input_bytes: number | null; result_bytes: number | null; files_affected: string | null;
  source_ref: string | null; origin: RowOrigin; updated_at: number }
export interface TurnRow { provider: DbProvider; turn_id: string; session_id: string; agent_id: string; started_at: number;
  ended_at: number | null; duration_ms: number | null; ttft_ms: number | null; outcome: "running" | "completed" | "aborted" | "error";
  compact_pre_tokens: number | null; compact_post_tokens: number | null; hook_ms: number | null; tracker_hook_ms: number | null;
  origin: RowOrigin; updated_at: number }
export interface QuotaSampleRow { provider: DbProvider; account_key: string; window_key: string; used_percent: number;
  resets_at: number | null; observed_at: number; source: "poll" | "heartbeat" | "rollout" | "file"; thread_id: string | null }
export interface AgentLink { launch_method: "agent_tool" | "native_subagent" | "exec_child" | "herdr_child" | "unknown";
  link_quality: "exact" | "strong" | "guess"; link_parent_session_id: string | null; link_parent_agent_id: string | null }
export interface LaunchInfo { claude_code_session_id?: string; claude_pid?: number; claude_ancestor_pid?: number;
  hc_terminal_id?: string; hc_parent_terminal?: string; entrypoint?: string; host?: string; cwd?: string; started_at: number }
```

`AgentRecord` gains the eight new agent columns as optional nullable fields.

## Store functions (`src/lib/telemetry/store.ts`; all synchronous; `machineId` defaults to `LOCAL_MACHINE_ID`)

```ts
upsertModelCall(row: ModelCallRow, machineId?: string): boolean      // false = unchanged (row_hash equal), nothing written
upsertToolStep(row: ToolStepRow, machineId?: string): boolean
upsertTurn(row: TurnRow, machineId?: string): boolean
recordQuotaSample(s: QuotaSampleRow, opts?: { heartbeatMs?: number }, machineId?: string): boolean
setAgentLink(agentId: string, link: AgentLink, machineId?: string): boolean
setAgentFields(agentId: string, fields: Partial<Pick<AgentRecord, "transcript_agent_id" | "herdr_terminal" | "model" | "kind">>, machineId?: string): boolean
getFileIngest(provider: DbProvider, filePath: string): FileIngestRow | null
upsertFileIngest(row: FileIngestRow): void
listSessionCalls(sessionId: string, machineId?: string): ModelCallRow[]
listSessionSteps(sessionId: string, machineId?: string): ToolStepRow[]
deleteSyncedRows(table: "token_usage" | "model_calls" | "tool_steps" | "turns", keys: unknown[][], machineId?: string): number  // deletes and writes tombstones in one transaction
```

Upsert rules, shared by all three record tables:
- `row_hash` = SHA-1 of the row's content fields: every field except `origin`, `updated_at`, `row_hash`, `sync_seq` and `previews_cleared_at`. `ON CONFLICT ... DO UPDATE ... WHERE <table>.row_hash IS NOT excluded.row_hash`. An identical re-parse writes nothing and resends nothing.
- `origin`: `'live'` wins. Once a row is live it stays live; a backfill write never demotes it.
- If the stored row has `previews_cleared_at`, previews stay NULL whatever the writer passes.
- Callers pass previews already masked and capped (`redact.ts`). The store re-applies the 2000-character cap as a guard.

`recordQuotaSample` inserts only when `used_percent` or the minute-bucket of `resets_at` differs from the latest stored sample for the same `(provider, account_key, window_key)`. The one exception: `opts.heartbeatMs` is given and the latest sample is older than that, in which case it inserts with `source = 'heartbeat'`. It returns whether a row was written.

`token_usage` stays the totals table. Plans 2 and 3 derive it from calls through `deriveTokenUsage(sessionId: string, provider: DbProvider, machineId?: string): void` (plan 1 provides it in `store.ts`). It replaces that session's per-model rows with sums over `model_calls`, deletes model rows that no longer have calls, and **does nothing** when the session has zero calls (frozen totals).

## Sync (plan 1)

- `SyncStream` gains `"model_calls" | "tool_steps" | "turns" | "quota_samples" | "model_calls_backfill" | "tool_steps_backfill" | "turns_backfill" | "deletions"`.
- The `*_backfill` streams page the same tables `WHERE origin = 'backfill'`; the plain streams page `WHERE origin = 'live'` (quota_samples has no origin). Each stream keeps its own `(seq, rowid)` cursor.
- `MONITOR_STREAMS` (live flush) = existing three + `model_calls`, `tool_steps`, `turns`, `deletions`. `ALL_SYNC_STREAMS` = everything.
- **Deletions (added 2026-12-10 after review):** sync is upsert-only, so any local delete of a synced row goes through `deleteSyncedRows`, which records a `sync_deletions` tombstone in the same transaction. Users: `deriveTokenUsage` (stale model rows, plan 1) and Codex fallback `delta` calls replaced by exact calls (plan 3). The hub applies a batch's tombstones **after** its upserts, deletes the matching rows under the collector's machine id, and keeps the tombstone; an upsert whose `updated_at` is not newer than a stored tombstone's `deleted_at` for the same key is ignored (counted as a duplicate). Session purge (`deleteBefore`) does **not** write tombstones — purges stay local, as today.
- `SyncBatch` gains `model_calls?`, `tool_steps?`, `turns?`, `quota_samples?`; a backfill stream's rows travel in the same field as its live twin.
- `validateSyncRow` covers each new stream with typed field lists. The hub applies rows through the store functions with the collector's machine id. `previews_cleared_at` and `row_hash` are not sent on the wire; the hub recomputes `row_hash`.
- The `agents` stream carries the eight new columns.
- Sessions excluded by the Grok hook scope (`grokHookSessionIds`) are excluded from the new streams too.
- Hub broadcast after apply: `broadcastEvent({ type: "telemetry_updated", data: { machine_id, session_ids } })` (new SSE event type, defined in plan 1).

## Redaction (plan 1)

- `hooks/secret-patterns.json`: one list of regexes with replacement labels, read by both TypeScript and Python. Covers API keys (`sk-…`, `sk-ant-…`, `xai-…`, `AIza…`, GitHub `gh[pousr]_…`, Slack `xox[abpr]-…`, AWS `AKIA…`), bearer/basic `Authorization` values, cookies/`sessionKey`, PEM private-key blocks, and `password|passwd|secret|token=…` pairs.
- `src/lib/telemetry/redact.ts`:
  - `maskSecrets(text: string): string`
  - `toPreview(value: unknown, max = 2000): { preview: string | null; bytes: number | null }`, which stringifies non-strings with `JSON.stringify`, masks, then caps.
  - `DROP_FIELDS = ["session-owner", "session_context", "instructions", "wireToolInputs"]`.
- The Python hook gets `mask_secrets(text)` built from the same JSON file.
- `ENV_ALLOWLIST = ["CLAUDE_CODE_SESSION_ID", "CLAUDE_PID", "HC_TERMINAL_ID", "CLAUDE_CODE_ENTRYPOINT"]`; hostname comes from the OS. Nothing outside this list is ever read into a record. `CLAUDE_CODE_MESSAGING_TOKEN` is named in a test that proves it is never captured.

## Retention (plan 1, `src/lib/telemetry/retention.ts`)

- `clearExpiredPreviews(nowMs: number, maxAgeMs = 30 * 86_400_000): { calls: number; steps: number }`: sets previews NULL and `previews_cleared_at = nowMs` where `ended_at` (calls) or `COALESCE(ended_at, started_at, updated_at)` (steps) is older. It runs on every machine from the existing retention tick, and does not depend on `retention_enabled`.
- `maskExistingEvents(): number`: one-time pass over `agent_events.summary/content/files_affected`, guarded by the `app_settings` key `telemetry_events_masked_v1`.
- The existing session purge (`deleteBefore`) also deletes `model_calls`, `tool_steps` and `turns` of purged sessions, and `previewPurge` counts them.

## Launch info (plan 5)

- `POST /api/monitor/launch` with body `{ provider: DbProvider; session_id: string; launch: LaunchInfo }` → `recordLaunch(provider, sessionId, launch, machineId)` in `src/lib/telemetry/linker.ts`. It stores `launch` under `sessions.metadata.launch` (JSON merge).
- The Claude hook sends the same `launch` object on SessionStart through the existing events route (field `launch`), which calls `recordLaunch`.
- `runLinker(nowMs: number): number` (plan 5) fills `agents` link columns on its own 60 s timer started from `src/instrumentation.ts` in every runtime, independent of which provider watchers are mounted (changed 2026-12-10 after review: a watcher-owned tick would never run where that watcher is disabled). One scheduler per process.
- **Link ownership (one writer per edge):** plan 2 writes Claude same-session `agent_tool` links, plan 3 Codex `native_subagent` links, plan 4b Antigravity `native_subagent` links, and plan 5 only `exec_child` and `herdr_child` links. `setAgentLink` never replaces an `exact` link with a weaker one, and the linker never touches an agent whose `launch_method` is `agent_tool` or `native_subagent`. A weaker link may be upgraded by a later, stronger observation.

## Live path hook (plan 2)

The events route forwards `transcript_path` from Claude hook payloads to `nudgeClaudeTranscript(path: string): void` (plan 2, `src/lib/telemetry/claude-calls.ts`). It registers the file for the 2 s tail at once.
