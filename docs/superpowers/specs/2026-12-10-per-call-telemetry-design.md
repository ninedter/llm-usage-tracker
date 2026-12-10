# Per-call telemetry: the data layer for quota-burn analytics and a detailed live Monitor

Status: approved by the owner (2026-12-10). This is part 1 of 3. Part 2 covers the drill-down Analytics and live Monitor views, and part 3 the map; both get their own design round with mockups.

## Why

The owner wants the tracker to answer two questions it can't answer today:

1. **Analytics:** "Which subagent or model is burning the most quota?"
2. **Monitor:** "Which skills and agents are running, and what are their detailed calls?"

Apache SkyWalking's AI Sessionizer showed what per-call depth looks like. For each Claude Code conversation it rebuilds every model call with its tokens, every tool step with timing, the subagent streams, context injections, compaction points and turn durations. Today the tracker keeps one token total per (session, model) and only the current quota reading.

The owner decided: **everything goes into the tracker's own per-call pipeline.** SkyWalking is not installed into or integrated with the product. We take its best ideas and build them ourselves, across all four providers (Claude, Codex, Grok, Antigravity), on all three machines.

## Goals

- Store one record per model call, tool step and turn, plus a parent link for every agent, for Claude, Codex, Grok and Antigravity, at the depth each provider actually records (table below).
- Keep a **quota history**: every quota reading over time, per provider and window.
- Make **quota burn** rankable by subagent, agent, session, model and machine, with an honest label on every number: *measured* versus *estimated*, and the link quality (*exact*, *strong*, *guess*).
- Have the live Monitor show active agents, the skills they use, and each call within seconds, on the hub, for activity on any machine.
- Expose what the part-2 views need: a burn ranking, a drill-down tree, a live call tree and call detail.

## Non-goals

- The views themselves. This document only fixes what data they get; layout, charts and the map are parts 2 and 3.
- SkyWalking compatibility: no OTLP export, OAP or BanyanDB, and no reading of the Sessionizer's data.
- A full copy of conversation text in the tracker's database.
- Exact per-call quota cost for Claude. The provider does not expose it, so Claude per-subagent quota is an estimate by design.
- The Herdr "quota facts for orchestrators" feature, which is a separate, parked project. It will reuse this data later.

## Anti-goals (would make this a failure even if it works)

- A number that looks exact but is guessed. Every derived number carries its source and confidence, and a missing value shows as *unavailable*, never as zero.
- Ranking by raw tokens. Cache reads dominate token counts (98% in one SkyWalking example) but cost little, so a token ranking names the wrong culprit.
- A slower Claude Code. The hook's per-event budget stays short (see Constraints).
- Secrets in the database or on the hub: environment tokens, auth headers, credentials pasted into prompts.
- Two sources of truth for the same number. Totals the tracker already shows must keep agreeing after this lands.

## What exists today (relevant parts)

- `token_usage`: one row per (machine, session, model), replaced on every recompute by `claude-watcher.ts` (15 s poll; whole session group re-read) and by the Codex, Grok and Antigravity readers.
- `agent_events`: the live event log from Claude Code hooks. It holds `tool_name`, a `summary`, and `content` of up to 2,000 characters of tool input or result (`hooks/agent-monitor-hook.py`). It already syncs to the hub.
- `agents`: id, session, `parent_agent_id`, type, `subagent_type`, status, `current_tool`. Hook subagent ids look like `<session>:sub:<ms>`; transcript subagent ids look like `agent-<id>`. These are not joined today.
- Quota: Claude (5-hour, weekly and per-model weekly utilization), Codex (`windows[]`), Grok (weekly %), Antigravity (per-pool remaining %). Only the **current** reading is cached; there is no history.
- Multi-machine sync: collectors page outbox streams (`sessions`, `agents`, `events`, `token_usage`, `daily_usage`, plus snapshots) to the hub's `/api/ingest/v1/sync`. Synced tables carry `sync_seq` with insert and update triggers. The live Monitor relay (PR #17) pushes Monitor rows within about 2 s.
- The Codex watcher tails rollouts every 4 s, with a byte cursor in `codex_ingest`.

## Approaches considered

