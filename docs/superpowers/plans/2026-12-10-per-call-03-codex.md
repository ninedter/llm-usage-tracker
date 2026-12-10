# Codex rollout telemetry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn Codex rollout appends into attributable calls, completed tool steps, turns and whole-account quota observations, including recoverable history.
**Architecture:** Extend the existing byte cursor and feed thread-owned records through a synchronous decoder into the Plan 1 store. Commit parser state, rows and totals together, retaining the legacy cumulative reader for files without exact records.
**Tech Stack:** TypeScript strict, Node fs, better-sqlite3, SQLite WAL, Vitest.
**Spec:** docs/superpowers/specs/2026-12-10-per-call-telemetry-design.md
**Contract:** docs/superpowers/plans/2026-12-10-per-call-00-contract.md
**Depends on:** Plan 1, `2026-12-10-per-call-01-foundation.md`.

## Global Constraints

- Keep the 4 s tail, 60 s discovery and local-only `codex_ingest` cursor. Keep the read-only Codex mount and Docker named database volume.
- Provider `openai`, local machine writes, prepared SQL, synchronous DB functions, INTEGER epoch milliseconds. Session and main agent IDs are both `codex:${threadId}`.
- Use the Plan 1 row types and idempotent stores. A missing optional measurement stays NULL. Flat-subscription cost is 0.
- Mask before storage and sync. Cap previews at 2,000 characters. Backfill everything still on disk, previews only for the last 30 days. Full text stays on the source machine.
- Quota is measured for the whole account. Preserve the observing thread. File observations never generate heartbeats.
- Use only synthetic fixtures. The earliest thread-owned exact record observed in this Mac’s sessions and 32 compressed archives was 2026-10-12 06:47:24.320 UTC, CLI `0.162.0-alpha.17.2`. This is an observed lower version than the six-file December sample. Detect the record itself on every version. The archive cannot establish the first upstream release.

## Review Focus

1. A child copies a second session header and parent activity. Tasks 1 and 6 test the ordinal boundary, child-first arrival and guardian classification.
2. A late exact response supersedes advancing and rebroadcast legacy counters. Tasks 2 and 6 test cross-append selection, totals and replay.
3. A legacy EOF cursor predates telemetry and a concurrent append straddles cutover. Task 7 tests restart, byte boundaries and preview age.
4. Weekly-only quota still moves on an otherwise duplicate count, with reset timestamps straddling a minute. Task 5 tests jitter, changed percentages and nullable windows.
5. A command item shares neither an ID nor a reliable response association with its surrounding function call. Task 4 tests nullable links, masking, byte references and multiple items.

---

## File Structure

- Modify `src/lib/providers/codex-rollout.ts:24–121` for first-header identity and physical JSONL coordinates. Preserve the public parsing, legacy totals (121–151) and event mapping (156–250).
- Create `src/lib/telemetry/codex-calls.ts` for Codex-specific decoding. Keep store logic shared with Plan 1.
- Modify `src/lib/providers/codex-ingest.ts:22–62,111–269` for transactional integration, provenance and resumable state.
- Modify `src/types/index.ts:347–354` and `src/lib/db.ts:263–271,752–770` for a nullable parser checkpoint on the existing cursor.
- Modify `src/lib/providers/codex-watcher.ts:7–75,90–177` for cutover discovery, replay and continued live delivery.
- Create `src/lib/telemetry/__tests__/codex-calls.test.ts` for synthetic record tests and `src/lib/telemetry/__tests__/codex-cutover.test.ts` for on-disk append/restart tests. Retain existing provider tests under `src/lib/__tests__/`.
- Modify `Dockerfile:16–18` for the runner Zstd capability assertion.
- Modify `docs/guide.md:501` for the user-visible release note.

