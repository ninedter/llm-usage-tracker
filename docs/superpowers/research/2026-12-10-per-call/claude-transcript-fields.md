# C1: Claude Code transcript field inventory (for per-call tracker storage)

Method: python/json key inspection only; all text redacted. Sources: main session 383bd4af-... (llm-usage-tracker slug; CC v2.1.341; 999 lines, 6 subagents), plus a corpus scan of ~543k lines across all of ~/.claude/projects (versions 2.1.170..2.1.341, 1,636 subagent meta files, 1,156 workflow files). Note: the "Claude Code version" is on every row as `version`. Field names are stable across the corpus unless a row says "newer only".

## 0. File layout
| Path | Content |
|---|---|
| `<slug>/<sessionId>.jsonl` | main stream (`isSidechain:false`) |
| `<slug>/<sessionId>/subagents/agent-<agentId>.jsonl` | one subagent transcript (rows have `agentId`, `isSidechain:true`, same `sessionId` as parent) |
| `.../subagents/agent-<agentId>.meta.json` | subagent metadata (section 4). Depth-2 subagents are FLAT in the same folder (`parentAgentId` in meta), not nested in subfolders |
| `<sessionId>/subagents/workflows/wf_<runId>/agent-<id>.{jsonl,meta.json}` | agents of a Workflow-tool run (`agentType: workflow-subagent`) |
| `<sessionId>/workflows/wf_<runId>.json` | workflow summary: runId, taskId, workflowName, status, agentCount, durationMs, totalTokens, totalToolCalls, defaultModel, phases[], workflowProgress[], logs[], script/scriptPath, result |
| `<sessionId>/tool-results/*.txt` | spilled large tool outputs |
Row types in main stream: user, assistant, system, attachment, plus bookkeeping rows without uuid: api-request, api-request-blob, api-request-shape, api-request-route, data-flow-records, last-prompt, mode, permission-mode, session-owner, atis-latch, ai-title, tools-used, queue-operation, file-history-snapshot.
Common envelope on uuid rows: parentUuid, isSidechain, uuid, timestamp (ISO ms UTC), sessionId (also `session_id` on some), version, cwd, gitBranch, entrypoint (cli / claude-desktop), userType, dataFlowOn, (subagent) agentId, toolLimits.

## 1. Per model call (type=assistant)
| Field | JSON path | Example | Notes |
|---|---|---|---|
| message id | `message.id` | msg_011Chs... | THE call key. One API call is written as 1..N rows (one per content block). Synthetic rows use a plain UUID here |
| model | `message.model` | claude-opus-5-5 | corpus: opus-5-5, opus-5, sonnet-5, sonnet-5-5, opus-4-8, fable-5/-5-1/-5-2, mythos-5-2, haiku-5-5, haiku-4-5-20251001, opus-4-6/4-7, `<synthetic>` (101 rows, usage all 0) |
| requested model | `requestedModel` | claude-opus-5-5 | newer only; may differ from message.model on fallback |
| input | `message.usage.input_tokens` | 4 | uncached input only (tiny when caching works) |
| output | `usage.output_tokens` | 1031 | includes thinking |
| thinking | `usage.output_tokens_details.thinking_tokens` | 385 | newer only; also `thinkingDurationMs` on the row (1887) |
| cache read | `usage.cache_read_input_tokens` | 63502 | |
| cache write | `usage.cache_creation_input_tokens` | 5036 | |
| cache write split | `usage.cache_creation.ephemeral_1h_input_tokens` / `ephemeral_5m_input_tokens` | 5036 / 0 | sums to cache_creation_input_tokens; 1h vs 5m price differs. `promptCacheRequested` on row = "1h" |
| server tools | `usage.server_tool_use.{web_search_requests,web_fetch_requests}` | 0/0 | null on synthetic |
| tier/speed/geo | `usage.service_tier`, `usage.speed`, `usage.inference_geo` | standard / standard / global | null on synthetic |
| iterations | `usage.iterations[]` | one entry {type:"message", input_tokens, output_tokens, cache_*, cache_creation{}} | mirrors usage per internal iteration; usually 1 entry. Do not add it to the top-level usage (double count) |
| other | `usage.fallback_credit` (null), `message.stop_details`, `message.context_management`, `message.diagnostics`, `message.input_transformations` | null/[] | |
| request id | `requestId` | req_011Chs... | 1:1 with message.id (verified: 66/66). Two rows lacked requestId: synthetic `closesQuietTurn` rows |
| request ref | `requestRef` | uuid | equals `api-request.id` (the pre-call record, see latency) |
| stop reason | `message.stop_reason` | tool_use / end_turn | corpus: tool_use 125,898; end_turn 3,946; null 36,086; refusal 87; stop_sequence 72. null = interrupted/partial rows and non-final blocks in OLD versions; in v2.1.341 every row of a call carries the final stop_reason (one null: interrupted thinking-only row) |
| block order | `apiBlockIndex` | 0,1,2 | order of content block within the call (newer only) |
| ids | `uuid`, `parentUuid` | | rows of one call chain via parentUuid (block1 -> block2) |
| time | `timestamp` | 2026-12-10T11:38:38.631Z | |
| effort | `effort`, `perTurnEffort` | xhigh | newer only |
| who | `madeBy` | model / other | "other" on synthetic rows |
| advisor | `advisorModel` | claude-opus-5-5 | |
| classifier | `serverClassifierRequest` | uuid | auto-mode classifier request id |
| attribution | `attributionSkill`, `attributionPlugin`, `attributionAgent` (subagents), `attributionMcpServer`, `attributionMcpTool` | superpowers:brainstorming / superpowers | see section 3 |
| streaming timing | `toolInputStreamMs` (on tool_result rows), `thinkingDurationMs` | 1598 | |

