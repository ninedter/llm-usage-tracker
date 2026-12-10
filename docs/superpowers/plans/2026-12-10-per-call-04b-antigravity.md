# Antigravity Per-call Telemetry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Track Antigravity CLI planner calls, tool steps, invocation turns and file-observed quota history on each machine and its hub.
**Architecture:** The Python hook journals invocation transitions, and the host collector projects CLI transcripts into the existing read-only export mount. A Node watcher consumes the sanitized records with durable cursors, reconciles observations in SQLite and uses Plan 1's streams to reach the hub. The existing Monitor and Analytics screens continue to read their snapshots.
**Tech Stack:** Python 3.9+ standard library, Next.js 16 Node runtime, strict TypeScript, synchronous better-sqlite3, unittest and Vitest.
**Spec:** docs/superpowers/specs/2026-12-10-per-call-telemetry-design.md
**Contract:** docs/superpowers/plans/2026-12-10-per-call-00-contract.md
**Depends on:** Plan 01 foundation and Tasks 1–2 of `docs/superpowers/plans/2026-12-10-per-call-04a-grok.md` (session lifecycle, legacy query scoping and bounded journal reads). Host Tasks 1–4 below can proceed while those helpers are being implemented.

## Global Constraints

- Use provider `google`, session and main-agent ID `agy:${id16}`, call ID `${session_id}:step:${step_index}` and tool ID `${call_id}:tool:${index}`. Keep the hook's 16-hex HMAC.
- Use INTEGER epoch milliseconds, bound parameters, synchronous transactions and the local machine key. The tracker DB lives in the `llm-tracker-data` named volume. Never mount `brain/` or the private state directory.
- Mask before storage, cap at 2,000 Unicode characters and clear previews older than `30 * 86_400_000` ms on every machine, including the host export. Keep snapshots text-free.
- Backfill every available full CLI transcript. Bound parsing per tick. Skip and count unknown shapes. Preserve session metadata and existing totals when a source disappears.
- Keep App/IDE step counts on their snapshot, their pricing unavailable, and Google out of `deriveTokenUsage`. Use NULL for unavailable optional measurements. Required token columns use the contract representation with `usage_quality`.
- Quota uses `antigravity:<pool>`, the reading's own time, `source = 'file'` and changed readings only. Use the existing API envelope and Plan 1 store, sync, masking and retention rules.
- Keep hook I/O local, its neutral response and existing lock timeout. Plan 05 owns launch reporting. This plan owns only Antigravity's verified native-subagent edges.

## Review Focus

1. Mount retains a secret or an expired preview after a rebuild or offline catch-up — Tasks 1 and 4 inspect actual serialized output and its replacement.
2. Out-of-order planner and hook arrivals change which call owns a duration — Task 6 reopens the DB, reverses delivery, introduces ambiguity and replays both sides.
3. Rotation, a late finalization or a large old transcript starves newer calls or loses a hook — Tasks 2, 3 and 5 exercise byte boundaries, revisions, concurrency and lane fairness.
4. A parent/reference UUID or unrelated result is assigned to the wrong tool — Tasks 1 and 7 pin the observed field boundary at both producer and consumer.
5. An active invocation vanishes or counts twice in existing screens — Tasks 8 and 10 compare real query boundaries, snapshot accounting and collector-to-hub membership.

---

## File Structure

| File | Responsibility |
|---|---|
| `integrations/antigravity/collector.py` | Host projection, source cursors, export expiry, statusline correlation inputs, calls command and watch schedule. |
| `hooks/antigravity-invocation.py` | Shared identity initialization and durable pre/post evidence within the hook's existing state lock. |
| `integrations/antigravity/README.md`, `hooks/ANTIGRAVITY.md` | Document published and private files, upgrade behavior and collector cadence where the two programs are installed. |
| `src/lib/telemetry/antigravity-calls.ts` | Decode and tail the export, persist Google records, reconcile timestamps, context and native links. |
| `src/lib/telemetry/antigravity-watcher.ts` | Independent ingestion and quota timers; Google file sampling. |
| `src/instrumentation.ts` | Register the Node watcher. |
| `hooks/tests/test_antigravity_invocation.py`, `integrations/antigravity/test_collector.py` | Hook and host filesystem tests with isolated temporary directories. |
| `src/lib/telemetry/__tests__/antigravity-host.test.ts` | Vitest entry point for the two real Python suites; invoke Python directly with argument arrays and isolated test paths. |
| `src/lib/telemetry/__tests__/antigravity-calls.test.ts`, `antigravity-watcher.test.ts`, `antigravity-sync.test.ts` (same directory) | Reader/DB behavior, scheduling/quota, and end-to-end acceptance respectively. |

**Shared dependencies (read-only in 04b).** Plan 04a owns `src/lib/telemetry/session-rows.ts`, `src/lib/telemetry/tail.ts` and the legacy provider filters in `src/lib/db.ts`. Use their production entry points in integration tests.

**Test setup.** Use `TempDirs` and `status()` at `integrations/antigravity/test_collector.py:56–105`, and `HookTestCase.feed` at `hooks/tests/test_antigravity_invocation.py:61–80`. TS DB tests set temporary `LLM_DATA_DIR`, `ANTIGRAVITY_USAGE_DIR`, `ANTIGRAVITY_STATE_DIR`, `ANTIGRAVITY_GEMINI_DIR` and `GROK_SESSIONS_DIR` before dynamic imports. Use `vi.resetModules()` and close the DB before reopening, as in `src/lib/sync/__tests__/outbox.test.ts:10–31`. All examples below use synthetic input. Times named `T` are epoch ms, Python collector command clocks are seconds, and the hook clock is ns.

### Task 1: Project planner rows at the host privacy boundary