Test setup: set `LLM_DATA_DIR` to a new temporary directory before dynamically importing the DB. Use synthetic IDs `p` (parent), `c` (child), `t` (turn), `r` (response). Build JSONL as `JSON.stringify({timestamp,ordinal,type,payload}) + "\n"`. Each assertion below reads actual decoder output or SQLite rows for the fixture. Use the field inventory in `docs/superpowers/research/2026-12-10-per-call/codex-rollout-fields.md`.

### Task 1: Preserve thread identity and physical source positions

**Files:** Modify `src/lib/providers/codex-rollout.ts:24–121`. Test: `src/lib/telemetry/__tests__/codex-calls.test.ts` (create on first use).
**Interfaces:** Consumes raw complete lines. Produces `readCodexLines(text: string, path: string, offset: number, line: number): Array<{record: unknown; ref: SourceRef}>` and extends `readSessionInfo(records: unknown[]): CodexSessionInfo | null` with parent_thread_id, history_start_ordinal and kind.

- [ ] **Step 1: Write the failing test** — `keeps the owner across copied metadata`. Use a UTF-8 child header at ordinal 0 with parent_thread_id=p, session_id=p and subagent_history_start_ordinal=5. Include a copied parent header, blank and malformed physical lines, inherited usage at ordinal 4 and child usage at ordinal 5. Repeat with thread_source=guardian_review and source.subagent.other.

```ts
expect(info).toMatchObject({thread_id:"c", parent_thread_id:"p", history_start_ordinal:5, kind:"work"})
expect(owned.map(x => x.record.ordinal)).toEqual([5])
expect(owned[0].ref).toEqual({path:"sessions/test.jsonl",offset:Buffer.byteLength(prefix),line:6})
expect(agent.kind).toBe(expectedKind) // "work" or "approval_review" for this case
expect(setAgentLink(agent.id, {...weakerLink, link_quality:"guess"})).toBe(false)
expect(readBackAgent.link_quality).toBe("exact")
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/codex-calls.test.ts -t "keeps the owner across copied metadata"`. Expect missing positioned reader and owner selection.
- [ ] **Step 3: Implement** `readCodexLines` in the rollout module. Count every newline and original UTF-8 byte, including skipped lines. Use 1-based physical lines and 0-based byte offsets. Use only the first owner header for identity. Produce `ownsCodexRecord(record: unknown, threadId: string, startOrdinal: number | null): boolean`: skip headers, foreign explicit thread IDs and ordinal < boundary (missing ordinal with a declared boundary is ambiguous, skip). Use the existing nested spawn parent fallback. Never infer a parent from session_id alone.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/codex-calls.test.ts`. Expect all tests green.
- [ ] **Step 5: Commit** — `git add src/lib/providers/codex-rollout.ts src/lib/telemetry/__tests__/codex-calls.test.ts` and `git commit -m "feat(codex): identify native rollout boundaries"`.

### Task 2: Decode response usage and advancing legacy counts

**Files:** Create `src/lib/telemetry/codex-calls.ts`. Move the unchanged ID helpers from `src/lib/providers/codex-ingest.ts:33–37` to `src/lib/providers/codex-rollout.ts:24–35` and import them from both consumers. Test: `src/lib/telemetry/__tests__/codex-calls.test.ts` (create on first use).
**Interfaces:** Consumes Task 1 positioned owner records and Plan 1 ModelCallRow. Produce `decodeCodexUsage(record: unknown, ref: SourceRef, state: CodexState, origin: RowOrigin): ModelCallRow | null`. Initialize via `newCodexState(threadId: string): CodexState`.

- [ ] **Step 1: Write the failing test** — `counts exact responses and advancing counters once`. Use turn_context for t/model m. Two identical last usages on cumulative total_tokens 111, 111, 222 must yield two deltas. Then supply an exact response twice, with payload.thread_id="c", session_id="p", turn_id="t", no model, usage input=100, cached=40, cache write=2, output=11, reasoning=3. Insert a turn_context for a different turn before the next event_msg/token_count. Give that count payload.info.model_context_window=258400 and no payload.turn_id. Test missing info and cumulative-only input separately.

```ts
expect(deltas.map(r => r.usage_quality)).toEqual(["delta","delta"])
expect(new Set(deltas.map(r => r.call_id)).size).toBe(2)
expect(exact).toMatchObject({call_id:"r",session_id:"codex:c",agent_id:"codex:c",turn_id:"codex:c:turn:t",model:"m",usage_quality:"exact",input_tokens:60,cache_read_tokens:40,cache_write_tokens:2,output_tokens:11,reasoning_tokens:3,latency_ms:null,skill:null})
expect(enriched).toMatchObject({...exact, context_window:258400})
expect(cumulativeOnlyCalls).toHaveLength(0)
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/codex-calls.test.ts -t "counts exact responses and advancing counters once"`. Expect decoder unavailable.
- [ ] **Step 3: Implement** `decodeCodexUsage` in the decoder. Keep serializable CodexState with owner, active turn/model, per-turn context, cumulative high-water mark, last response ID and exact-mode flag. For an advancing numeric total and valid last usage, delta ID = `${sessionId}:delta:${ref.offset}`; only emit in fallback mode. For calls, steps and turns derive session_id and agent_id exclusively via sessionIdFor(ownerThreadId) and agentIdFor(ownerThreadId), using the owner header. The usage payload session_id can identify a parent. Define one shared turnIdFor(sessionId: string, nativeTurnId: string): string returning `${sessionId}:turn:${nativeTurnId}`. Use it in all three decoders whenever a native turn is known. An exact row uses payload.usage and response_id, keyed by owner turn; explicit model wins, otherwise use matching context then existing "codex" fallback. Fresh input = max(0,input−cached); keep output inclusive of its reported reasoning subset. Never add reasoning twice. Use enclosing timestamp for ended_at, source_ref JSON, granularity call. Until a response has a measured window leave it NULL; on a count with a valid window, enrich the latest owned exact response awaiting a window and clear that pending ID. Preserve that ID across an intervening turn_context or restart, retaining its response identity and original ended_at. Use context window for deltas directly. Replay duplicate exact IDs through the shared upsert. Task 6 owns replacement of prior delta rows.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/codex-calls.test.ts`. Expect all tests green.
- [ ] **Step 5: Commit** — `git add src/lib/providers/codex-ingest.ts src/lib/providers/codex-rollout.ts src/lib/telemetry/codex-calls.ts src/lib/telemetry/__tests__/codex-calls.test.ts` and `git commit -m "feat(codex): decode per-response usage and legacy deltas"`.