### Streaming duplicates (critical)
- A call with k content blocks (thinking, text, tool_use x n) = k assistant rows sharing message.id, requestId, usage. In 22,623 multi-row calls across the corpus the usage numbers were IDENTICAL on every row (no growing output_tokens). In 13 calls (old versions) all rows had stop_reason null.
- So: DEDUPE BY message.id, take usage once. Summing rows overcounts: in session 383bd 139 rows = 58 unique ids (+ rows with no requestId). The existing claude-transcript.ts must dedupe on message.id (verify).
- Subagent files repeat the same rule; the same call is NOT repeated in parent and child file.

### Per-call latency
- Preferred: `api-request` bookkeeping row (type=api-request, `id` == assistant.requestRef, `timestamp` = request start, `params.model`, `params.betas`, `params.thinking`, `params.max_tokens`, `params.output_config.effort`, `querySource` = repl_main_thread, `shapeHash`, `requestDigest`, `keep`, `tail`, `cacheControl[]`). Latency to first block = min(row.timestamp of the call) - api-request.timestamp (observed 1.4-10s); total = max(row.timestamp) - api-request.timestamp (observed 1.9-11s). Verified 64/64 calls matched.
- Fallback when no api-request row (old versions, subagents partly): previous record's timestamp (the triggering tool_result/user row) to the last assistant row of that message.id. This includes tool/hook latency only if something sits in between, so it is an upper bound.
- Output speed = output_tokens / (last_row_ts - first_row_ts) is unreliable (rows are written at block end).