**Files:** Modify `integrations/antigravity/collector.py:146–195,414–467`; test `integrations/antigravity/test_collector.py` and create `src/lib/telemetry/__tests__/antigravity-host.test.ts`.
**Interfaces:** Produce `planner_record(row: object, s16: str, now_ms: int) -> Optional[dict]`. Paths and offsets are supplied by the publisher in Task 3. Wire v1 planner body: `{v:1,t:"planner",s,step,at,model,status,inputTokens,outputTokens,cacheReadTokens,reply,tools}`; tool = `{i,name,input,inputBytes,result,resultBytes}`. Text and unknown sizes are nullable. Use original tool array indices even if another element is rejected. The TS consumer in Task 5 uses these exact keys.

- [ ] **Step 1: Write the failing test** — `Planner.test_project_planner`. In the Vitest host entry point use tests named `collector suite` and `invocation hook suite` running respectively `python3 integrations/antigravity/test_collector.py -v` and `python3 -m unittest discover -s hooks/tests -p test_antigravity_invocation.py`; assert exit 0 with captured failure output.

```python
row = dict(type="PLANNER_RESPONSE", step_index=7, created_at="2026-12-10T00:00:00Z",
           model="model-a", status="DONE", input_tokens=25, output_tokens=8, cache_read_tokens=116,
           content="reply password=FAKEPASS", thinking="PRIVATE_THOUGHT", tool_calls=[
               {"name":"read_file","args":{"a":[{"instructions":"DROP_ME","value":"token=FAKEKEY"}]}}])
r = collector.planner_record(row, "a"*16, T)
self.assertEqual((r["inputTokens"],r["outputTokens"],r["cacheReadTokens"]), (25,8,116))
self.assertEqual(r["reply"], "reply [REDACTED]")
self.assertEqual(json.loads(r["tools"][0]["input"]), {"a":[{"value":"[REDACTED]"}]})
self.assertIsNone(r["tools"][0]["result"])
self.assertIsNone(collector.planner_record(dict(row,type="GENERIC"), "a"*16, T))
self.assertIsNone(collector.planner_record(dict(row,content=None), "a"*16, T)["reply"])
```

  Also put a multiline synthetic PEM, an out-of-allowlist environment value and the four dropped field names inside structured args. Check serialized output, original compact UTF-8 byte length and a 2,001-code-point reply. At exactly day 30 retain the masked preview; 1 ms past it return NULL. Missing/unreadable/invalid patterns suppress all previews while keeping counts. A subsequent generic row with content, error or media supplies no result without a verified per-tool join.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/antigravity-host.test.ts -t "collector suite"` fails at missing `planner_record`.
- [ ] **Step 3: Implement `planner_record` in `collector.py`** — Accept the planner's own string `content` only. Read the ordered Plan 1 `hooks/secret-patterns.json` relative to the repository, recursively remove `DROP_FIELDS` and environment maps except allowlisted keys, mask string leaves before JSON escaping, then cap. Serialize args compactly with `ensure_ascii=False`. Validate timestamp, nonnegative integer step/counters (booleans excluded), safe model/tool identifiers; a missing counter stays nullable on the wire. Ignore unknown fields and retain bounded rejection counts without raw text. Exclude thought, prompt and generic text.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/antigravity-host.test.ts` passes both Python suites.
- [ ] **Step 5: Commit** — `git add integrations/antigravity/{collector,test_collector}.py src/lib/telemetry/__tests__/antigravity-host.test.ts` and `git commit -m "feat(antigravity): mask planner replies and tool arguments at source"`.

### Task 2: Preserve invocation boundaries beyond the hook's snapshot ring

**Files:** Modify `hooks/antigravity-invocation.py:182–225,242–304,317–361,385–433`, `integrations/antigravity/collector.py:71–117`, `hooks/ANTIGRAVITY.md:44–74`. Test `hooks/tests/test_antigravity_invocation.py`, `integrations/antigravity/test_collector.py`.
**Interfaces:** Produce `invocation_salt() -> str` in the collector, reusing the hook's path-loaded `locked`, `fresh_state`, `atomic_write` and `session_id(salt, conversation)`. Publish a durable, independent current observation per identified invocation at `calls/hook/<s16>/<id16>.jsonl` with one newline-terminated object `{v:1,t:"hook",s,id,model,b,c,d}`. `b` is actual start ms; `c,d` are NULL while pending; otherwise actual completion ms and the producer's `durationMs`. Decouple these files from planner generations and preview expiry.

- [ ] **Step 1: Write the failing test** — `Matching.test_burst_survives_ring` and `HookIdentity.test_history_before_hook`: initialize from a transcript-only host, restart, then feed real pre/post pairs under the existing lock. Read the on-disk pre before post.

```python
self.assertEqual((pre["id"],pre["s"],pre["b"],pre["c"]), (live["id"],live["session"],T,None))
self.assertEqual((post["id"],post["b"],post["c"],post["d"]), (pre["id"],T,T+37,37))
self.assertEqual(len(list((published/"calls/hook").glob("*/*.jsonl"))), 105)
self.assertEqual(len(json.loads((published/"invocations.json").read_text())["calls"]), 100)
self.assertEqual(session_after_first_hook, hook.session_id(original_salt, fixture_conversation))
```

  Feed 105 completed pairs in under two minutes before any collector poll. Retry a pre/post, interrupt between durable transition and state checkpoint, retry, and check the same ID/start and terminal state. Bootstrap still-retained older entries under the lock: missing `b` gives `(c - d*1_000_000)//1_000_000`, missing `i` gives `digest16(salt,"legacy-call",c,d)` using original ns. Missing `q` remains anonymous in the existing timing snapshot; never create a shared fictional session.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/antigravity-host.test.ts -t "invocation hook suite"` fails to find the durable pre/post files.
- [ ] **Step 3: Implement `invocation_salt` and extend `handle(event, raw, now_ns=None)`** — Under `state.lock` create the salt only for genuinely absent state, preserving valid state byte-for-byte when reading; distinguish read failures/corrupt existing state from first install. Use a private atomic pending-transition file (0600, prepared state plus sanitized observation) before publishing the state/record pair; recover it under the same lock before accepting another event. Derive IDs from the accepted transition, never from replay time. Replace the keyed export atomically with a trailing LF and the existing public file mode. Seed surviving pending/completed state once on upgrade; validate separation before any write. Preserve the 100-entry timing and live snapshot formats, CLI registration and short hook path. Document that already-evicted legacy timings cannot be reconstructed.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/antigravity-host.test.ts` passes burst, concurrency, neutral response and clock regressions.
- [ ] **Step 5: Commit** — `git add hooks/{antigravity-invocation.py,ANTIGRAVITY.md} hooks/tests/test_antigravity_invocation.py integrations/antigravity/{collector,test_collector}.py` and `git commit -m "feat(antigravity): journal invocation bounds with stable hook identities"`.