### Task 3: Persist turn lifecycle across appends

**Files:** Modify `src/lib/telemetry/codex-calls.ts` (Task 2 state). Test: `src/lib/telemetry/__tests__/codex-calls.test.ts` (create on first use).
**Interfaces:** Consumes CodexState, TurnRow. Produces `decodeCodexTurn(record: unknown, state: CodexState, origin: RowOrigin): TurnRow | null`.

- [ ] **Step 1: Write the failing test** — `joins terminal events to their own start`. Feed task_started(t) with started_at=10, task_complete(t) with completed_at=15, duration_ms=4766 and time_to_first_token_ms=4043. Serialize/restore state between records. Abort a second distinct turn; omit TTFT.

```ts
expect(start).toMatchObject({turn_id:"codex:c:turn:t",started_at:10000,outcome:"running"})
expect(end).toMatchObject({turn_id:"codex:c:turn:t",session_id:"codex:c",agent_id:"codex:c",ended_at:15000,duration_ms:4766,ttft_ms:4043,outcome:"completed"})
expect(abort).toMatchObject({outcome:"aborted",ttft_ms:null})
expect(abort.turn_id).not.toBe(end.turn_id)
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/codex-calls.test.ts -t "joins terminal events to their own start"`. Expect missing turn decoder.
- [ ] **Step 3: Implement** `decodeCodexTurn` in codex-calls.ts. Use Task 2’s turnIdFor with the owner session and payload.turn_id. Prefer native seconds × 1000 then enclosing timestamp for the event endpoint. Carry start by ID, accept embedded started_at on terminal-only events, skip unmatched ends without a known start. Preserve missing timing as NULL and mark explicit completion errors as error. Persist upsertTurn for each transition in Task 6.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/codex-calls.test.ts`. Expect all tests green.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/codex-calls.ts src/lib/telemetry/__tests__/codex-calls.test.ts` and `git commit -m "feat(codex): decode turn timing and aborts"`.