1. **Our own per-call pipeline (chosen by the owner).** Extend the tracker's watchers and hook to store per-call records, quota history and parent links, synced to the hub like everything else, and build the views on them. It covers all four providers, works on every machine including Auriga (which has no Sessionizer), and depends on no pre-alpha format.
2. **SkyWalking as the detail store.** The tracker would export its quota series to SkyWalking and the owner would drill down in Horizon. Rejected: Horizon only has deep data for Claude Code and Kiro, we would still have to write the Codex, Grok and Antigravity parsers, and per-subagent quota attribution would have no home.
3. **Both.** Build option 1 and also export to SkyWalking. Rejected: every metric would be maintained twice, and the owner does not want SkyWalking in the product.

## Design

### 1. One model for every provider (borrowed from the Sessionizer)

```
machine
└─ session            (one conversation or CLI run)
   └─ agent           (main agent, subagent, or child process launched by an agent)
      └─ turn         (starts at external input, ends when the agent stops)
         └─ call      (one model request/response)
            └─ step   (one tool use, including Skill and MCP tools)
```

Cross-cutting records:

- **link**: an agent's parent, with `launch_method` (`agent_tool` | `native_subagent` | `exec_child` | `herdr_child` | `unknown`) and `link_quality` (`exact` | `strong` | `guess`).
- **quota sample**: one reading of one quota window at one time.
- **price**: per-model API list prices, used as the burn weight.

Every derived field also stores where its value came from, using a `*_source` text such as `transcript_timestamps`, `native_duration` or `hook`, so the views can say how a number was obtained. A field with no value is NULL and renders as *unavailable*.

### 2. What we take from each provider

| | Claude Code | Codex | Grok | Antigravity |
|---|---|---|---|---|
| Call | Transcript assistant rows deduped by `message.id` (rows repeat identical usage). Usage: input, output, cache read, cache write (5m/1h), thinking tokens, `service_tier`, `speed`. | `token_usage_record` per `response_id` (model from `turn_context` when absent). Rollouts without these records (older CLIs, other originators): one row per advancing `token_count.last_token_usage`, labelled lower quality; files with neither keep their existing total and get no call rows. | **Per turn only** (`usage.json turns[]`, plus `apiDurationMs` from `updates.jsonl`). `modelCalls` is a count. | CLI: `PLANNER_RESPONSE` rows in `brain/<conversation>/transcript_full.jsonl` carry `model`, `input_tokens`, `cache_read_tokens`, `output_tokens`. App and IDE: step counts only (unchanged), listed as unpriced activity. Parsing runs in the host collector (`integrations/antigravity/collector.py`), which writes sanitized per-call records into the output folder the container already mounts. `brain/` is never mounted. |
| Call latency | `api-request` row matched by `requestRef` → first and last assistant row (matched on all sampled calls). | None per call; `time_to_first_token_ms` per turn. | `apiDurationMs` per turn. | Hook `durationMs` per invocation. |
| Step | `tool_use` ↔ `tool_result` by id. Duration from timestamps, or the native field where one exists (Agent `totalDurationMs`, WebSearch `durationSeconds`); store which. Ignore copies inside `api-request-blob` rows. MCP = `mcp__<server>__<tool>`. | `item_completed` items: `CommandExecution` (exit code, duration), `McpToolCall` (server, tool, `isError`, duration), `FileChange`, web search. | `events.jsonl` `tool_started`/`tool_completed` (name, outcome, `duration_ms`). The Claude-compatible hook path adds input and result previews. | `tool_calls[]` (name, args) on planner rows; no duration. |
| Turn | `turn_duration`, `stop_hook_summary` (hook durations), `compact_boundary` (pre/post tokens). | `task_started`/`task_complete` (`duration_ms`, TTFT), `turn_aborted`. | `turn_started`/`turn_completed`. | Invocation start and end. |
| Skill | `Skill` tool step, plus `attributionSkill`/`attributionPlugin` on assistant rows. **Not on every row**, so attribute a call only when its own row carries the field. | Not recorded as an event. Store nothing rather than guess from file reads. | `announced_skill_names` (session-level list only). | None. |
| Subagent | `agent-<id>.meta.json` `toolUseId` = parent Agent tool_use id (exact). Child calls come from the child file. Agent results' `toolUseResult.usage` is the **last** call only: never use it as a total. | `session_meta.parent_thread_id` (exact). `thread_source = guardian_review` threads are approval reviews: keep them, classified separately, never counted as delegated work. Exclude a child's inherited history prefix (`subagent_history_start_ordinal`). | No parent field. | `invoke_subagent` tool calls in the full transcript. |
| Context fill | input + cache read + cache write of a call. | `model_context_window` on `token_count`. | — | `context.windowSize` from the status line. |