## 2. Turns and system records
| Record | Path / keys | Notes |
|---|---|---|
| turn start | `type=user`, `message.content` is a string (typed prompt) with `promptId`, `permissionMode`, `origin.kind` (human / peer / ...), `promptSource` (typed), `turnOrigin`, `turnPromptId`, `turnPosition.{promptIndex,turnIndex}` | newer only for turn* fields. Tool results are user rows whose content is a list of tool_result blocks, NOT turn starts |
| other turn triggers | `attachment.type=queued_command` (`prompt`, `origin.{kind:peer, from, senderTaskId, handback, handbackReportText, name, handbackToolUseId}`, `commandMode`, `isMeta:true`) plus `queue-operation` rows (operation enqueue/dequeue/remove) | async subagent handback and background-task notifications arrive here |
| turn end | `system` subtype `turn_duration`: `durationMs` (173766), `messageCount` (126), `isMeta` | one per user-visible turn (759 corpus-wide); also last assistant has `stop_reason=end_turn` |
| stop hooks | `system/stop_hook_summary`: `hookCount`, `hookInfos[{command, durationMs}]`, `hookErrors`, `failedHookErrorIndexes`, `hookAdditionalContext`, `preventedContinuation`, `stopReason`, `hasOutput`, `level`, `toolUseID` | hook name = command string (path), no friendly name |
| per-hook runs | `attachment/hook_success` (`hookName`, `hookEvent`, `toolUseID`, `command`, `exitCode`, `durationMs`, stdout/stderr/content), `attachment/hook_non_blocking_error` (37k in corpus), `hook_additional_context`, `hook_system_message`, `hook_cancelled` | 197 hook_success in one 1k-line session: our own tracker hook shows up here with durationMs |
| compaction | `system/compact_boundary`: `content:"Conversation compacted"`, `logicalParentUuid`, `compactMetadata.{trigger(auto/manual), preTokens, postTokens, durationMs, cumulativeDroppedTokens, preservedSegment, preservedMessages, preCompactDiscoveredTools}`; followed by a user row with `isCompactSummary:true`, `isVisibleInTranscriptOnly:true` | 57 in corpus. preTokens = context size when compaction fired (1,001,146 example) |
| API errors | `system/api_error`: `error.{status,message,formatted,isNetworkDown,rateLimits}`, `retryAttempt`, `maxRetries`, `retryInMs`, `source:"request_retry"` (262) ; final failure = assistant row `message.model:"<synthetic>"`, `isApiErrorMessage:true`, `error:"server_error"` (or other), optional `apiError:"connection_failed"` | synthetic rows have zero usage; exclude from model breakdown |
| refusal fallback | `system/model_refusal_fallback`: `originalModel`, `fallbackModel`, `trigger:refusal`, `apiRefusalCategory`, `requestId`, `retractedMessageUuids[]` | assistant rows with stop_reason `refusal` were retracted: usage was still billed |
| other | `away_summary` (content), `informational`, `local_command`, `permission_retry` (commands[]) | |
| interrupt | user row `rowSource:"harness"` + `interruptedMessageId` | |
| session meta | `ai-title.aiTitle`, `last-prompt`, `mode`, `permission-mode`, `session-owner{accountUuid,organizationUuid,via}`, `api-request-route{provider,credential}` | account/org ids present: treat as sensitive; do not sync |

## 3. Skills
| Aspect | Where | Notes |
|---|---|---|
| invocation | assistant `message.content[]` block `{type:tool_use, name:"Skill", id, input:{skill:"superpowers:brainstorming"}, caller:{type:"direct"}}` | input keys: `skill`, optional `args`. 221 in corpus |
| immediate result | user row `toolUseResult:{success:true, commandName:"<skill>"}` + tool_result content (short, len 42) | |
| skill text | NEXT user row with `isMeta:true`, `sourceToolUseID == Skill tool_use.id`, `message.content=[{type:text}]` (15,065 chars for the example) | this is the loaded SKILL.md; size = skill text bytes |
| user-typed slash skill | `attachment/skill_mention {skillName}` before the turn | |
| after compaction | `attachment/invoked_skills {skills:[{name, path:"plugin:<plugin>:<skill>", content}]}` | re-injection of invoked skills |
| listing | `attachment/skill_listing {skillCount:245, names[], digests[], content, isInitial}` | catalogue of available skills (size of the listing is a fixed context tax) |
| attribution | EVERY assistant row after a skill load carries `attributionSkill` + `attributionPlugin` (48 of 139 rows in the sample, only while the skill was active); rows inside subagents spawned during it also carry `attributionSkill` | best signal for "tokens burned under skill X": group calls by attributionSkill. Skill active window is inferred by the harness, not an explicit end marker |
| MCP | `attributionMcpServer:"claude.ai Notion"`, `attributionMcpTool:"notion-get-context"` on the assistant rows after an MCP call | |
Who invoked: the Skill tool_use lives in the file of the calling agent (main or subagent file); the subagent's `attributionAgent` names its own agentType.