### Task 4: Decode structured steps and masked previews

**Files:** Modify `src/lib/telemetry/codex-calls.ts` (positioned record decoding). Test: `src/lib/telemetry/__tests__/codex-calls.test.ts` (create on first use).
**Interfaces:** Consumes SourceRef, CodexState and `toPreview(value: unknown, max = 2000): { preview: string | null; bytes: number | null }`. Produces `decodeCodexStep(record: unknown, ref: SourceRef, state: CodexState, origin: RowOrigin, nowMs: number): ToolStepRow | null`.

- [ ] **Step 1: Write the failing test** — `keeps distinct tool items and masks detail`. Complete two CommandExecution items for one model-facing request; first exit_code=7 and duration={secs:1,nanos:15000000}. Add McpToolCall with result.isError=true, FileChange with a synthetic path, Extension kind=web.search with call_id but no id. Include a synthetic password=value and >2000 characters; repeat one item at age 30 days + 1 ms. Use payload.turn_id="t" on completed items. Feed one AgentMessage with synthetic secret-bearing text longer than 2000 characters; checkpoint, restore, then decode its exact usage. Feed a second usage preceded only by a foreign-turn reply.

```ts
expect(cmd).toMatchObject({step_id:"i1",session_id:"codex:c",agent_id:"codex:c",turn_id:"codex:c:turn:t",call_id:null,exit_code:7,duration_ms:1015,duration_source:"native",outcome:"error"})
expect(other.step_id).toBe("i2")
expect(mcp).toMatchObject({tool_name:"lookup",mcp_server:"catalog",outcome:"error"})
expect(JSON.parse(file.files_affected)).toEqual(["sample.ts"])
expect(search).toMatchObject({step_id:"w",tool_name:"web_search",duration_source:"timestamps"})
expect(cmd.input_preview.length).toBeLessThanOrEqual(2000)
expect(cmd.input_preview).not.toContain("password=value")
expect(old.input_preview).toBeNull()
expect(old.input_bytes).toEqual(cmd.input_bytes)
expect(replyCall.preview).toBe(toPreview(replyText).preview)
expect(replyCall.preview).toHaveLength(2000)
expect(JSON.parse(replyCall.source_ref!)).toEqual(replyRef)
expect(replyRef.offset).not.toBe(usageRef.offset)
expect(foreignOnlyCall.preview).toBeNull()
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/codex-calls.test.ts -t "keeps distinct tool items and masks detail"`. Expect missing decoder.
- [ ] **Step 3: Implement** `decodeCodexStep` in codex-calls.ts. Read event_msg/item_completed.payload.item; take item.id then item/enclosing call_id for step identity. Only set model call_id on an explicit response association. Prefer structured duration (round nanos to ms); else use nonnegative completed_at_ms−started_at_ms. Map explicit failed/cancelled/completed status, MCP isError and command exit code, else unknown. Preview command and aggregated_output, MCP arguments and result.content, FileChange masked path keys and stdout/stderr, web query and results. Never store raw change bodies or arbitrary envelopes. Count UTF-8 bytes before masking. Record relative path/offset/line; omit expired preview text. Use turnIdFor on the enclosing payload.turn_id for the step, including when call_id is NULL. Attach the reply preview to the ModelCallRow returned by decodeCodexUsage; decodeCodexStep continues to return only tool rows. For a reply preview, collect positions of completed AgentMessage items in the interval after the previous response accounting boundary. At token_usage_record consume the unique same-thread/same-turn candidate in that response interval, using only its public text content; discard candidates on turn change, ambiguity or after consumption. Prefer an explicit matching response_id when provided. Keep source_ref on the reply line when displaying its preview. Where association is unavailable keep NULL. Test a unique synthetic reply before its usage record across a restart, and a neighbouring reply from a different turn. Assert only the former yields masked, capped text. Do not stage raw replies or commands in cursor state; retain source positions for lookups.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/codex-calls.test.ts`. Expect all tests green.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/codex-calls.ts src/lib/telemetry/__tests__/codex-calls.test.ts` and `git commit -m "feat(codex): decode completed tools and masked detail"`.