Traps the parsers must handle: `<synthetic>` rows (zero usage, API errors); null `stop_reason` on old or interrupted rows; newer-only fields (`requestRef`, `apiBlockIndex`, `attributionAgent`), so parse defensively; Codex `token_count` rows that rebroadcast earlier usage (accept usage only from `token_usage_record`); Codex `resets_at` jittering by ±1 s within one window.

### 3. Parent links for child processes

Measured on this machine (C4 research):

- Claude Code exports `CLAUDE_CODE_SESSION_ID` (equal to the transcript session id), `CLAUDE_PID` and the Herdr `HC_TERMINAL_ID` to every command it runs. `codex exec`, `agy -p` and `grok -p` started from an orchestrator's Bash tool inherit them.
- Herdr records `parent` (the spawning terminal) for terminals started with `hc run`.

Linking rules:

| Launch | Signal | Quality |
|---|---|---|
| Claude Agent tool | `meta.toolUseId` | exact |
| Codex native subagent | `parent_thread_id` | exact |
| Antigravity subagent | `invoke_subagent` call → child conversation | exact |
| `codex exec` from an orchestrator | **New:** a tracker hook registered in each machine's `~/.codex/hooks.json`. Codex hooks inherit the launching environment, so at session start it reports the inherited `CLAUDE_CODE_SESSION_ID` (and `HC_TERMINAL_ID`) with the Codex thread id. The repo has no Codex hook today; adding and installing it on all three machines is in scope. The builder first verifies that a session-start hook fires under `codex exec`. If it doesn't, the fallback is cwd + start time inside the orchestrator's Bash-call window. | exact (hook) / strong / guess |
| `claude -p` from an orchestrator | The child Claude Code likely replaces `CLAUDE_CODE_SESSION_ID` with its own, so the builder verifies this. Fallback: the hook records its process's parent chain up to the nearest other `claude` pid and matches that to a session's `CLAUDE_PID`. | exact (pid chain) / strong |
| `grok -p`, `agy -p` from an orchestrator | Same env through the Grok hook path where it runs; otherwise cwd + start time inside the orchestrator's Bash call window | strong (one candidate) / guess |
| Herdr child (`hc run`) | Child hook records its own `HC_TERMINAL_ID`; once per session it asks `hc get` for the parent terminal; the orchestrator's sessions record theirs | exact when both sides reported; strong otherwise |

The hook captures **only** an allowlist of environment values: `CLAUDE_CODE_SESSION_ID`, `CLAUDE_PID`, `HC_TERMINAL_ID`, `CLAUDE_CODE_ENTRYPOINT`, and the hostname. Never anything else; in particular never `CLAUDE_CODE_MESSAGING_TOKEN`.

An inherited session id links a child to its parent **session** (that link is what "exact" means). Which agent inside that session ran the launching Bash call is inferred separately: the call whose window contains the child's start. That agent-level placement is labelled *strong*, or the child shows under the session as "agent unknown" when no single call fits.

The hook's existing `<session>:sub:<ms>` subagent ids must be joined to transcript `agent-<id>` streams, so the live row and the reconciled record are the same agent. Use the hook payload's agent id where Claude Code provides one; otherwise match on the Agent `tool_use` id.

### 4. Quota history and burn

**Sampling.** Every quota reading becomes a `quota_sample` (provider, account key, window key, used percent, resets-at, observed-at, observer machine, source). The observed-at time is the reading's own time, never the time the tracker happened to read a file:

- **Claude and OpenAI windows:** a **new background poller on the hub**. Today these are fetched only when a browser asks, behind a 30 s cache. It polls every 2 minutes while any agent is active anywhere, and every 10 minutes when idle, through the same client and credentials the dashboard uses. Collectors don't poll these, because the account is shared.
- **Codex:** the `rate_limits` snapshot on every `token_count` event, read by each collector's rollout watcher and synced.
- **Grok and Antigravity:** the machine that has the source file (the Grok Bot cache; Antigravity `quota.json`/`session.json`) records samples from it, using the file's own `readAtMs`/`observedAt`, and syncs them like Codex samples. The hub cannot poll these.
- Normalise Antigravity "remaining %" to "used %". Bucket `resets_at` to the minute when detecting a window reset (Codex jitters by ±1 s). Store only changed readings. Heartbeat samples, which let "flat" be told from "not observed", exist **only for sources that were actually polled again** (Claude/OpenAI); re-reading an unchanged file is not an observation.
- Account key: the provider's account or org id where the reading exposes one, otherwise "default". Claude and Codex are verified as the same account on all three machines; Grok and Antigravity are assumed to be, but the key keeps a mismatch visible instead of merged.