### Task 3: Publish every available transcript with bounded, restartable work

**Files:** Modify `integrations/antigravity/collector.py:71–145,805–832,950–980,1143–1221`, `integrations/antigravity/README.md:3–60`. Test `integrations/antigravity/test_collector.py`.
**Interfaces:** Produce `write_calls(now: Optional[float] = None, *, max_bytes: int = 1048576, max_entries: int = 64) -> dict` returning integer `readBytes, visited, written, skipped, pending`. Read `gemini_dir()/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl`. Each accepted planner step owns one atomically replaced, newline-terminated file `calls/planner/<s16>/<step>.jsonl`. Envelope = Task 1 body plus `origin:"live"|"backfill"`, `rev` (digest of the projected record and source position), `sourceOffset` (bytes) and `sourceLine` (1-based). This lets a reader replace a revision without inferring rotation from length. No raw conversation identifier appears in a filename or a source reference on the mount.

- [ ] **Step 1: Write the failing test** — `CallScan.test_sweep_and_replacement`. Tiny budgets (two entries, 128 bytes); seed five old directories, multiple chunks, a partial last record, a 4 MiB+ logical line then a valid row. Append a fresh complete row to a registered file before the historical cursor reaches it. Assert on disk:

```python
self.assertLessEqual(first["readBytes"],128)
self.assertEqual((observed_first["step"], observed_first["origin"]), (99,"live"))
self.assertEqual({r["s"] for r in historical_records}, expected_five_ids)
self.assertEqual({r["origin"] for r in historical_records}, {"backfill"})
self.assertEqual(after_tools_only_change["tools"][0]["name"], "tool_b")
self.assertNotEqual(before_rewrite["rev"], after_tools_only_change["rev"])
self.assertEqual(stat.S_IMODE(cursor.stat().st_mode),0o600)
```

  Force same-size replacement, truncate/regrow past the old cursor, rewrite a RUNNING row to DONE after 601 s, and revise only its reply. Verify final bytes and stable step ID in each case. Race manual and watch scans; inject a crash after publish and before cursor commit, then reopen. Each logical record survives once, independent hook files survive, and an incomplete last line is consumed exactly once after LF.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/antigravity-host.test.ts -t "collector suite"` fails at missing `write_calls`.
- [ ] **Step 3: Implement `write_calls` and the `calls` command in `collector.py`** — Use a private indexed SQLite checkpoint under `state_dir()` (0700 directory, 0600 file), with a separate `calls.lock` covering read/scan, publish and checkpoint. Never use public `atomic_json` for private state. Persist the initial-cutover time, per-file high-water, two newline-aligned cursors, partial/oversize skip state, generation (device/inode, size, mtime/ctime ns) and source position. Read no more than the global byte/entry budgets per pass; discard lines above 4 MiB through LF across ticks. Iterate discovery fairly using a retained directory iterator per pass and restart enumeration after exhaustion; persist the work queue so restarts cannot continually promote the first page. Read post-watermark appends first, reserve a historical slice every pass. For sources discovered after startup classify pre-cutover events by source time, new appended events by the live cursor. A changed generation triggers an incremental verification rescan from zero for in-place edits as well as replacement; compare projected contents before writing, persist the generation being verified, and recheck the filled prefix on subsequent passes even on actively growing files. Use fixed generation bounds so continuous appends cannot restart an unfinished audit. Source loss never unlinks accepted metadata. Publish by ID before advancing the checkpoint. Use regular files, no-follow opens and containment for every path component.

  Add `collector.py calls` for a complete finite sweep of the captured watermarks in bounded passes. In `watch`, a separate calls worker ticks every 2 s while the existing history worker keeps `--interval` (default 30 s); slow history cannot delay the producer. Test clocks with a blocked history worker. Document mode, paths, restart and `doctor` output (counts/modes only).
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/antigravity-host.test.ts` passes, including clean reconstruction from the published directory.
- [ ] **Step 5: Commit** — `git add integrations/antigravity/{collector.py,test_collector.py,README.md}` and `git commit -m "feat(antigravity): export planner history with bounded live-first scans"`.

### Task 4: Expire text in the mounted directory

**Files:** Modify `integrations/antigravity/collector.py` at Task 3 publication and watch startup (`1143–1221` before these changes). Test `integrations/antigravity/test_collector.py`.
**Interfaces:** Produce `expire_call_exports(now_ms: int) -> int` (files cleared); consume `planner_record` and the same publication lock/checkpoint.
- [ ] **Step 1: Write the failing test** — `CallScan.test_expiry_at_mount`. Seed two records at cutoff and cutoff minus 1 ms, and a third first seen 31 days old. Inspect every file under the actual public root, including temp names, before and after advancing the clock, deleting/rebuilding private scan cursors, and restarting an offline consumer.