### Task 5: Read quota independently of usage

**Files:** Modify `src/lib/telemetry/codex-calls.ts` (quota decoder). Test: `src/lib/telemetry/__tests__/codex-calls.test.ts` (create on first use).
**Interfaces:** Consumes token_count and Plan 1 QuotaSampleRow. Produces `decodeCodexQuota(record: unknown, threadId: string): QuotaSampleRow[]`, passed to `recordQuotaSample(s: QuotaSampleRow, opts?: { heartbeatMs?: number }, machineId?: string): boolean`.

- [ ] **Step 1: Write the failing test** — `samples weekly changes even on duplicate counts`. Stub `OpenAIClient.readCodexAuth()` to return accountId="acct-codex". Replay unchanged info with weekly primary 42%, reset seconds 1799999999 then 1800000001; then change usage to 43% with reset seconds still 1800000001. Set secondary=null, then supply a valid secondary 300-minute window with zero usage. Include a reading with info=null. Use distinct source timestamps. In a separate fixture, stub `OpenAIClient.readCodexAuth()` to return null and ingest the first weekly reading again.

```ts
expect(storedWeekly.map(s => [s.used_percent,s.resets_at])).toEqual([[42,1799999999000],[43,1800000001000]])
expect(storedWeekly.map(s => s.account_key)).toEqual(["acct-codex","acct-codex"])
expect(storedWeekly[0]).toMatchObject({provider:"openai",source:"rollout",thread_id:"c",window_key:"codex:10080m"})
expect(keysBeforeSecondary).toEqual(["codex:10080m"])
expect(secondary).toMatchObject({account_key:"acct-codex",window_key:"codex:300m",used_percent:0})
expect(fallbackWeekly).toMatchObject({account_key:"default",window_key:"codex:10080m",resets_at:1799999999000})
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/codex-calls.test.ts -t "samples weekly changes even on duplicate counts"`. Expect no rollout samples written.
- [ ] **Step 3: Implement** `decodeCodexQuota` in codex-calls.ts. Inspect primary and secondary separately on every owned count, before duplicate/empty usage exits. Accept finite percentages in [0,100] and positive integer minutes. Store raw epoch milliseconds (`reset_at * 1000`) without rounding; unknown reset stays NULL. Use the record timestamp for observed_at and the raw thread ID. Set `account_key = OpenAIClient.readCodexAuth()?.accountId ?? "default"` using the local Codex auth reader for both windows. Feed the store without heartbeat options; `recordQuotaSample` handles nearest-minute comparison.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/codex-calls.test.ts`. Expect all tests green.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/codex-calls.ts src/lib/telemetry/__tests__/codex-calls.test.ts` and `git commit -m "feat(codex): record rollout quota windows"`.

### Task 6: Commit telemetry, totals and checkpoint atomically

