I'll read the Grok and Antigravity provider modules, the hook/integration code that mentions them, and the local data those modules actually open.

The provider readers are quota snapshots, so next I’ll follow the live monitors and the local files they actually parse.

The readers drop most of the raw files. I’ll inventory keys and types on disk, and leave prompts, tool text, and secrets out of the output.

Grok and Antigravity both have per-call structure on disk. The tracker keeps a turn or a duration, and it does not keep a Claude-style row per model response.

## Grok

On this Mac: 11 projects, 21 sessions under `~/.grok/sessions/<project>/<session>/`. The weekly quota cache is one blob, `readAt` about 4.7 hours old. The monitor polls every 4 seconds and usage every 60 seconds.

| Field | Source path | Notes |
|---|---|---|
| Model on the live turn | `events.jsonl` `turn_started.model_id` | String. Here it is a short model id. `readGrokLive` keeps it for the newest 8 logs modified within 30 minutes, tail 512 KiB. |
| Turn bounds | `turn_started` / `turn_ended` (`ts`, `outcome`) | Outcomes seen: `completed`, `cancelled`, `error`. `startedAt` is kept only while matching the open turn. 56 of each event across 20 logs. |
| Tokens per turn, not per inner call | `usage.json` `turns[]` | `endedAt`, `inputTokens`, `outputTokens`, `cachedReadTokens`, `cacheCreationTokens`, `reasoningTokens`, `modelCalls`, `costUsdTicks`, `primaryModelId`, `modelUsage`. 13 files, 41 turns, one model key per turn. In 8 of 13 files `modelCalls` is greater than `turnCount`. |
| What analytics keeps | `grok-sessions.ts` | Fresh input (`inputTokens - cachedReadTokens`), output, cache read/write, and the `modelCalls` count, rolled to a session. `durationMs`, `medianMs`, `p95Ms`, and `cost` are set null. `reasoningTokens` and `costUsdTicks` are dropped. |
| Tool name, outcome, latency | `events.jsonl` `tool_started` / `tool_completed` | `tool_name`, `tool_call_id`, `outcome` (`success`/`error`), `duration_ms`. 2,814 completions. Analytics averages duration by tool name. The live `FrontierCall` keeps the name only. |
| Tool input and result | `updates.jsonl` `tool_call` / `tool_call_update`; `chat_history.jsonl` | `rawInput`, `rawOutput`, `content`, `arguments` exist. The tracker never reads these files. |
| Per-turn API time | `updates.jsonl` `turn_completed.usage` | 53 of 56 turns have `apiDurationMs`, `elapsed_ms`, and the same token block as `usage.json`. Unread. `first_token` (1,152) is a timestamp only. |
| Subagent | `summary.json` | `session_kind` `headless` on 8 of 21; `agent_name` on 20; `agent_id`, `attempt_id`, `request_id` each unique. `turn_started.session_relationship` is `primary` on all 56. No parent session id. |
| Skill | `announcement_state.json` `announced_skill_names` | A list of name strings (up to 86). Not attached to a call. `hook_execution.event_name` is a lifecycle name (`pre_tool_use`, `stop`, …). |
| Weekly quota | Grok Bot `*.weekly-usage.cache` | `percentUsed`, `nextResetMs`, `readAtMs`, plan strings, `isSandTrial`. `tokensUsed` / `tokenLimit` are forced to 0. Also on disk and dropped: `expiresAtMs`, `prepaidBalanceCents`, `wouldRefuseSend`, `hasNonZeroIncludedLimit`. One reading, no history. Stale after 24 hours. |

A parent orchestrator can only be inferred. Sessions that share a project directory are siblings (max 4 here; one project has both a headless and an interactive session). `request_id` is not shared. Child processes show up, when they show up, as tool names such as `get_command_or_subagent_output` (13) or MCP `send_agent_prompt` (3). Those markers do not carry the child session id. `spawn_subagent` does not appear in these logs.

## Antigravity