```python
self.assertEqual(read_step(7)["reply"], "safe-marker")
self.assertIsNone(read_step(8)["reply"])
self.assertEqual(collector.expire_call_exports(T+1),1)
self.assertFalse(any(b"safe-marker" in p.read_bytes() for p in published.rglob("*") if p.is_file()))
self.assertEqual((read_step(7)["s"], read_step(7)["step"], read_step(7)["tools"][0]["inputBytes"]), identity_and_bytes)
self.assertIsNone(read_step(7)["tools"][0]["input"])
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/antigravity-host.test.ts -t "collector suite"` fails because the formerly fresh file still contains text.
- [ ] **Step 3: Implement `expire_call_exports` in `collector.py`** — Index deadlines privately and clear due reply/input/result fields by atomic replacement at the same logical path, retaining counts and source metadata. Run before new work on startup, on every host tick and during a manual sweep. Rebuild the expiry index from the exported records if missing, including records whose raw source is gone. Stage replacements outside the mount on the same filesystem (or anonymous/private staging on the export filesystem), clean abandoned staging on recovery, never preserve public backups. Compare age again immediately before rename. Restart tests must prove expiry even when neither reader nor transcript changed.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/antigravity-host.test.ts` passes initial backfill, expiry and restart.
- [ ] **Step 5: Commit** — `git add integrations/antigravity/{collector,test_collector}.py` and `git commit -m "fix(antigravity): expire previews in the host export"`.

### Task 5: Tail sanitized exports into Google call, step and turn rows

**Files:** Create `src/lib/telemetry/antigravity-calls.ts` and `src/lib/telemetry/__tests__/antigravity-calls.test.ts`. Extend Task 2 hook and Task 3 collector publication sites in `hooks/antigravity-invocation.py:409–433` and `integrations/antigravity/collector.py:1143–1221`. Reuse `antigravityUsageDirectory()` and the safe regular-file read pattern at `src/lib/providers/antigravity-analytics.ts:147–196`.
**Interfaces:** Produce `ingestAntigravityCalls(opts: {now:number; maxBytes?:number; maxEntries?:number}): {calls:number; steps:number; turns:number; skipped:number; bytes:number}` (changed DB rows, skipped records and bytes read). Consume 04a’s `readAppended(path:string, fromByte:number, opts?:{maxBytes?:number; skipPartial?:boolean}):Appended` from `src/lib/telemetry/tail.ts` for the append-only notice journals, plus `getFileIngest(provider,filePath)`, `upsertFileIngest(row)`, `upsertModelCall(row)`, `upsertToolStep(row)`, `upsertTurn(row)` with the exact contract types. Turn ID = `${session_id}:inv:${id16}`.

- [ ] **Step 1: Write the failing test** — `tails bounded exports into contracted rows`. Prime a temp directory with Task 1's planner, two tool slots, and a pre followed on a later tick by its post. Before reconciliation, the expected rows include:

```ts
const s = "agy:aaaaaaaaaaaaaaaa", id = s + ":step:7", turn = s + ":inv:" + "b".repeat(16)
expect(listSessionCalls(s)).toMatchObject([{call_id:id, agent_id:s, provider:"google", input_tokens:25,
  output_tokens:8, cache_read_tokens:116, cache_write_tokens:0, reasoning_tokens:0, request_count:null, model_usage:null, preview:"reply [REDACTED]", turn_id:null, latency_ms:null}])
expect(listSessionSteps(s).map(x => x.step_id)).toEqual([id+":tool:0", id+":tool:1"])
expect(listSessionSteps(s)[0]).toMatchObject({outcome:"unknown", duration_ms:null, result_preview:null})
expect(storedPre).toMatchObject({turn_id:turn, started_at:T, ended_at:null, outcome:"running"})
expect(storedPost).toMatchObject({turn_id:turn, started_at:T, ended_at:T+37, duration_ms:37, outcome:"completed"})
expect(secondIdenticalRead).toMatchObject({calls:0, steps:0, turns:0})
```

  Run with chunk size smaller than a record and with a stopped/reopened reader. Place work beyond the first directory page. Include an oversized notice followed by a valid notice, an incomplete LF, equal-size replacement and shrink/regrow; verify both origins and no cursor advance on injected transaction failure. Assert source refs round-trip to the correct sanitized record and index. A 31-day-old export read on reconnect inserts NULL previews even if host cleanup has yet to run.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/antigravity-calls.test.ts -t "tails bounded exports into contracted rows"` fails at the missing reader.
- [ ] **Step 3: Implement `ingestAntigravityCalls` in `antigravity-calls.ts`** — Publish short, metadata-only LF notices containing the relative record path and fingerprint of the exact published bytes after keyed-file replacement. A stale notice whose fingerprint differs from the current file is superseded; the matching newer notice or recovery walk applies the replacement. Use independent single-writer journals `calls/planner-live.index`, `calls/planner-backfill.index`, `calls/hook.index` (the latter under the hook state lock). Include notification in the same recovery protocol as its record; duplicate notices are harmless. Index generations start with a random generation header. On first attach snapshot each journal's complete-byte high-water; never move it on restart. Drain appends beyond the live/hook marks first with a reserved historical slice. Rows already below the startup marks are backfill; subsequent host backfill remains backfill even if newly published. If fetching the current record for an old notice, classify the record by its own source revision and matching publication, not an obsolete notice. Preserve live provenance on replay. Fall back to the exhaustive paged directory walk for records predating or missing an index. A missing root is retried.

  For each notice journal, validate its generation header before tailing. Pass the durable cursor and discard flag to `readAppended`. Its `consumed` is the absolute next offset. Persist `skipPartial` when `skipped` is true, resume through LF and honor `reset` on shrink. Use a fixed 4 KiB maximum notice length; reserve a complete 4 KiB read from the tick budget or defer that journal so a short budget remainder cannot discard a valid notice. Recheck generation before committing a page to catch concurrent replacement. Use relative public paths as `file_ingest.file_path`; save generation, high-water, separate offsets/line counts, oversized-line discard position and last applied record fingerprint in `state`. A generation/identity mismatch restarts at zero even when size increased. For keyed files, read and verify the complete current generation (same open descriptor); journal offsets alone cannot identify an atomic replacement. Maximum combined 1 MiB and 64 entries per tick, logical record maximum 4 MiB; resume across ticks without storing preview bytes in cursor state (chunk large keyed files into bounded in-memory buffers, restart unfinished reads after a crash). Skip bad complete records and count once, retry partial tails. Validate path grammar, containment, file type, identities against filename, finite counters, integer times, version and indices before writing. Upsert rows and cursors in one transaction on `getDb()`.

  Each planner row represents one single-model API request: `request_count=null` (contract meaning one) and `model_usage=null`. Preserve these fields in every reconciliation upsert. Planner `ended_at=at`, granularity `call`, normalized status in `stop_reason`, model fallback `unknown`; copy fresh/cache/output separately, use zero only for contract-required absent token classes and `usage_quality='none'` for incomplete reported usage. With the observed planner shape, set `cache_write_tokens=0` and `reasoning_tokens=0`; keep reported output intact and never derive reasoning usage from `thinking`. Unknown optional fields, skill and timings stay NULL. Re-mask every available preview with Plan 1 `toPreview`, retain host byte lengths, and age-gate again. A tool inherits its planner call ID and `started_at=at` with unknown outcome/timing; expose MCP server only for the explicit `mcp__server__tool` form. `SourceRef` points to the stable public planner file, offset 0, line 1, with the original transcript byte/line in that file. A source ref to a capped/sanitized preview cannot supply full text; Plan 06's local resolver must return unavailable. A hook creates one turn; a hook alone supplies no contracted planner call ID. Leave TTFT, hook overhead and compaction NULL.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/{antigravity-calls,antigravity-host}.test.ts` passes reader and producer tests.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/antigravity-calls.ts src/lib/telemetry/__tests__/antigravity-calls.test.ts hooks/antigravity-invocation.py integrations/antigravity/collector.py` and `git commit -m "feat(telemetry): ingest Google planner records and invocation turns"`.