**Files:** Modify `src/lib/providers/codex-ingest.ts:33–62,111–269`, `src/lib/db.ts:263–271,752–770`, `src/types/index.ts:347–354`. Test: `src/lib/telemetry/__tests__/codex-cutover.test.ts` (create on first use).
**Interfaces:** Consumes Tasks 1–5; Plan 1 upsertModelCall, upsertToolStep, upsertTurn, recordQuotaSample, setAgentLink, setAgentFields, deriveTokenUsage and deleteSyncedRows. Extend `ingestRolloutFile(filePath: string, onEvent?: (e: AgentEvent) => void, opts?: { root: string; origin: RowOrigin; nowMs: number; untilByte?: number }): IngestResult`.

- [ ] **Step 1: Write the failing test** — `replaces fallback totals and rolls back failed appends`. Ingest child before parent, including copied parent activity; run a guardian through the same path in a separate parameterized case. In both cases set owner header id=c and parent_thread_id=p, exact payload thread_id=c, session_id=p and turn_id=t. Ingest a completed command and a completed turn with raw turn_id=t. Seed the parent with a distinct total and read it back after the child. Persist a fallback count and capture its deltaCallId. Seed the same key on another machine. Restart, append the exact response plus duplicate snapshot in separate writes. Inject a failing DB trigger before cursor update; drop it and retry. Include a missing file and an unchanged cumulative-only session.

