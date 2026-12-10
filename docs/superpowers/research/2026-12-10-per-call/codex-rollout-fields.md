# C2 · What Codex rollouts record

**Codex records token usage per model response, explicit parent links for native subagents, and structured timing for many completed tools.** The sampled rollouts also carry quota snapshots, but those snapshots cannot tell the tracker how much quota a particular response consumed.

I inspected six rollouts in depth: one interactive TUI session, one `codex exec` session, one Desktop orchestrator, one native subagent, and two automatic approval-review threads. I scanned 86 rollout files for event names and rate-window coverage. The detailed sample spans December 4–10, 2026 and CLI versions `0.173.0-alpha.4.1` and `0.174.0`. The archive contained no rollout files. All inspection was read-only.

The paths below are relative to one JSONL record. `$.type` identifies the record family, and `$.payload.type` identifies the event or response item where present.

## Session, turn, and parent metadata

| Field | JSON path | Example | Notes |
|---|---|---|---|
| Thread ID and session group | `session_meta` → `$.payload.{id,session_id}` | `"<redacted>"` | `id` identifies the rollout thread. For sampled roots, `session_id` equaled `id`. For sampled native children and approval-review threads, it matched the parent’s ID. |
| Originator and source | `session_meta` → `$.payload.{originator,source,thread_source}` | `codex-tui` / `cli` / `user`; `codex_exec` / `exec` / `user`; `Codex Desktop` / `vscode` / `user` | `source` can be a string or a nested object. `thread_source` distinguished `user`, `subagent`, and `guardian_review` in this sample. |
| Working directory, CLI, and provider | `session_meta` → `$.payload.{cwd,cli_version,model_provider}` | `"<redacted>"`, `0.174.0`, `openai` | Provider is session metadata. Model is recorded separately. |
| Native parent and fork lineage | `session_meta` → `$.payload.{parent_thread_id,forked_from_id}` and `$.payload.source.subagent.thread_spawn.parent_thread_id` | `"<redacted>"` | The sampled native child’s three IDs matched the Desktop parent’s `id`. Use `parent_thread_id` for the parent edge and retain `forked_from_id` as lineage metadata. The sampled `exec` had no parent or fork fields. |
| Native agent descriptors and inherited history | `session_meta` → `$.payload.{agent_path,agent_nickname,agent_role,multi_agent_version,subagent_history_start_ordinal}`; `$.payload.source.subagent.thread_spawn.{depth,agent_path,agent_nickname,agent_role}` | `v2`, ordinal `355`, labels `"<redacted>"` | The child rollout included an inherited prefix and a second `session_meta` belonging to the parent. Preserve the child’s identity and exclude inherited records from its activity totals. |
| Automatic approval-review parent | `session_meta` → `$.payload.{thread_source,parent_thread_id,session_id,source.subagent.other}` | `thread_source: "guardian_review"` | Both review rollouts linked to TUI parents. They used the nested `subagent.other` shape, so a parser that treats every `source.subagent` as delegated work would mix approval reviews into agent analytics. |
| Parent-side agent lifecycle | `event_msg/item_completed` → `$.payload.item` where `type = SubAgentActivity` | `kind: "started"`, `agent_thread_id: "<redacted>"` | Also observed `interacted` and `completed`, with `agent_path` and optional `model` and `reasoning_effort`. All 15 lifecycle items in the Desktop parent resolved to children whose metadata pointed back to it. |
| Turn model, reasoning, and permissions | `turn_context` → `$.payload.{turn_id,root_turn_id,model,effort,approval_policy,approvals_reviewer,sandbox_policy,permission_profile,file_system_sandbox_policy}` | `gpt-6.2-astra`, `ultra`, `on-request`, `auto_review`, `sandbox_policy.type: "workspace-write"` | Some records also had `active_permission_profile.id`. Join by `turn_id` for the model fallback. |
| Turn lineage | `event_msg/task_started` → `$.payload.turn_attribution.{turn_id,parent_turn_id,root_turn_id,turn_trigger,initiating_agent_path}` | `parent_turn_id: "<redacted>"` or `null` | `parent_turn_id` was populated in approval-review turns. It describes turn lineage alongside the thread-level parent edge. |