### Task 6: Reconcile hook timing and statusline context in either order

**Files:** Modify `src/lib/telemetry/antigravity-calls.ts` (Task 5 transaction), `integrations/antigravity/collector.py:430–467,598–612,1082–1111`. Test `src/lib/telemetry/__tests__/antigravity-calls.test.ts`, `integrations/antigravity/test_collector.py`.
**Interfaces:** Produce private `reconcileAntigravityInvocation(sessionId:string, hookId:string): void` using the local transaction and file cursor state. Preserve original planner `at` separately from measured invocation boundaries. Consume the real `parse_statusline(payload)` fields `sessionId,model,lastCall,context` on accepted observations.

- [ ] **Step 1: Write the failing test** — `reconciles in either order across restart`. Use a planner at T+10 with same-session/model hook [T,T+37]. Deliver hook first, then planner; repeat in reverse with a new DB. Replay identical hook and planner after closing/reopening, then inject a write failure before commit and retry. Compare the full rows and sync sequences for unchanged replays.

```ts
expect(call).toMatchObject({turn_id:turn, started_at:T, latency_ms:37, latency_source:"hook", ended_at:T+10})
expect(storedTurn).toMatchObject({turn_id:turn,started_at:T,ended_at:T+37,duration_ms:37})
expect(hookCursorState).toMatchObject({id:hookId, disposition:"matched", step:7})
expect(steps.map(x=>x.turn_id)).toEqual([turn,turn])
expect(afterReplay).toEqual(beforeReplay)
```

  Add a second compatible planner after initial success, two overlapping hooks claiming a single planner, a timestamp 1 ms before start, mismatched models and NULL model. Verify prior associations are withdrawn, timing/turn IDs become NULL on affected calls/steps, every invocation retains its own turn and no extra model call appears. For statusline, use two equal-model sessions, one full matching current-usage tuple, `context_window_size:1000000`; assert exactly one call gets `context_window=1000000`. Repeat with two identical tuples in the candidate interval, stale statusline replay and different session; ambiguous calls retain NULL.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/antigravity-calls.test.ts -t "reconciles in either order across restart"` fails at NULL latency on the unique match.
- [ ] **Step 3: Implement `reconcileAntigravityInvocation` in `antigravity-calls.ts`** — Persist `{id,s,model,b,c,d,disposition,step}` in the keyed hook file's `file_ingest.state`; dispositions are pending, unmatched, ambiguous or matched. Select completed known-model invocations and planner timestamps on the same local Google session/model where `b <= at <= c`. Bind an edge only if each side has exactly one candidate. Re-evaluate all affected overlaps on changes to either side, including old and new intervals on corrections. Cursor, disposition, turn, call and step patches commit together. Keep `ended_at` as the provider timestamp used for future joins; the actual hook end is always on the turn. Never calculate measured duration by subtracting the planner timestamp. Preserve previews, usage and origin through timing-only updates; build reconciled rows before change-detecting upserts so identical input cannot briefly remove and re-add timing.

  For non-replayed statusline observations with session, model, full fresh/output/cache-read tuple and positive window size, publish only those fields, the HMAC session, observation time and previous distinct observation time for that session in `calls/context/<s16>/<observedMs>.jsonl`; add a separate metadata-only context index serialized by the statusline writer. Deduplicate identical observations. On either arrival order require a unique same-session/model/tuple planner in the interval (previous observation, current observation]; on first observation require a uniquely matched hook containing the planner and ending by the observation. Persist matched step/disposition in that file's cursor and invalidate a tie discovered later. Do not attach the latest global `analytics.json.cli.context` across sessions.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/antigravity-{calls,host}.test.ts` passes both arrival orders, rollback and context attribution.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/antigravity-calls.ts src/lib/telemetry/__tests__/antigravity-calls.test.ts integrations/antigravity/{collector,test_collector}.py` and `git commit -m "feat(telemetry): reconcile durable Antigravity invocation identities"`.

### Task 7: Gate native edges on verified child evidence

**Files:** Modify `integrations/antigravity/collector.py` at Task 1 projection and `src/lib/telemetry/antigravity-calls.ts` at Task 5 decoding. Test `integrations/antigravity/test_collector.py` and `src/lib/telemetry/__tests__/antigravity-calls.test.ts`.
**Interfaces:** Consume `setAgentLink(agentId:string, link:AgentLink, machineId?:string):boolean`. Produce `verifiedAntigravityChild(parent16:string, toolName:string, evidence:unknown): string|null` returning the qualified child agent ID only for a verified producer schema.

- [ ] **Step 1: Write the failing test** — `rejects unverified native link evidence`. Rechecked on this Mac: 37 full transcripts, 1,085 planners, 2,235 tools, zero `invoke_subagent` calls. The 2,235 GENERIC rows have no tool ID. Include distinct synthetic parent/reference/putative child UUIDs in args, and exercise both host projection and a hand-crafted wire bypass.

```ts
for (const evidence of [{child:"c".repeat(16)}, {field:"conversationId",value:"c".repeat(16)},
                         {field:"referenceConversationId",value:"b".repeat(16)}])
  expect(verifiedAntigravityChild("a".repeat(16),"invoke_subagent",evidence)).toBeNull()