## 4. Subagents
agent-*.meta.json (union over 1,636 files; always: agentType, spawnDepth):
| Key | Example | Notes |
|---|---|---|
| agentType | general-purpose / web-fetch / Explore / Plan / workflow-subagent / feature-dev:code-reviewer / custom names | |
| description | task description | free text, redact |
| toolUseId | toolu_01... | == parent's `Agent` tool_use.id (verified 6/6): the parent link |
| spawnDepth | 1 / 2 | 27 depth-2 files in corpus |
| parentAgentId | a9ba2a640cbca222f | only on depth-2: the spawning subagent (its file is in the same folder). Depth-1 parent = main session |
| model | haiku / sonnet / opus / fable / full ids (claude-haiku-5-5, claude-mythos-5-2) | REQUESTED alias or id, not authoritative; real model per call is `message.model` in the subagent file (and `toolUseResult.resolvedModel`) |
| requestShape | foreground / background | background = async (`run_in_background`); also `requestNonInteractive` bool |
| isBuiltIn, launchedOnNamedModel, modelNotNamed, launchedWithDefaults, pickedEffortModel | | `pickedEffortModel` = the orchestrator model; `modelNotNamed:true` = agent definition chose the model (web-fetch -> haiku) |
| finished | true | present only on finished foreground agents (433) |
| workflowPhase, inWorkflowRun | "Fix again", true | workflow agents (80) |
Parent-side links:
- Parent tool_use: `Agent` (corpus 1,263; older name may differ) with `input.{description, subagent_type, run_in_background, prompt}` (+ optional model).
- Foreground result row: `toolUseResult.{status:"completed", agentId, agentType, resolvedModel, totalDurationMs, totalTokens, totalToolUseCount, usage{...}, toolStats{readCount,searchCount,bashCount,editFileCount,linesAdded,linesRemoved,otherToolCount}, toolsUsed[], prompt, content[], handback, handbackReport{text,toolUseId}, canContinueAgent}`; row has `sourceToolAssistantUUID` = uuid of the assistant row holding the tool_use, and message tool_result `tool_use_id`.
- Background result row: `toolUseResult.{isAsync:true, status:"async_launched", agentId, description, resolvedModel, outputFile, canReadOutputFile, prompt}`; the final report returns later as `attachment/queued_command` with `origin.{kind:peer, from:<agentId>, handbackToolUseId, name}`; `attachment/task_status {taskId, taskType:local_agent, status, outputFilePath}` for progress.
- Subagent file side: every row has `agentId` and `isSidechain:true`; the first row is a user row with `parentUuid:null` and the task prompt string (`promptId`, `brief`); there is NO parentToolUseID field in this version. Link = meta.toolUseId or toolUseResult.agentId (both verified).
- TRAP: `toolUseResult.usage` and `totalTokens` are the LAST call's usage only (e.g. usage 2/74366/31915/7504 -> totalTokens 113787 = sum of that one call = context size at the end + output), NOT cumulative cost. Real cost = sum over unique message.id in the subagent file. totalToolUseCount (10) can exceed unique calls (3) because of parallel tool use.
- Workflow agents: files under subagents/workflows/wf_<runId>/, `attributionAgent:"workflow-subagent"`, runId links to `<session>/workflows/wf_<runId>.json` (agentCount, totalTokens, totalToolCalls, durationMs, workflowName, phases).
- Subagent model per call: `message.model` (corpus example: claude-haiku-5-5 for web-fetch; claude-sonnet-5-5 for general-purpose launched on "sonnet").