**Burn weight.** Each call's weight is its API list-price cost: input, output, cache read, cache write and reasoning, each priced separately per model. Prices live in a small editable table seeded from the providers' published prices, and each row records its source and date. This is a stand-in for quota cost, not a claim that subscription quota equals API price, and the views say so.

**Attribution** is computed on the hub at query time, not stored:

- **Ranking (always available):** sum the weights per agent, subagent, session, model or machine over the chosen window. Each actor's share is labelled *estimated*. The denominator is **priced activity only**. Activity without a price is listed separately with its raw counts and a "no price" label: Antigravity app/IDE steps, models missing from the price table, and Grok turns without token splits. When unpriced activity is large (more than 20% of calls in the window), the view warns that the top name may be wrong.
- **Self and with-descendants:** every agent has a *self* weight (its own calls) and a *with descendants* weight (its own plus all linked children, recursively), like a profiler's self and total time. The ranking sorts by *self* by default, so nothing is counted twice. The tree shows both.
- **Measured overlay:** for each quota window, show the measured rise in used % across the period (from samples, splitting at resets), labelled *measured, whole account*. **A measured rise is never assigned to a call or an agent in version one.** Even Codex's per-call readings only show *when* the counter moved, not *who* moved it, because the account is shared. Codex tick moments appear on the timeline as context only.
- **Unattributed (version one: a lower bound):** a measured rise between two samples during which **no tracked call ran on any machine** is shown as *at least N points unattributed*: claude.ai web or desktop chat, untracked clients. A rise that overlaps tracked calls is never split in version one, so the true unattributed share can be larger, and the label says so. A machine filter applies to the ranking only; measured rises are always whole-account.
- **Later, not in version one:** converting weights into percentage points per actor (calibrated against isolated runs), and a numeric unattributed remainder. The schema must not block it.

### 5. Text: previews here, full text at the source

Proposed in the brainstorm and not objected to; the details are my call:

- Records store **metadata**: names, sizes in bytes, timings, outcomes, files affected, token counts. They also store a **preview** of inputs and results capped at the 2,000 characters the hook already uses. Model reply text gets the same preview cap. Previews sync to the hub, as `agent_events.content` does today.
- Full text is **not copied** into the database. Each record keeps a source reference (file path relative to the provider's root, byte offset, line). "Show full" reads it from the source file on the machine where it ran.
- **Full text opens only on the machine where the call ran** (owner, 2026-12-10). The hub has no login, so it never fetches full text from collectors and no collector gains a read endpoint. On the hub, a collector's record shows its preview and "full text is on <machine label>". On the machine itself, "show full" reads the source file through the local tracker, with the same credential masking as previews.
- **Previews cover all four providers** (owner, 2026-12-10). Grok and Antigravity get the same masked previews of tool inputs, results and replies as Claude and Codex, synced to the hub. This deliberately withdraws, for per-call records, the November rule that kept these two providers text-free (`2026-11-30-multi-machine-telemetry-design.md`, "Leaking content"). Snapshots stay text-free as that design says.
- **Retention.** Previews are cleared after 30 days, **always on**, on every machine including the hub. Each machine clears its own copy locally, and the clearing write must not bump `sync_seq` (nothing is resent). A collector reconnecting after expiry sends rows with empty previews. Metadata (calls, steps, turns) lives exactly as long as its session: the existing opt-in purge (`retention_enabled`, rolls up into `daily_usage`) deletes them with the session, and nothing else deletes them. There is no separate 180-day tier. A `token_usage` row whose calls are gone, whether purged or with deleted source files, is frozen and never re-derived to zero. This borrows the Sessionizer's "metadata only after N days" tier.
- **Redaction before storage:** drop known secret-bearing fields (Claude `session-owner`, `session_context`, `instructions`, `wireToolInputs`; environment values outside the allowlist) and mask obvious credential patterns (API keys, bearer tokens, cookies, private-key blocks, `password=` pairs) in previews. **Existing rows:** at rollout, each machine runs the same masking once over the `agent_events` `summary`, `content` and `files_affected` it already holds, locally and without bumping `sync_seq`.

### 6. Live path

- **Steps appear immediately** from hooks, as today, and now carry the tool-use id, so the transcript-derived step can be merged into the same row later.
- **Calls and turns:** the Claude watcher switches from whole-group recompute every 15 s to incremental byte-offset tails, like `codex_ingest`. Files active within the last 5 minutes are tailed every 2 s; the 60 s full scan stays for discovery. Target: a call's tokens visible on the local Monitor within ~5 s, and on the hub within ~7 s through the live relay. **This includes the first call of a new or resumed session:** every Claude hook payload carries `transcript_path`, so the hook passes it along and the event route tells the watcher to start tailing that file at once, without waiting for the discovery scan. Codex and Grok keep their 4 s tails.
- **History at cutover:** on first start, each collector reads every transcript and rollout still on disk into per-call rows, writing previews only for activity inside the 30-day preview window. It syncs them to the hub at the normal page size, behind live traffic: a live page always goes first. Sessions whose source files are gone keep their existing `token_usage` row unchanged and get no call rows. The "totals equal the sum of calls" guarantee covers sessions whose source files exist.
- **Codex totals may move.** Where a rollout has `token_usage_record`, the per-call sum becomes the session's total. For native child threads this drops the inherited history prefix, which the old cumulative total counted a second time, so those totals go **down**. That change is intended and is listed in the release notes. Rollouts without records keep the cumulative `token_count` total. The builder records the first Codex CLI version that writes `token_usage_record`.
- Grok and Antigravity keep their current live readers, extended with the fields in section 2.
- The existing `token_usage` totals must equal the sum of per-call rows for Claude and Codex. Derive them from the per-call rows rather than maintaining a second parse. Fix the known recompute faults on the way: a failed file read lowering stored totals, and stale model rows surviving a recompute.

### 7. Storage and sync

New tables follow the repo's conventions: `CREATE TABLE IF NOT EXISTS`, `machine_id` in every primary key, INTEGER epoch-millisecond timestamps, raw SQL with prepared statements, and `PRAGMA table_info`-guarded migrations.

| Table | Key | Synced to hub | Notes |
|---|---|---|---|
| `model_calls` | machine, provider, call id | yes (new outbox stream) | Session, agent, turn, model, token classes, latency + source, stop reason, skill attribution, context fill, preview, source reference. Grok rows are per turn (`granularity = 'turn'`). |
| `tool_steps` | machine, provider, step id (tool-use id / item id) | yes (new stream) | Parent call, tool name, MCP server, outcome, duration + source, input and result previews and byte sizes, files affected, source reference. |
| `turns` | machine, provider, turn id | yes (new stream) | Start, end, duration, TTFT, outcome, compaction pre/post tokens, hook durations. |
| `agents` (extended) | existing | yes (existing stream) | Add `launch_method`, `link_quality`, `parent_session_id`, `transcript_agent_id`, `herdr_terminal`, `model`. |
| `quota_samples` | provider, window, observed-at, observer | Codex rows yes; hub poll rows are hub-local | Deduplicate on (window, resets-at minute, used %, observed-at). Order by observed time, never arrival time. |
| `model_prices` | model pattern | no (hub setting) | Editable in Settings; seeded. |
| ingest cursors | file | no | Reuse the `codex_ingest` pattern for Claude, Grok and Antigravity files. |

`agent_events` stays as the raw live log. `model_calls` and `tool_steps` are the reconciled records the new views read.

**Grok and Antigravity become database providers** (`DbProvider` gains `xai` and `google`; `validateSyncRow` accepts them). They get rows in `sessions`, `agents` and the new tables. The existing snapshot-based Grok and Antigravity screens stay on their snapshots in part 1. Part 2 moves them onto the rows, and until then a test checks that the two sources give the same totals for the same files.

### 8. What the part-2 views will need (contract, names left to the builder)

- **Burn ranking:** for a window (5 h, today, 7 d, custom) and optional filters (provider, machine): actors (subagent, agent, session, model, machine) with weight, share, call count, the measured % rise per quota window, the *unattributed* remainder, and labels.
- **Drill-down tree:** machine → session → agent → subagents (recursive) → model → calls → steps, paged at every level, with the same labels.
- **Live tree:** active orchestrators → agents and subagents (with link quality) → active skill → the last N calls and steps, as an initial snapshot plus SSE deltas through the existing stream.
- **Call detail:** the full record plus "show full text" on the machine where it ran, or a "full text is on <machine>" note on the hub (section 5).
- **Self-observation:** our own hook's duration per event (from `stop_hook_summary`), so a slow tracker is visible in the tracker.

### 9. SkyWalking ideas adopted, and not adopted

Adopted: the unified conversation model; a confidence label on every derived number, with *unavailable* never shown as zero; dedup by message id taking the last fragment; main-versus-subagent token split; cache-read share; turn durations; context fill and compaction markers; hook timing; files changed per tool call; MCP outcome and duration; preview and metadata retention tiers. For part 3: tiers and zones, traffic pills on nodes, alarm beacons, click-through drill-down, and per-layer metric configuration from Horizon's map.

Not adopted: OTLP export, the OAP/BanyanDB backend, LLM "judges", full transcript copies, the 10-minute collection pass (we stay live), and the Sessionizer's file-change plugin (shell-command file changes stay out of scope).

## Constraints

- Docker on three Macs with the DB in the `llm-tracker-data` named volume. **Never** a bind mount: SQLite WAL breaks on VirtioFS. Transcript directories are mounted read-only by the local-watchers overlay.
- better-sqlite3 is synchronous; parsing must be incremental and bounded per tick so the server stays responsive. Some transcripts are large and grow while being read.
- The hook budget stays short: `hc get` at most once per session start, with a timeout of about 200 ms, and no other new network calls.
- API envelope `{ success, data | error }`, TypeScript strict, Tailwind, no ORM, vitest tests against fixture lines (redacted).
- Provider file formats change between CLI versions (Claude Code 2.1.170 to 2.1.341 observed). Unknown shapes are skipped and counted, never fatal.
- The Codex account currently shows only a weekly window in rollouts. The code must not assume a 5-hour window exists.

## Decided by the owner

- Our own per-call pipeline. No SkyWalking installed or integrated; ideas only.
- Analytics must answer "which subagent or model burns the most quota"; the Monitor must show skills, agents and their detailed calls.
- Subagents include child processes (`codex exec`, `agy`, `grok`, Herdr agents), not only Claude's built-in subagents.
- Grok and Antigravity get the same masked previews as Claude and Codex (taken as my recommendation when the owner said to go ahead).
- Full text opens only on the machine where the call ran; the hub never fetches it (same).

## My calls (owner can override)

- Text: metadata plus a preview everywhere, with full text kept at its source (proposed, not objected to).
- Burn weight = API list price per token class. Ranking by *self* weight over priced activity; measured rises shown whole-account; unattributed only as a lower bound; Claude pp estimates later.
- A background hub poller for Claude/OpenAI quota (2 min active, 10 min idle), the same request an open dashboard tab already makes every 60 s. Codex, Grok and Antigravity samples come from the machine that has the source.
- Preview cap 2,000 characters; previews cleared after 30 days, always on; metadata follows the existing opt-in session purge.
- Backfill everything still on disk; previews only for the last 30 days.
- Codex parent link through a new tracker hook in `~/.codex/hooks.json` (Codex hooks are enabled on this Mac and already run other tools' hooks).
- Antigravity per-call parsing in the host collector; `brain/` is never mounted into Docker.
- Grok and Antigravity become database providers; their existing screens move over in part 2.
- A one-time masking pass over existing `agent_events` text on every machine.
- Hook environment allowlist as listed; `hc get` once per session.
- Claude watcher becomes incremental with a 2 s tail for active files.
- Codex `guardian_review` threads are kept but classified as approval reviews.

## Left to the builder

- Exact column names, index choices, outbox stream names and page sizes.
- How the hook learns Claude's subagent ids (payload field versus tool-use id match).
- Parsing order and batching inside each watcher tick.
- The seed price table values (from current official price pages, with source and date per row).
- Test fixtures: small redacted transcript and rollout excerpts covering each trap listed in section 2.

## Research behind this design

`docs/superpowers/research/2026-12-10-per-call/` holds the field inventories, parent-linking measurements and quota-attribution analysis, each checked by a second provider. They contain field names, paths and counts, never conversation text. Measured on the MacBook with Claude Code 2.1.170–2.1.341, Codex CLI 0.173–0.174, Grok Build 1.0.106 and Antigravity CLI 1.5.28. Builders write fixtures from fresh, redacted excerpts. Anything seen only on another machine has to be re-checked there.