expect(storedStep.child_agent_id).toBeNull()
expect(nativeEdges).toHaveLength(0)
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/antigravity-calls.test.ts -t "rejects unverified native link evidence"` fails at the missing evidence validator.
- [ ] **Step 3: Implement `verifiedAntigravityChild` in `antigravity-calls.ts` and its producer gate** — Start with an empty allowlist. To enable a field, record the CLI/schema version, exact nested field path, and evidence that its value identifies the actual resulting child conversation; a UUID-shaped argument alone supplies no such evidence. Pin that mapping in both decoders and a synthetic fixture with distinct parent/reference/child IDs. On verified input emit `{field:<exact verified path>,id:<HMAC of that child>}` only on `invoke_subagent`. Require that exact field, tool name, valid non-self child and consistent parent on ingest. Set `child_agent_id` and persist the edge once the child agent exists (retry when either side arrives), with `launch_method:'native_subagent',link_quality:'exact',link_parent_session_id:parent,link_parent_agent_id:parent`. The positive fixture must prove exactly one edge on replay and rejection of another tool, unknown field, self or conflicting evidence. Until a mapping is verified, ship the negative tests and keep the real step. Apply the same evidence standard to result text; generic content never becomes a tool result on positional evidence alone.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/antigravity-{calls,host}.test.ts` passes the verified mappings available at implementation time and all rejection cases.
- [ ] **Step 5: Commit** — `git add integrations/antigravity/{collector,test_collector}.py src/lib/telemetry/antigravity-calls.ts src/lib/telemetry/__tests__/antigravity-calls.test.ts` and `git commit -m "fix(telemetry): require verified Antigravity native child evidence"`.

### Task 8: Represent real activity while preserving snapshot-backed reads

**Files:** Modify `src/lib/telemetry/antigravity-calls.ts` (Task 5 transaction); inspect 04a’s legacy filters and existing maintenance at `src/lib/db.ts:484–525,771–805,886–925,1234–1255,1362–1374`; test `src/lib/telemetry/__tests__/antigravity-calls.test.ts`. Read legacy consumers at `src/app/api/monitor/sessions/route.ts:10–22`, `src/lib/monitor/current.ts:81–96` and the hook's active TTL at `hooks/antigravity-invocation.py:97–102,379–403`.
**Interfaces:** Produce `refreshAntigravitySession(sessionId:string, now:number): void`; consume 04a’s `ensureTelemetrySession(input:TelemetrySessionInput, machine?:MachineCtx):void`, `closeIdleTelemetrySessions(nowMs:number):number` and `TELEMETRY_LIVE_WINDOW_MS = 300_000` from `src/lib/telemetry/session-rows.ts`. The watcher calls this in the same transaction for changed sessions, and on deadlines for open invocations.

- [ ] **Step 1: Write the failing test** — `keeps a working Google agent visible exactly once`. Seed an Anthropic DB session, one fresh open Google invocation and one closed Google invocation. Exercise the default history, stats, current snapshot and Analytics queries, then the **base-table** live-tree predicate at `src/lib/db.ts:499–501`. Include a hub machine with the same IDs, two overlapping invocations, a late older completion and an orphaned pre.

```ts
expect(getSession(active,"local")).toMatchObject({provider:"google",status:"active",ended_at:T})
expect(getAgent(active,"local")).toMatchObject({status:"working",type:"main"})
expect(getSession(finished,"local")).toMatchObject({status:"completed",ended_at:T+37})
expect(listAgents({current:true,provider:"google",machine_id:"local"}).map(a=>a.id)).toEqual([active])
expect(listSessions(50,"google","local").map(s=>s.session_id).sort()).toEqual([active,finished].sort())
expect(listSessions().map(x=>x.session_id)).toEqual([anthropicId])
expect(getMonitorStats()).toMatchObject({total_sessions:1,total_agents:1})
expect(getAnalyticsOverview(T-1,T+1000).session_count).toBe(1)
```

  Check the existing Antigravity snapshot feed still shows one logical invocation. At minute 6 run maintenance while the pending hook is still valid; at minute 15 + 1 ms expire it. No fictitious completed turn or measured end is allowed; a late real post can close the same turn. Replay historical records with launch metadata/agent links already present and assert identical row counts, fields and sequences.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/antigravity-calls.test.ts -t "keeps a working Google agent visible exactly once"` fails at missing active session.
- [ ] **Step 3: Implement `refreshAntigravitySession` in `antigravity-calls.ts`** — Project the observed invocation state into `ensureTelemetrySession({provider:"google",sessionId,project:"antigravity-cli",cwd:"",entrypoint:"agy-cli",startedAt,lastActivityAt,description:"Antigravity CLI",agentState,model})`. Use the earliest observed start, latest observed model and the provider-specific main-agent ID convention. For a pending pre within the inclusive 15-minute hook TTL, pass `agentState:"working"`. One post cannot close another pending invocation. For an observed final post or historical terminal planner with no pending invocation, pass `"completed"` and the last observed activity. Under 04a, session `ended_at` is a nondecreasing activity timestamp even on active rows; measured invocation start, end and duration belong to the turn.

  For a long pending invocation, recheck the durable pre/post evidence at least once per minute. While the pre is still valid, use the time of that fresh check for `lastActivityAt`, at most once per minute, so the shared five-minute sweep preserves the working agent. At TTL expiry pass `"completed"` for display lifecycle with the last confirmed activity timestamp; leave the unclosed turn’s end and duration NULL. A later real post fills the same turn. On each watcher tick refresh due Google states before calling `closeIdleTelemetrySessions(now)`; repeated sweeps by the two provider watchers must be idempotent. Test the actual shared helper at minute six, expiry and replay, including a remote row with the same ID. Keep the public snapshot and unfiltered history assertions as integration checks of 04a’s filters. Route any shared-helper or scoping failure to 04a. After commit send existing agent/session change notifications on actual lifecycle transitions.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/antigravity-calls.test.ts src/lib/__tests__/analytics-queries.test.ts src/lib/monitor/__tests__/antigravity-live.test.ts` passes all three suites.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/antigravity-calls.ts src/lib/telemetry/__tests__/antigravity-calls.test.ts` and `git commit -m "feat(telemetry): track Google session lifecycle alongside snapshot reads"`.

### Task 9: Record file-observed Google quota independently of calls

**Files:** Create `src/lib/telemetry/antigravity-watcher.ts` and `src/lib/telemetry/__tests__/antigravity-watcher.test.ts`. Use `src/lib/usage/antigravity.ts:29–35`, `src/lib/providers/antigravity-client.ts:61–100,118–149`.
**Interfaces:** Produce `recordAntigravityQuota():number` (number inserted) and `startAntigravityTelemetryWatcher():()=>void`. Consume `readAntigravityUsage(): AntigravityUsageData|null`, `currentAntigravityQuota(data?)`, `recordQuotaSample(s:QuotaSampleRow,opts?:{heartbeatMs?:number},machineId?:string):boolean` and Task 5's ingestion entry point.

- [ ] **Step 1: Write the failing test** — `switches to the newer complete observation on a quota-only host`. With no calls directory write real parser-accepted JSON, where `A="2026-12-09T00:00:00Z"`, `B="2026-12-10T00:00:00Z"`, `R="2026-12-14T00:00:00Z"`. Account at A, session initially earlier than A:

```ts
const pool = {name:"gemini-weekly",remainingPercent:80,remainingAmount:null,resetTime:R,disabled:false}
const other = {...pool,name:"3p-5h",remainingPercent:55.5,resetTime:null}
const account = {source:"cli-quota-command",observedAt:A,quotas:[pool,other,{...pool,name:"gemini-5h",disabled:true}]}
const session = {observedAt:B,model:null,inputTokens:null,outputTokens:null,contextPercent:null,
  quotas:[{...pool,remainingPercent:70}]}