## 5. Tool calls
| Item | Path | Notes |
|---|---|---|
| tool_use | assistant content block `{type, id:toolu_..., name, input, caller:{type:"direct"}}` | all 34,854 sampled callers are "direct". Names: Bash 23k, Edit, mcp__* (2.7k), Read, Agent, Write, TaskUpdate, ToolSearch, TaskCreate, Skill, SendMessage, WebFetch, WebSearch, Workflow, Monitor, ... MCP naming = `mcp__<server>__<tool>` (server may contain claude_ai_Notion style); also `attributionMcpServer/Tool` |
| input keys | Bash {command, description, (timeout, run_in_background)}; Skill {skill}; Agent {description, subagent_type, run_in_background, prompt}; MCP: tool-specific | log keys/sizes only; `wireToolInputs` on the result row duplicates inputs (do not store) |
| tool_result | next user row, `message.content[]` `{type:tool_result, tool_use_id, content, is_error}` | `is_error:true` appears 2,138 times in corpus; content is a string for errors, `toolUseResult` is a bare string then |
| result link | `sourceToolAssistantUUID` (assistant uuid) + `tool_use_id`; `parentUuid` = assistant row | parallel tools: several tool_result user rows with the same sourceToolAssistantUUID |
| duration | NO universal field. Compute `tool_result row.timestamp - tool_use assistant row.timestamp` (Skill 0.17s, Bash 0.2-3.3s, WebSearch 5-6s, Agent foreground 56.5s). Caveat: assistant row timestamp is written at block end and permission prompts are included. Native fields: WebSearch `toolUseResult.durationSeconds`; Agent `toolUseResult.totalDurationMs`; hook `attachment.durationMs`; `toolInputStreamMs` (model streaming the tool input) | |
| toolUseResult shapes | Bash {stdout,stderr,interrupted,isImage,noOutputExpected,(backgroundTaskId,backgroundOutputPath),(bashEditDiff)}; WebSearch {query,results,durationSeconds,searchCount}; Read {type,file}; Skill {success,commandName}; ToolSearch {matches,query,total_deferred_tools}; MCP: `mcpMeta` (server info) + structuredContent | |
| permission | `permissionDecision:{decision:accept, source:config, reasonType:classifier}`, `toolResultScreened`, `serverClassifierContext` | approval latency not recorded separately |
| background bash | result has `backgroundTaskId`; completion later via queued_command / task notification | |
| big outputs | `<session>/tool-results/*.txt`; `attachment/read_truncation_notice` | |

## 6. Context
- No explicit "context window size" field exists. Context fill of a call = `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` (sample: 4+63502+5036 = 68,542). Window size must come from a model table (not in the file); `params.betas` / `[1m]` is not recorded reliably.
- `attachment/total_tokens_reminder {text:"<total_tokens>15000000 tokens left</total_tokens>"}` (11.5k in corpus): remaining-budget text in newer versions; parse to a number as a budget hint.
- `compactMetadata.preTokens/postTokens/cumulativeDroppedTokens` give fill before/after compaction.
- `api-request.params.context_management.edits` (context editing config), `thinking_drop` attachments (thinking blocks dropped from the wire).
- Injection attachments (bytes = JSON length of the field in `attachment`, or `rendered[].content` which is exactly what the model saw): environment, date/date_change, model, session_context (git status), instructions (CLAUDE.md files[].content), nested_memory (path+content), skill_listing (content), deferred_tools_delta / deferred_tools_record, agent_listing_delta, mcp_instructions_delta (addedBlocks), auto_mode, prompt_snapshot (systemPrompt[]), command_permissions, silent_turn_reminder, task_reminder, batching_reminder_sent, bash_output_audience_note, edited_text_file (snippet), file / at_mention_reference / directory / selected_lines_in_diff (user-attached), compact_file_reference, invoked_skills, plan_mode(+exit), ultra_effort_enter/exit, hook_additional_context, queued_command. Corpus counts: hook_non_blocking_error 37.6k, hook_success 28k, total_tokens_reminder 11.5k, skill_listing 2k. `rendered[]` + `renderedRole` give the exact injected text for byte counting; for ones without `rendered`, measure the attachment payload.
- `api-request-shape` (system + tools definitions, keyed by `shapeHash`) and `api-request-blob` (message blobs keyed by `hash`) allow computing system-prompt/tool-schema sizes per request.