```ts
expect(afterFailure).toEqual(beforeAppend) // includes rows, tombstones, totals, cursor and emitted events
expect(calls.map(r => [r.call_id,r.usage_quality])).toEqual([["r","exact"]])
// Read sync_deletions for table_name='model_calls' in this isolated fixture.
expect(callTombstones).toHaveLength(1)
expect(callTombstones[0]).toMatchObject({
  machine_id: LOCAL_MACHINE_ID, row_key: JSON.stringify(["openai", deltaCallId])
})
expect(remoteCallAfter).toEqual(remoteCallBefore)
expect(callTombstonesAfterExactReplay).toEqual(callTombstones) // includes deleted_at and sync_seq
for (const row of [calls[0], step, completedTurn]) {
  expect(row).toMatchObject({session_id:"codex:c",agent_id:"codex:c",turn_id:"codex:c:turn:t"})
}
expect(parentTotalAfter).toEqual(parentTotalBefore)
expect(total).toMatchObject({session_id:"codex:c",input_tokens:60,cache_read_tokens:40,output_tokens:11})
expect(child).toMatchObject({link_parent_session_id:"codex:p",link_parent_agent_id:"codex:p",launch_method:"native_subagent",link_quality:"exact"})
expect(agent.kind).toBe(expectedKind) // "work" or "approval_review" for this case
expect(setAgentLink(agent.id, {...weakerLink, link_quality:"guess"})).toBe(false)
expect(readBackAgent.link_quality).toBe("exact")
expect(frozenAfter).toEqual(frozenBefore)
expect(legacyCumulative.input_tokens).toBe(60)
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/codex-cutover.test.ts -t "replaces fallback totals and rolls back failed appends"`. Expect cursor lacks a durable decoder checkpoint and exact rows.
- [ ] **Step 3: Implement** the extended ingest function in codex-ingest.ts. Add nullable TEXT telemetry_state to codex_ingest via PRAGMA table_info guard. Preserve old callers and cursor fields. Persist version, physical next line, cutoff, ordinal boundary, decoder state and telemetry byte position; never copy source text. Read only complete lines through the actual number of bytes read (loop on short reads); a failed/short read before the intended boundary retries without lowering totals. Resolve SourceRef relative to CODEX_HOME, reject paths outside it. In one SQLite transaction create owner session/agent if missing, repair links even for existing agents, dispatch the decoders, then publish cursor. Plan 3 is the sole writer of Codex native_subagent links. Use the owner agent and the exact parent_thread_id edge. Plan 1 setAgentLink preserves an exact edge against weaker observations. Only call setAgentLink with a real parent; preserve cross-session parent_agent_id NULL. Set kind via setAgentFields; delegated counts must filter approval_review. Pass only owned records to legacy activity mapping and mask event text/paths before createEvent. Emit new-event callbacks after commit. On the first exact write, select call_id from model_calls for LOCAL_MACHINE_ID, provider openai, the owner session and usage_quality delta. Pass those keys to `deleteSyncedRows("model_calls", deltaIds.map(id => ["openai", id]), LOCAL_MACHINE_ID)`. This deletes each fallback call locally and records its sync_deletions tombstone. Keep the helper call, exact upsert, `deriveTokenUsage(sessionId,"openai")` and cursor update in the same outer transaction. Re-derive after subsequent changed exact rows. Never reapply cumulative totals to exact sessions. In fallback mode retain readTokenTotals semantics with model carried across chunks; cumulative-only sessions get zero calls. Leave missing files untouched. On unchanged replay assert sync_seq stability and no notifications.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/codex-cutover.test.ts`. Expect all tests green.
- [ ] **Step 5: Commit** — `git add src/lib/providers/codex-ingest.ts src/lib/db.ts src/types/index.ts src/lib/telemetry/__tests__/codex-cutover.test.ts` and `git commit -m "feat(codex): derive exact totals so child-thread totals go down"`.

### Task 7: Backfill history and resume the four-second tail

**Files:** Modify `src/lib/providers/codex-watcher.ts:7–75,90–177`, `src/lib/providers/codex-ingest.ts:111–269`, `Dockerfile:16–18` (runner capability assertion) and `docs/guide.md:501`. Test: `src/lib/telemetry/__tests__/codex-cutover.test.ts` (create on first use).
**Interfaces:** Consumes extended ingestRolloutFile. Preserve `startCodexWatcher(opts?: { intervalMs?: number; backfillDays?: number }): () => void` and `pollOnce(sessionsDir: string, sinceMs?: number, opts?: { broadcast?: boolean; files?: string[] }): number`.

- [ ] **Step 1: Write the failing test** — `backfills past legacy EOF then tails an append once`. Seed an old-format cursor at EOF, a 91-day-old file, previews dated exactly 30 days and one millisecond older, and a frozen session with absent source. Start with fake timers, append the second half of a UTF-8 JSONL record after the initial scan, restart and run a 4000 ms tick. Verify a quiet historical replay and unchanged existing events. In a separate temporary root containing only archived_sessions, write rollout-sample.jsonl.zst with node:zlib.zstdCompressSync over synthetic UTF-8 JSONL. Await archive processing, repeat discovery after restart, and assert one stored response and stable sync_seq. Truncate a second compressed fixture and verify its cursor stays retryable.

```ts
expect(archiveCalls).toHaveLength(1)
expect(archiveCalls[0]).toMatchObject({call_id:"archive-r",origin:"backfill"})
expect(JSON.parse(archiveCalls[0].source_ref!)).toEqual({path:"archived_sessions/rollout-sample.jsonl.zst",offset:Buffer.byteLength(archivePrefix),line:2})
expect(archiveSeqAfterRestart).toBe(archiveSeqBeforeRestart)
expect(corruptCursor?.status).not.toBe("done")
expect(oldCall).toMatchObject({origin:"backfill",preview:null})
expect(boundaryCall.preview).toBeTruthy()
expect(historyEventBroadcasts).toHaveLength(0)
expect(liveCalls.map(x => x.origin)).toEqual(["live"])
expect(replayedSyncSeq).toBe(firstSyncSeq)
expect(missingSessionTotalsAfter).toEqual(missingSessionTotalsBefore)
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/codex-cutover.test.ts -t "backfills past legacy EOF then tails an append once"`. Expect current watcher skips old files and preexisting EOF cursors.
- [ ] **Step 3: Implement** cutover in startCodexWatcher/pollOnce. On first telemetry discovery snapshot the complete-line EOF of existing files, using plain rollout-*.jsonl under sessions. Recognize a home with only archived_sessions. Discover rollout-*.jsonl.zst in archived_sessions at startup and on full discovery. Process archives on a separate async backfill queue, outside the plain file tail.

  **Archive reader.** In codex-ingest.ts add `ingestArchivedRollout(filePath: string, root: string, nowMs: number): Promise<IngestResult>`. Stream through `createReadStream(filePath).pipe(createZstdDecompress())` with error propagation from both streams. Reuse the positioned line decoder across decompressed chunks, preserving incomplete lines and split UTF-8 bytes. Store the original archive path and decompressed byte offset and line in SourceRef (Plan 6 must stream-decompress to this position for local detail). Checkpoint complete batches as backfill; on retry replay from frame start and skip committed decompressed bytes. Publish done only after successful decoder EOF; skip unchanged completed archives by compressed size/mtime. Archived bytes always remain backfill, including archives discovered later.

  **Runtime verification.** Dockerfile uses `node:22-bookworm-slim` for builder and runner. Native Zstd streams are available from Node 22.15.0. The host’s Node 22.22.3 decoded all 32 archives. The Docker socket denied inspection of the installed runner patch. Add a runner-stage build assertion after FROM: `RUN node -e "if (typeof require('node:zlib').createZstdDecompress !== 'function') process.exit(1)"`; rebuild against a supported Node 22 patch if that check fails. [Node 22 zlib documentation](https://nodejs.org/download/release/v22.15.1/docs/api/zlib.html#zlibcreatezstddecompressoptions)

  **Cutover.** Default initial discovery has no 90-day cutoff. Capture per-file cutoff durably before processing. Replay from byte 0 to that boundary as backfill even when legacy cursor is already at EOF; do not replay legacy events below their saved offset. Retain pending boundaries on restart; bytes after them and newly created live files use live origin. After initial migration, an ordinary restart resumes at the durable cursor. Use bounded batches and service live tails between history batches; do not rescan the history tree every 4 s. Keep the 60 s full discovery to catch late/restored historical files; classify newly discovered historical bytes by the cutover boundary/time, never by broadcast=true alone. Preserve explicit discovery limits for existing callers. Compute preview expiry from record time, never file mtime. Add this release note under “Recent updates” in docs/guide.md: **Codex totals now use exact response records when available. Native child-thread totals go down because inherited parent history is excluded. Older rollouts retain their cumulative totals.**
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/codex-cutover.test.ts`. Expect all tests green. Run `npx vitest run src/lib/__tests__/codex-ingest.test.ts src/lib/__tests__/codex-rollout.test.ts src/lib/__tests__/codex-watcher-scan.test.ts`, `npm test`, `npx tsc --noEmit` and `npm run lint`. Expect exit 0 for each.
- [ ] **Step 5: Commit** — `git add src/lib/providers/codex-watcher.ts src/lib/providers/codex-ingest.ts Dockerfile docs/guide.md src/lib/telemetry/__tests__/codex-cutover.test.ts` and `git commit -m "feat(codex): backfill retained rollouts and resume live telemetry"`.

## Self-review

Tasks 1 and 6 own child identity and guardian classification. Tasks 2–5 cover the Codex fields in spec §2 and §4. Tasks 6–7 cover totals, frozen history, retry and cutover in §6. Plan 1 owns migrations for shared tables, sync ordering, row hashing, expiry and scrubbing existing events. Plan 5 owns launch hooks and cross-process inference and skips all native_subagent agents. Plan 6 owns delegated-work queries, quota rankings and the local full-text endpoint. Codex exposes no per-call latency or skill event.

## Foundation dependency

[Plan 01](2026-12-10-per-call-01-foundation.md) owns `deleteSyncedRows`, tombstones for stale model totals in `deriveTokenUsage`, and hub replay tests. The hub applies each batch’s tombstones after its upserts and retains them to suppress older or equally dated upserts for the same machine and key. Task 6 tests the collector’s fallback replacement locally.