The hook is installed and writing. `live.json` and `invocations.json` were under a minute old. `quota.json` is about 36 hours old. `session.json` is about 11 days old. `analytics.json` and `history.json` are about 9.3 days old. `settings.json` has no `statusLine` command, so the token bridge is idle. The CLI summary DB has 66 conversations against 41 in the stale `history.json`.

| Field | Source path | Notes |
|---|---|---|
| Model, start, end | `~/.llm-usage-tracker/antigravity/live.json` | `active[]` and `recent[]`: `id`, `session` (HMAC, 16 hex), `model`, `startedAt`, `expiresAt` or `completedAt`. This host: 5 active, 37 recent, 2 distinct models. |
| Duration | `invocations.json` `calls[]` | `model`, `completedAt`, `durationMs`. Cap 100, all populated here. Wall clock includes post-hook startup (about 30–45 ms). No tokens. |
| What the monitor keeps | `antigravity-live.ts` | `started` until the hook expiry (15 min) and `completed` from the last 5 minutes, with `startedAt`. No failure, no tool kind. UI poll is 4 seconds. |
| Latest call tokens | `analytics.json` `cli.lastCall` | One status-line snapshot: model, input, output, cache read, cache write, `observedAt`. Cache totals exist only here. Dated when the status line arrived. |
| Session totals | `session.json` | One CLI session: `model`, cumulative `inputTokens` / `outputTokens`, `contextPercent`, `observedAt`. |
| Daily model tokens | `analytics.json` `cli.byModel`, `cli.daily` | Deltas counted only when the interval started and ended on the same model; otherwise `unattributed`. |
| Steps, not tokens | `history.json`; `conversation_summaries.db` | App, IDE, CLI. Collector reads `conversation_id`, `step_count`, `last_modified_time`. This snapshot: 41 conversations, 20,685 steps. |
| Tool call | CLI `brain/**/transcript.jsonl` | 28 files. Sample of 801 lines: `PLANNER_RESPONSE` (265) has `model`, `input_tokens`, `cache_read_tokens`, `output_tokens`, `tool_calls[]` (`name`, `args`), `thinking`, `created_at`, `step_index`. No duration and no cache-write field. `USER_INPUT`, `GENERIC`, and `SYSTEM_MESSAGE` have no token fields. Unread by design. |
| Subagent columns | `conversation_summaries` | `parent_conversation_id`, `nesting_depth`, `agent_name`, `group_id`, plus `conversation_parents(conversation_id, parent_id)`. Present and empty: 0 parents in 42 app rows and 66 CLI rows; depth is 0. |
| Skill | — | No skill field in the hook payload, the published JSON, the summary columns, or the sampled transcript keys. |
| Quota pools | `quota.json` | Four pools: `gemini-weekly`, `gemini-5h`, `3p-weekly`, `3p-5h`. Each has `remainingPercent`, `remainingAmount` (null here), `resetTime` (null on both `3p-*` pools), `disabled`. The reader publishes the label "Antigravity account". No history. `quota_watch.py` repeats at 60 seconds or more; the UI suggests 120 seconds. |

The hook reads only `conversationId`, `invocationNum`, `initialNumSteps`, and `modelName`, then stores an HMAC. That session id cannot be joined to `parent_conversation_id` or to a `brain/<id>/` transcript. A populated parent column would still not attach a live call to an orchestrator.

## Gaps versus Claude Code transcripts

Claude Code stores one `message.usage` per assistant API response (`input_tokens`, `output_tokens`, cache read, cache write), deduped by `message.id`, with `sessionId` and a timestamp. Subagent files carry the parent session id on every line. Tool-use and tool-result blocks sit in the same JSONL.

Grok's closest token row is the user turn in `usage.json`. Inner `modelCalls` are a count. Live tool rows have a name and, only in analytics, a duration. They have no input, result, or token split. `apiDurationMs` exists on `turn_completed` and is unread. There is no parent id.

Antigravity's closest token row is each `PLANNER_RESPONSE` in the CLI transcript, including `tool_calls[].name` and `args`, and the tracker does not read it. The live path is model plus duration only. App and IDE history stay step counts. Neither provider records a skill on a call, and neither live feed can show an orchestrator, a child agent, a model, and one model call as separate linked rows.