expect(recordAntigravityQuota()).toBe(2)
expect(firstSamples).toEqual([["antigravity:3p-5h",44.5,null,Date.parse(A)],
                              ["antigravity:gemini-weekly",20,Date.parse(R),Date.parse(A)]])
expect(recordAntigravityQuota()).toBe(0)
writeFileSync(join(root,"session.json"),JSON.stringify(session))
expect(recordAntigravityQuota()).toBe(1)
expect(latest).toMatchObject({provider:"google",account_key:"default",window_key:"antigravity:gemini-weekly",
  used_percent:30,resets_at:Date.parse(R),observed_at:Date.parse(B),source:"file",thread_id:null})
```

  Include a pool with only an amount and another with no reset. Assert no heartbeat on later unchanged reads, including after switching file with identical balance/reset minute. Fake timers start with the mount missing, create it after boot, throw from an ingestion tick, then verify the next quota and calls ticks still run and the stop function cancels both.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/antigravity-watcher.test.ts -t "switches to the newer complete observation on a quota-only host"` fails at missing sampler.
- [ ] **Step 3: Implement both exports in `antigravity-watcher.ts`** — Pass `readAntigravityUsage() ?? undefined` through the existing selector (account wins ties). Skip disabled/NULL percentages, preserve the recorded pool name, invert once, parse observation/reset timestamps, pass no heartbeat option. Existing envelopes expose no stable account ID, so use `default`. Schedule quota at boot and every 60 s independently of call discovery; schedule a bounded calls tick at boot and every 2 s. Unref timers, catch failures per lane without logging source text, disallow overlapping ticks, and return an idempotent stop. Multiple registrations share one process watcher.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/antigravity-watcher.test.ts src/lib/providers/__tests__/antigravity-client.test.ts` passes both suites.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/antigravity-watcher.ts src/lib/telemetry/__tests__/antigravity-watcher.test.ts` and `git commit -m "feat(telemetry): sample Antigravity quota from file observations"`.

### Task 10: Wire startup and prove snapshot parity and hub replay

**Files:** Modify `src/instrumentation.ts:8–20`; create `src/lib/telemetry/__tests__/antigravity-sync.test.ts`. Reference `integrations/antigravity/collector.py:598–679,1082–1111`, `src/lib/providers/antigravity-analytics.ts:63–88,287–334`, `src/lib/usage/antigravity.ts:4–15`, `src/lib/sync/outbox.ts:69–90,137–145` and `src/lib/sync/apply.ts:40–60,92–125`.
**Interfaces:** Consume `register():Promise<void>`, Task 9 watcher, `readOutboxPage(limit?,streams?,cursorOverride?):OutboxPage`, `commitOutboxPage(page:OutboxPage):void`, `applySyncBatch(machine:MachineCtx,batch:SyncBatch):SyncResult`. Exercise Plan 1 as implemented.

- [ ] **Step 1: Write the failing test** — `registers Google ingestion and replicates the expected records`. Run the real Python collector against independent transcript and statusline fixture inputs in temp roots, call actual Node `register()` (stub unrelated watchers/forwarder), then exercise real store/outbox/apply. Use three synthetic planners for A, A, B with fresh/output/cache-read tuples (10,2,7), (4,1,3), (6,3,9). Independently feed cumulative statuslines (10,2), (14,3), (20,6), (20,6) for those models; the final current-usage tuple has 6 input, 3 output, 9 cache reads, 0 writes. Use `record_statusline_payload` or the actual statusline command and `readAntigravityAnalytics()`. Never populate analytics.json with numbers selected from model_calls.