## 7. Versions and quota-burn fields
- `version` (CC release, e.g. 2.1.341) on every row; corpus 2.1.170-2.1.341. Field availability differs by version (turnPosition, apiBlockIndex, requestRef, effort, output_tokens_details, attributionAgent are newer): parse defensively.
- `entrypoint` (cli / claude-desktop), `gitBranch`, `cwd`, `userType`, `permissionMode`.
- For "who burned the most quota": group deduped calls by (sessionId, agentId or main, message.model, attributionSkill, attributionMcpServer). Weight tokens by model: cache_read is cheap, cache_creation and output expensive; quota burn is NOT proportional to total tokens. `speed` and `service_tier` could matter (fast mode). `<synthetic>` has zero usage.
- Machine: not in transcript; add collector machine id.

## 8. What the tracker could add
Per call (key sessionId + agentId + message.id): model, requestedModel, usage (input/output/thinking/cache_read/cache_write_5m/cache_write_1h), service_tier, speed, stop_reason, effort, requestId, started_at (api-request ts), first_block_ts, ended_ts, latency_ms, context_fill, attributionSkill/Plugin/Mcp, tool_use ids it emitted, version.
Per tool call: tool_use id, name, input key list + byte size (no content), caller, started/ended ts, duration_ms, is_error, result bytes, mcp server/tool, parent call message.id, permission decision.
Per turn: promptId, origin kind, turnIndex, human vs peer vs queued, turn_duration.durationMs, messageCount, calls and tokens rolled up, stop-hook total durationMs and per-hook durations, end reason.
Per subagent: agentId, parentAgentId (null for main) + parent tool_use id (meta.toolUseId), agentType, description (redacted or hashed), requestShape (background/foreground), spawnDepth, requested vs resolved model, call count, summed tokens by model, start/end ts, totalDurationMs, toolStats, workflow run id / phase, finished flag.
Per skill: invocation (tool_use id, skill name, plugin, calling agent, ts), loaded text bytes (isMeta row), tokens of all calls attributed (attributionSkill), listing size (fixed tax), skill_mention vs tool-invoked.
Per session: compaction events (preTokens/postTokens/trigger), api_error retries, refusal fallbacks, hook latency totals, injected attachment bytes by type.

## 9. Traps
1. Streaming duplicates: dedupe by message.id (all rows repeat identical usage); never sum rows.
2. stop_reason null: old-version partial/interrupted rows; take the last non-null across rows; one-row calls may be null if interrupted. Do not treat null as in-progress forever.
3. `<synthetic>` model rows (API error, quiet-turn close): usage zeros, `isApiErrorMessage`; exclude from model tables but count as errors.
4. toolUseResult.usage/totalTokens on Agent results are last-call, not cumulative; sum the subagent file instead. Subagent tokens are NOT also inside the parent's rows (no double counting), but the parent's Agent tool_result time includes the child's wall time (nested durations).
5. Refusal-retracted and retried calls (`model_refusal_fallback`): billed but their rows may be marked retracted; fallback model differs from requested.
6. `usage.iterations[]` mirrors the totals; adding it double counts.
7. api-request bookkeeping rows have no uuid/parentUuid and may be missing in older files or subagents; latency fallback is approximate.
8. Compaction: after compact_boundary the same uuids can be re-listed (`preservedMessages`) and `isCompactSummary` user rows are synthetic; `parentUuid` is null with `logicalParentUuid` pointing back.
9. Files are append-only and rewritten sections are possible (file-history-snapshot with isSnapshotUpdate); the watcher already recomputes whole groups (REPLACE upsert) which is the right approach.
10. Sensitive: `session-owner` (account/org uuids), `session_context` (user email, git status), `instructions` (CLAUDE.md text), `wireToolInputs`, `mcpMeta.structuredContent`, tool_result content. Sync only numbers, names and sizes.
11. Subagent model alias in meta (`sonnet`) is not the real model id; use message.model.
12. Version skew: attributionAgent/apiBlockIndex/requestRef/effort exist only in new versions; the Task tool in old versions was named differently (Agent 1,263 in corpus).