## Model usage and quota

| Field | JSON path | Example | Notes |
|---|---|---|---|
| Per-response accounting | `token_usage_record` → `$.payload.{thread_id,session_id,turn_id,root_turn_id,response_id,model,usage}` | `response_id: "<redacted>"`, `usage.input_tokens: 43613`, `usage.cached_input_tokens: 7296` | Best source for individual response usage. All 376 sampled records had a response ID unique within their rollout and joined to a turn context. The two sampled Desktop-format rollouts omitted `model` on these records, so use `turn_context.model` there. |
| Last usage and running totals | `event_msg/token_count` → `$.payload.info.{last_token_usage,total_token_usage}`; `token_usage_record` → `$.payload.{usage,turn_token_usage,thread_token_usage}` | `output_tokens: 195`, `total_tokens: 43808` | The observed usage fields were `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`, and `total_tokens`. Keep the provider’s reported components. Summing running totals would double-count usage. |
| Context limit and reasoning flag | `event_msg/token_count` → `$.payload.info.{model_context_window,last_usage_includes_reasoning}` | `258400`, boolean | `task_started` also recorded `model_context_window`. |
| Rate-window snapshot | `event_msg/token_count` → `$.payload.rate_limits.{limit_id,primary,secondary}`; each window has `used_percent`, `window_minutes`, `resets_at` | `limit_id: "codex"`, `primary.window_minutes: 10080`, `secondary: null` | `used_percent` is numeric and `resets_at` is an epoch timestamp in seconds. Every one of the **7,367** scanned `token_count` events carried a snapshot. Every observed snapshot had a weekly primary window and no secondary window. This corpus provides no coverage for a 5-hour snapshot or secondary-window change. |

| Detailed sample | Usage records | `token_count` snapshots | Changes in `used_percent` between consecutive snapshots |
|---|---:|---:|---:|
| Dec 10 interactive TUI | 9 | 9 | 1 |
| Dec 9 `codex exec` | 39 | 39 | 0 |
| Dec 4 Desktop orchestrator | 304 | 304 | 3 |
| Dec 4 native subagent | 6 | 6 | 1 |
| Dec 10 approval review, 20:30 | 2 | 2 | 0 |
| Dec 10 approval review, 15:30 | 16 | 16 | 3 |
| **Total** | **376** | **376** | **8 of 370 comparisons** |

The percentage stayed the same across all 39 `exec` snapshots while new response usage accumulated. In file order, `last_token_usage` matched `token_usage_record.usage` in 375 of 376 comparisons. The snapshot event has no `response_id`, and its timestamp came up to about 30 seconds after the corresponding usage record in the sampled ordered comparisons. Store quota as a time series of observations. Use per-response usage for agent and model attribution.

## Tools, skills, and timing