```ts
expect(sqlSums).toEqual({fresh:20,out:6,cacheRead:19})
expect(effectiveRequests).toBe(3) // SELECT SUM(COALESCE(request_count,1)) for these Google calls
expect(cli.totals).toMatchObject({inputTokens:20,outputTokens:6})
expect(cli.byModel).toMatchObject([{model:"model-a",inputTokens:4,outputTokens:1}])
expect(cli.unattributed).toMatchObject({inputTokens:16,outputTokens:5})
expect(cli.quality.duplicatesIgnored).toBe(1)
expect(cli.lastCall).toMatchObject({inputTokens:6,outputTokens:3,cacheReadTokens:9,cacheWriteTokens:0})
expect(googleTokenUsageCount).toBe(0)
```

  Check comparable quantities explicitly: fixture-wide fresh/output, last-call cache against the last matched planner, and the statusline interval split. The per-model planner totals are A=14/3 and B=6/3; the snapshot reports only the assignable A interval. Snapshot cumulative cache is unavailable. Compare actual hook pre/post durations and completion timestamps against `readInvocations()` and `invocationTiming()` (count, median and p95) for the same retained pairs. Drive App/IDE-only summary fixtures through the existing history reader; steps remain visible, with zero new planner rows.

  For the wire gate use a separate clean DB/fixture. Complete one planner, one tool and one hook in session H before reader cutover; in fresh session L append these after cutover. Use H=`agy:aaaaaaaaaaaaaaaa`, L=`agy:cccccccccccccccc`, each with planner step 7/tool 0 and a distinct hook ID (sixteen b's/d's). Seed one valid Google file quota. Seed real local `anthropic` hook-copy session `g1` plus agent, model call, tool step and turn through Plan 1, and create `GROK_SESSIONS_DIR/project/g1/events.jsonl` so `grokHookSessionIds()` really includes it. Use the real 04a helpers with synthetic Grok roster data; the Grok watcher need not run. Compare sorted **equal sets** per selected stream, one row per expected key:

```ts
expect(ids.sessions).toEqual([H,L]); expect(ids.agents).toEqual([H,L])
expect(ids.model_calls).toEqual([L+":step:7"]); expect(ids.model_calls_backfill).toEqual([H+":step:7"])
expect(ids.tool_steps).toEqual([L+":step:7:tool:0"]); expect(ids.tool_steps_backfill).toEqual([H+":step:7:tool:0"])
expect(ids.turns).toEqual([L+":inv:"+"d".repeat(16)]); expect(ids.turns_backfill).toEqual([H+":inv:"+"b".repeat(16)])
expect(ids.quota_samples).toEqual([["google","default","antigravity:gemini-weekly",Date.parse(B)]])
expect(firstApply.rejected).toEqual([]); expect(replay.rejected).toEqual([])
expect(remoteRowsAfterReplay).toEqual(remoteRowsAfterFirstApply)
for (const row of [...wireGoogleCalls,...hubGoogleCalls]) {
  expect(row).toMatchObject({request_count:null,model_usage:null,cache_write_tokens:0,reasoning_tokens:0})
}
```

  Page each stream through exhaustion at page size 1 with cursors, including repeated parent dependencies, counting distinct dependency rows but asserting record rows occur once. Read back `origin`, FK-like IDs, masked previews, interval, quota timestamps and `machine_id='edge'` directly from a **separate hub DB** after applying under `{id:"edge",label:"Edge"}`; assert the same explicit membership per provider/table/origin there, and zero raw hook-copy rows. Compare hub row hashes/sequences for the three record tables on replay. Inject an expired collector row before reconnect and verify neither wire nor hub has its preview.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/antigravity-sync.test.ts -t "registers Google ingestion and replicates the expected records"` fails because Node startup has not registered the Google watcher.
- [ ] **Step 3: Extend `register():Promise<void>` in `src/instrumentation.ts`** — Read `node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/instrumentation.md`. Dynamically import/start the Google watcher under the existing Node gate before the forwarder starts, preserving the other registrations. Fix a provider projection or cursor failure in its owning task; report a failing shared validation/stream/apply assertion to Plan 01 with the failing stream and collector/hub readback.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/antigravity-sync.test.ts`, `npm test`, `npx tsc --noEmit` and `npm run lint` all exit 0; both Python suites run through the host entry point.
- [ ] **Step 5: Commit** — `git add src/instrumentation.ts src/lib/telemetry/__tests__/antigravity-sync.test.ts` and `git commit -m "feat(telemetry): start Antigravity ingestion and verify hub replay"`.

## Self-review

| Approved scope | Acceptance |
|---|---|
| §2 CLI calls, fresh/cache/output, tool indices, planner replies and timing | Tasks 1, 5, 6 and 10. §2 invocation turns and optional context are covered by Tasks 2, 5 and 6. |
| §3 native edge ownership | Task 7. The current field inventory supports no positive mapping. Plan 05 owns exec/Herdr edges. |
| §4 file quota, source time and pool inversion | Tasks 9 and 10, including missing mount, newer session and unchanged reread. |
| §5 host/reader masking, age boundary, local source references | Tasks 1, 3–5 and 10. Full local detail is Plan 06; a preview-only export cannot serve complete source text. |
| §6 exhaustive history, live priority, restart and lifecycle | Tasks 2, 3, 5, 6 and 8. Cutover cannot restore inputs already deleted or evicted before installation. |
| §7 store IDs, providers, streams, snapshot parity | Tasks 5, 8 and 10. Tasks 5 and 8 consume 04a’s tail and lifecycle helpers; Task 10 verifies the request count and model split through hub apply. |
| Deliberate limits | Hook-only invocations are identifiable turns. Anonymous legacy timings remain in the snapshot. App/IDE steps stay unpriced. Generic text has no demonstrated result-to-tool key. Skills and per-tool durations lack a source. |

The five Review Focus entries each point to a named failing test. Tasks use the shared store signatures, source-specific IDs and separate conventional commits. No contract change is requested.

## Review responses

- **5 and 6.** Positive tool-result and native-child mappings are deferred until an observed ID or authoritative schema establishes the relationship. On this host the full transcript tools exposed only `name` and `args`, generic rows exposed no tool ID, and no invocation of `invoke_subagent` was present. Tasks 1 and 7 preserve the planner reply and tool step and test rejection of unsupported associations.