| Field | JSON path | Example | Notes |
|---|---|---|---|
| Function request and result | `response_item/function_call` → `$.payload.{name,namespace,call_id,arguments}`; `function_call_output` → `$.payload.{call_id,output}` | `spawn_agent`, `call_id: "<redacted>"`, `arguments: "<redacted>"` | `arguments` is a serialized string. Match the request and output by `call_id` within the thread. |
| Custom request and result | `response_item/custom_tool_call` → `$.payload.{name,call_id,input}`; `custom_tool_call_output` → `$.payload.{call_id,output}` | `exec`, `input: "<redacted>"`, `output: ["<redacted>"]` | The sampled `exec` rollout had 37 paired custom tool requests and 53 `CommandExecution` items. One model-facing tool request can cover multiple commands. |
| Shell execution | `event_msg/item_completed` → `$.payload.item` where `type = CommandExecution` | `exit_code: 0`, `duration: {"secs":0,"nanos":15015500}`, `command: ["<redacted>"]` | `id`, `process_id`, `status`, `command`, `cwd`, and `aggregated_output` are recorded. In the checked files, command item and process IDs did not match the model-facing `call_id`. |
| MCP completion | `event_msg/item_completed` → `$.payload.item` where `type = McpToolCall` | `server: "<redacted>"`, `tool: "<redacted>"`, `arguments: "<redacted>"`, `result: "<redacted>"` | Includes item ID, status and `duration.{secs,nanos}`. Observed results carried `isError`. |
| Patch or file change | `event_msg/item_completed` → `$.payload.item` where `type = FileChange` | `changes: {"<redacted>":"<redacted>"}` | Item ID, status, changes, stdout and stderr were present. Use the enclosing item timestamps for elapsed time. Changes can contain full file content or diffs. |
| Web search | `event_msg/item_completed` → `$.payload.item` where `type = Extension` and `kind = "web.search"` | `query: "<redacted>"`, `action: "<redacted>"`, `results: ["<redacted>"]` | Two such items were observed in the Desktop orchestrator. The enclosing item carries timing. |
| Legacy tool event names | `event_msg` → `$.payload.type` | None observed | The 86-file scan found zero `exec_command_begin/end`, `mcp_tool_call_begin/end`, `patch_apply_begin/end`, or `web_search_begin/end` events. The observed structured representation was `item_completed`. |
| Skills | `response_item/message` → `$.payload.content[*].text`; `CommandExecution` → `$.payload.item.command` | Skills catalog marker and `SKILL.md` references, content `"<redacted>"` | The TUI and Desktop samples contained catalog text and five successful `SKILL.md`-referencing commands between them. Those are clues for catalog exposure and file access. No dedicated skill load, invocation, or completion event was found. |
| Tool elapsed time | `event_msg/item_completed` → `$.payload.{started_at_ms,completed_at_ms}` or `$.payload.item.duration.{secs,nanos}` | `15 ms` from the item timestamps | Prefer structured duration where present, otherwise subtract the item timestamps. When only a matched request and output are available, their timestamps give an approximate interval. In the copied history, some pairs had identical JSONL timestamps even though their embedded `create_time` values differed. |
| Turn duration and first-token time | `event_msg/task_complete` → `$.payload.{turn_id,started_at,completed_at,duration_ms,time_to_first_token_ms}` | `duration_ms: 4766`, `time_to_first_token_ms: 4043` | Prefer `duration_ms`. Start and completion timestamps are in whole epoch seconds. Join `task_started`, `task_complete`, and `turn_aborted` by `turn_id` to track running and terminal states. |
| Model response latency | `token_usage_record` → `$.timestamp` and `$.payload.response_id` | Timestamp plus `response_id: "<redacted>"` | The usage record gives an observation time, with no request-start or latency field. Completed message and reasoning item timestamps describe those items. Consecutive response times can include tool work and queueing, so they do not measure model request latency. |

## What this supports in the tracker

**(a) Per-call detail.** Store one usage row per machine, thread and response ID, with the session group, turn, model and token breakdown. Store tool requests and outputs by `call_id` and structured execution items by their own item IDs. The rollout exposes input and result fields for several tool families. These can contain command lines, output, patches, file content, and MCP results, so any live detail view needs redaction before storage or sync.

**(b) Subagent attribution.** Join a native child’s `parent_thread_id` to the parent’s `session_meta.id` and corroborate it with `SubAgentActivity.agent_thread_id` when present. Preserve turn lineage when available and classify `guardian_review` separately. For independent `codex exec` and Herdr launches, collect an explicit launch-time correlation that links the orchestrator session and tool call to the child process or terminal and its eventual rollout ID. The sampled `exec` rollout exposed no such relationship.

**(c) Gaps.** The rollout alone cannot supply exact quota consumed per response, exact model request latency, reliable skill lifecycle state, or cross-process parentage. The sample supports completed-tool detail and turn-level live state. No `item_started` events were found, so reliable in-flight tool state may need another feed. Seconds-level append and collector delivery were outside this inspection and remain unverified.

