# Quota Sampling, Burn Attribution and Monitor Read APIs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the Analytics and Monitor views a measured quota history, an estimated burn ranking, recursive activity trees and machine-local call inspection.
**Architecture:** The hub polls the existing usage service and prices reconciled calls at query time. Ranking and tree reads share one call population and agent graph. The live view reads an initial snapshot and refreshes changed sessions from the existing SSE stream.
**Tech Stack:** Next.js 16 App Router, strict TypeScript, synchronous better-sqlite3, Node filesystem APIs, Vitest.
**Spec:** docs/superpowers/specs/2026-12-10-per-call-telemetry-design.md
**Contract:** docs/superpowers/plans/2026-12-10-per-call-00-contract.md
**Depends on:** Plan 1 (schema, types, store, masking, sync and SSE). Execute after Plans 2, 3, 4a (Grok), 4b (Antigravity) and 5. Their provider records and links can be supplied as synthetic fixtures for every test here.

## Global Constraints

- Keep SQLite WAL in the `llm-tracker-data` named volume on the three Macs. Provider mounts are read-only. Never mount Antigravity `brain/`.
- Use prepared SQL, composite machine identities and INTEGER epoch milliseconds. Use `{ success: true, data } | { success: false, error: { code, message } }`.
- Poll Claude and OpenAI on the hub every 2 minutes active / 10 minutes idle. Only fresh polls can request a 15-minute heartbeat. Use reading time and minute-bucket reset comparison.
- Use the contract's four `DbProvider` literals, record IDs, window keys, `ModelCallRow`, `ToolStepRow`, `TurnRow`, `QuotaSampleRow`, `SourceRef` and store functions unchanged.
- Read the telemetry tables through `getDb()` with prepared queries. An unfiltered telemetry view includes `anthropic`, `openai`, `xai` and `google`. The legacy `getAnalyticsDb` analytics, `listSessions`, `listAgents` and `getMonitorStats` omit the last two by default. Supply an explicit provider on every legacy-helper call.
- Prices are API list-price proxies. Rank by self weight over priced activity. Label weights `estimated`, observations `measured, whole account` and unpriced activity `no price`. Count API requests using `request_count ?? 1` per reconciled row. Warn strictly above 20% unpriced requests.
- Keep previews masked and capped at 2,000 characters. Preview expiry is 30 days on every machine. Source reads happen only on the originating machine. Preserve nulls for unavailable measurements.
- Keep the ~5 s local / ~7 s hub live targets. Add no hook network calls. Hook self-time comes from `turns.tracker_hook_ms`.
- In DB tests set `process.env.LLM_DATA_DIR = mkdtempSync(...)` before dynamic imports of DB consumers, following `src/lib/__tests__/purge.test.ts:6–23`. Use hand-written synthetic provider lines and isolated temporary roots.

## Review Focus

1. A remote row or a stale byte reference could expose another conversation. Task 10 tests same-ID collisions, moved sources, directory escape, remote ingress and zero remote reads.
2. Sampling can manufacture a history from a display default, cached response or wrong credential. Tasks 1–2 test absent vs real zero, fallback account identity, independent failures and idle-to-active transitions.
3. One call can be reachable through two parent pointers, a cycle or the same ID on a second Mac. Task 5 tests all three plus a session-only parent and an approval review.
4. A collector can sync a late counter tick while a call on an unselected machine spans the whole interval. Task 7 tests ordering, reset boundaries, insufficient samples and unfiltered overlap.
5. One unpriced turn or a surface reporting only steps can change what the ranking appears to mean. Tasks 3 and 6 test reasoning inclusion, price precedence, mixed units, zero denominators and the exact 20% boundary when one Grok turn covers several API requests.

---

## File Structure

Paths below are relative to the repository root. Line ranges refer to the pre-telemetry checkout on `feat/per-call-telemetry`. For files first created by an earlier task, subsequent edits refer to the named export.

| Create or modify | Responsibility |
|---|---|
| `src/lib/providers/{claude-client,claude-parse,openai-client,openai-parse,usage-service}.ts`, `src/types/index.ts` | Preserve observed window presence, observation time and the identity used for that response at the existing fetch boundary. |
| `src/instrumentation.ts`, `src/lib/telemetry/quota-sampler.ts` | Start one hub timer and persist fresh window readings. |
| `src/lib/telemetry/prices.ts`, `src/lib/telemetry/price-seed.ts`, `src/app/api/settings/prices/route.ts` | Resolve rates, seed verified rows and edit them on the hub. |
| `src/lib/telemetry/burn.ts`, `src/app/api/analytics/burn/route.ts` | Select calls, resolve ancestry, aggregate ranks, count unpriced activity and compare account samples. |
| `src/lib/telemetry/tree.ts`, `src/app/api/analytics/burn/tree/route.ts`, `src/app/api/monitor/live-tree/route.ts` | Page drill-down children and read the current forest. |
| `src/app/api/monitor/calls/[machine]/[provider]/[callId]/route.ts` and sibling `full/route.ts`, `src/lib/telemetry/full-text.ts` | Composite-key detail and constrained, masked, local source reading. |
| `src/lib/telemetry/store.ts` (Plan 1) | Coalesce committed local live changes into the same invalidations the hub already sends for sync. |
| `docker-compose.full-text.yml`, `integrations/local-full-text/nginx.conf` | Optional loopback-only access to local text on an otherwise network-accessible Docker tracker. |
| `src/lib/telemetry/__tests__/{quota-observations,quota-sampler,prices,price-settings,burn-graph,burn-ranking,burn-windows,burn-tree,live-tree,call-detail}.test.ts` | One focused suite per task, including route requests and response bodies. |

### Test and wire conventions

Use `NextRequest` and call route exports directly, as in `src/app/api/monitor/__tests__/purge-routes.test.ts`. The snippets below give assertions inside the named Vitest cases. Variables name results of the calls and fixtures described immediately above them. Use the contract store for records, prepared inserts for sessions/agents and explicitly out-of-order sample fixtures. Keep helpers in the owning test until a second test file needs them. Read the installed `node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/route.md` before implementing routes. Await dynamic `params` as in `src/app/api/monitor/agents/[id]/route.ts:6–35`.

### Task 1: Preserve quota observations at the provider boundary

**Files:** Modify `src/lib/providers/claude-parse.ts:55–70,221–312`, `src/lib/providers/claude-client.ts:197–245`, `src/lib/providers/openai-parse.ts:28–44,116–172`, `src/lib/providers/openai-client.ts:42–60`, `src/lib/providers/usage-service.ts:13–21,46–90`, `src/types/index.ts:18–69,85–119`. Test `src/lib/telemetry/__tests__/quota-observations.test.ts`.

**Interfaces:** Consumes the existing `getClaudeUsage(opts?)` and `getOpenAIUsage(opts?)` flows. Produce `getPolledWindows(provider: "anthropic" | "openai"): Promise<QuotaSampleRow[]>` in `usage-service.ts`. On the cached internal usage result carry an optional `quotaObservation` containing only `{account_key: string, observed_at: number, windows: {window_key: string, used_percent: number, resets_at: number | null}[]}`. Strip this internal metadata from ordinary service responses.

- [ ] **Step 1: Write the failing test** — `keeps only observed account windows`. Mock fetch at the two clients and spy on `recordQuotaSample` without starting the sampler. Freeze time at `T = 1_800_000_000_000`. At epoch `T`, feed OAuth Claude `{seven_day:{utilization:0},limits:[{scope:{model:{display_name:"Opus"}},percent:12}]}` and OpenAI `{rate_limit:{primary_window:{used_percent:7,limit_window_seconds:604800,reset_at:1800003645},secondary_window:null}}`. Mock `readCodexAuth()` with account `acct-1` and put a different account ID in the usage response. Repeat a fresh poll with auth account `acct-2`. Test the successful-observation mapping with an unavailable auth ID separately from an actual missing-credentials fetch. In separate fresh polls under `CLAUDE_USAGE_WINDOW=weekly`, use (1) `five_hour:{utilization:0,resets_at:null}` plus `limits:[{kind:"session",percent:0,resets_at:null}]`, (2) only that `limits` array, (3) `five_hour:{utilization:0,resets_at:"2027-01-15T09:00:00Z"}` plus stale `session_usage_percent:0.5`, and (4) only `session_usage_percent:0.12`. Also exercise missing weekly data and a successful session-key fallback for `org-2`. Immediately after polling (3), advance 5,000 ms and call ordinary `getClaudeUsage()` using the populated 30 s cache. Capture the successful dashboard data, transport count and store spy for that read.

```ts
expect(claude.map(s => [s.window_key, s.used_percent, s.account_key])).toEqual([["claude:7d", 0, "default"], ["claude:7d:opus", 12, "default"]])
expect(openai).toEqual([{provider:"openai", account_key:"acct-1", window_key:"codex:10080m", used_percent:7, observed_at:T, resets_at:1_800_003_645_000, source:"poll", thread_id:null}])
expect([otherAccount[0].account_key,observationWithoutAuthId.account_key]).toEqual(["acct-2","default"])
expect(missingCredentialsPoll).toEqual([])
expect([placeholder,sessionLimitOnly]).toEqual([[],[]])
expect(realSession).toEqual([{provider:"anthropic",account_key:"default",window_key:"claude:5h",used_percent:0,resets_at:Date.parse("2027-01-15T09:00:00Z"),observed_at:T,source:"poll",thread_id:null}])
expect(legacy).toHaveLength(1)
expect(legacy[0]).toMatchObject({window_key:"claude:5h",used_percent:12,resets_at:null})
expect(warmData.hideSessionWindow).toBe(true)
expect(Date.parse(warmData.lastUpdated)).toBe(realSession[0].observed_at)
expect([additionalUpstreamCalls,writesDuringCachedRead]).toEqual([0,0])
expect(emptyWeekly).toEqual([])
expect(sessionFallback[0].account_key).toBe("org-2")
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/quota-observations.test.ts -t "keeps only observed account windows"`. Expected: new service export missing.
- [ ] **Step 3: Implement `getPolledWindows(provider: "anthropic" | "openai"): Promise<QuotaSampleRow[]>` in `src/lib/providers/usage-service.ts`** — Share the existing service fetch/cache/credential path, using `fresh: true` and the response metadata from that fetch. Attach the receipt time when the usage body arrives, before awaiting optional credit requests; reuse that timestamp on a cache hit. Convert Claude ISO resets with `Date.parse` and OpenAI Unix-second `reset_at` to raw epoch milliseconds (`reset_at * 1000`). Leave minute bucketing to the comparators. For every OpenAI `codex:*` window use `readCodexAuth()?.accountId ?? "default"` from this machine’s `$CODEX_HOME/auth.json`. Reuse the auth read for the request so the observation keeps the same identity if credentials change mid-poll. For Claude prefer an explicit org/account ID on the usage response, otherwise the account explicitly used for the successful request, otherwise `default`. Claude OAuth may succeed while a different web-session org supplies credits. Preserve legacy percent × 100, genuine 0, scoped model limits and their own reset where reported (otherwise shared weekly reset). Ignore the presentation flag `hideSessionWindow`, absent/placeholder windows, nonfinite/out-of-range percentages and nonpositive/nonintegral minute durations. Map only OpenAI `windows[]` via `windowSeconds / 60`; feature limits/credits have no contract key. A provider failure yields no samples. Verify that existing dashboard JSON and cache tests still pass.

- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/quota-observations.test.ts` must report all cases passing.
- [ ] **Step 5: Commit** — `git add src/lib/providers/{claude-parse,claude-client,openai-parse,openai-client,usage-service}.ts src/types/index.ts src/lib/telemetry/__tests__/quota-observations.test.ts` and `git commit -m "feat(telemetry): preserve observed quota windows and account identity"`.

### Task 2: Schedule fresh polls on the hub

**Files:** Create `src/lib/telemetry/quota-sampler.ts`. Modify `src/instrumentation.ts:8–19`. Test `src/lib/telemetry/__tests__/quota-sampler.test.ts`.

**Interfaces:** Consume `getPolledWindows(provider)`, `recordQuotaSample(s: QuotaSampleRow, opts?: {heartbeatMs?: number}, machineId?: string): boolean`, `isCollectorMode(): boolean` (`src/lib/sync/outbox.ts:146–148`) and `listAgents({current:true,status:"working",limit:1,provider})` for each of the four `DbProvider` literals until a match (`src/lib/db.ts:484–523`). Produce `startQuotaSampler(): () => void`.

- [ ] **Step 1: Write the failing test** — `polls once at active or idle cadence on the hub`. Use fake timers, spy on store writes, mock the existing watcher/forwarder starts and invoke the actual `register()`. Simulate 10 idle minutes, then a working agent only on a collector. Run that transition once with only `xai` active and once with only `google` active, using real DB rows and their explicitly scoped lookup. At the next active deadline only OpenAI succeeds. In a separate active-fleet test, run the actual sampler at 0 through 960,000 ms with a single successful OpenAI window at 7% every 120,000 ms and Claude failing. Wrap the real `recordQuotaSample` with a forwarding spy. Only the sampler calls the store. Read inserted observations from SQLite. Stop and restart, call register twice, and repeat boot with collector mode and edge runtime.

```ts
expect(idlePollTimesMs).toEqual([0, 600_000])
expect(xaiOnlyActivePollTimesMs).toEqual([720_000, 840_000])
expect(googleOnlyActivePollTimesMs).toEqual([720_000, 840_000])
expect(recordQuotaSample).toHaveBeenCalledWith(openaiSample, {heartbeatMs:900_000})
expect(unchangedPollWrites.map(([s,opts])=>[s.provider,s.used_percent,s.observed_at,opts.heartbeatMs])).toEqual(
  Array.from({length:9},(_,i)=>["openai",7,i*120_000,900_000]))
expect(unchangedPollObservations.map(s=>[s.observed_at,s.source])).toEqual([[0,"poll"],[960_000,"heartbeat"]])
expect(failedProviderWrites).toHaveLength(0)
expect(maxConcurrentPollCycles).toBe(1)
expect(collectorStarts + edgeStarts).toBe(0)
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/quota-sampler.test.ts -t "polls once at active or idle cadence on the hub"`. Expected: hub sampler never starts.
- [ ] **Step 3: Implement `startQuotaSampler(): () => void` in `src/lib/telemetry/quota-sampler.ts`** — Behind the Node runtime and `!isCollectorMode()` gates, poll at startup. On a 120,000 ms clock recheck all providers across all machines using the explicitly scoped lookups above, poll if active or 600,000 ms elapsed since the last attempt. Skip an in-flight cycle; settle providers independently. Keep one process-wide timer across repeated registration and clear it on stop. Forward original observations, delegating change detection and heartbeat insertion to Plan 1. Never call the Grok or Antigravity readers here.

- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/quota-sampler.test.ts` must report all cases passing.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/quota-sampler.ts src/instrumentation.ts src/lib/telemetry/__tests__/quota-sampler.test.ts` and `git commit -m "feat(telemetry): sample account quotas at fleet cadence"`.

### Task 3: Seed verified prices and compute one call’s weight

**Files:** Create `src/lib/telemetry/prices.ts` and `src/lib/telemetry/price-seed.ts`. Test `src/lib/telemetry/__tests__/prices.test.ts`.

**Interfaces:** Use Plan 1 `model_prices` and `ModelCallRow`. Produce `PriceRow` with the exact `model_prices` columns/types, `seedPrices(): void`, `listPrices(): PriceRow[]`, `weightUsd(call: ModelCallRow): number | null`. Export `makeWeigher(rows: readonly PriceRow[]): (call: ModelCallRow) => number | null` for one price lookup set per analytics query.

- [ ] **Step 1: Write the failing test** — `matches verified rates and prices each token once`. Seed twice around a user edit. Use explicitly synthetic USD/MTok rates for arithmetic. Use 1,000,000 fresh input, 1,000,000 cache read, 1,000,000 cache write and 2,000,000 total output, of which 1,000,000 is reasoning. Set rates to 2, 0.2, 2.5, 10 and NULL respectively. Repeat these synthetic counts and rates for all four provider literals. Exercise an exact override, two matching prefixes of different lengths, a literal underscore/percent, usage_quality `none`, true zero usage and an unknown model. For a mixed Grok turn use the split below and set the row totals to the sum of its components, `request_count:3`. Give `grok-a` a synthetic input rate of 2 USD/MTok; for `grok-b` set output to 10 and reasoning to 4. Include a decoy rate for the mixed label and for `unsplit`. Build the Claude coverage inventory from Plan 2’s `src/lib/telemetry/__tests__/fixtures/claude-lines.ts` and `src/lib/telemetry/__tests__/claude-ingest.test.ts`. Check the ported Fable and Sonnet IDs before applying documented price exceptions.

```ts
for (const provider of ["anthropic","openai","xai","google"] as const) expect(weightUsd({...fiveClasses,provider})).toBeCloseTo(24.7)
expect(makeWeigher(explicitReasoningRate3)(fiveClasses)).toBeCloseTo(17.7)
const split = {
  "grok-a": {input:1_000_000,output:0,cache_read:0,cache_write:0,reasoning:0},
  "grok-b": {input:0,output:1_000_000,cache_read:0,cache_write:0,reasoning:250_000}
}
const mixed = {...grokTurn,model:"mixed:grok-a+grok-b",model_usage:JSON.stringify(split)}
expect(weightUsd(mixed)).toBeCloseTo(10.5) // 2 + (0.75 × 10 + 0.25 × 4)
expect(makeWeigher(pricesWithoutGrokB)(mixed)).toBeNull()
for (const model_usage of [null,"{}","invalid JSON"]) expect(weightUsd({...mixed,model_usage})).toBeNull()
expect(weightUsd({...mixed,model:"unsplit",model_usage:null})).toBeNull()
expect([exactMatch, longestPrefix, literalMismatch]).toEqual([9, 4, null])
expect([weightUsd(missingPrice),weightUsd(noSplit),weightUsd(pricedZero)]).toEqual([null,null,0])
expect(afterSecondSeed).toEqual(afterUserEdit)
expect(claudeInventory).toEqual(expect.arrayContaining(["claude-fable-5","claude-sonnet-5"]))
expect(idsWithoutVerifiedPriceOrDocumentedException).toEqual([])
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/prices.test.ts -t "matches verified rates and prices each token once"`. Expected: price module missing.
- [ ] **Step 3: Implement `weightUsd(call: ModelCallRow): number | null` and `seedPrices(): void` in `src/lib/telemetry/prices.ts`** — For `unsplit` or `usage_quality:'none'`, return null. When `model_usage` is present, parse its JSON map of model IDs to `{input,output,cache_read,cache_write,reasoning}`. Price each component using its own model ID, then sum the component weights exactly once. Match exact ID first, then longest literal prefix ending in `*`. If any component lacks a price, or the map is malformed/empty, return null for the row. A `mixed:…` row without its map is also unpriced. Only a single-model row without a map uses its top-level model and counters. Apply the contract’s Token convention to every provider: `(input×in + cache_read×cr + cache_write×cw + (output − reasoning)×out + reasoning×(reasoning_per_mtok ?? out)) / 1_000_000`. `output_tokens` includes `reasoning_tokens`. Expose the latter as a display subset; preserve the stored raw counters. The Google writer uses zero for absent cache writes. Seed verified prices transactionally with `ON CONFLICT(model_pattern) DO NOTHING` on first hub price use. Reuse the price snapshot for a whole query; a Settings edit applies on the next read.

**Seed acceptance.** At implementation time enumerate model-valued fields in the tracked fixtures, tests and model lists, including those added by Plans 2, 3, 4a and 4b. Start with `src/lib/telemetry/__tests__/fixtures/claude-lines.ts`, `src/lib/telemetry/__tests__/claude-ingest.test.ts`, `src/lib/__tests__/codex-ingest.test.ts:30–35`, `src/lib/__tests__/fixtures/grok-session-source-fixture.ts:6–44`, `src/lib/monitor/__tests__/grok-live.test.ts:42–56`, `integrations/antigravity/fixtures/analytics.v1.json:25–43` and `hooks/tests/fixtures/antigravity-invocation.json:1–8`. Include Claude Fable/Sonnet and versioned Opus/Haiku IDs, GPT/Codex including `gpt-5-codex` and `gpt-5.6-sol`, Grok 4/4.3-fast/4.3-heavy/4.7 and Gemini 2.5 Pro/3 Pro/3 Flash/3.6 Flash model and display forms. Reconcile the inventory against a checked-in test list; exclude synthetic placeholders, quota pool labels and filenames with an explicit reason.

Fetch each provider’s current first-party price table when implementing. Check the exact SKU or officially documented alias, standard paid text tier, shortest published cache-write lifetime and base context tier. Record the supporting page URL in `source` and the verification date in `as_of` for every row. Use narrow version prefixes only where all covered variants share a verified rate. If a provider includes writes in ordinary input, use the documented input rate for those tokens. Document models/classes without an official mapping as unpriced in the coverage test; invented rates, wildcard family guesses and remembered prices cannot pass review. [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing) · [OpenAI](https://developers.openai.com/api/docs/pricing) · [xAI](https://docs.x.ai/developers/models) · [Google](https://ai.google.dev/gemini-api/docs/pricing)

- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/prices.test.ts` must report all cases passing.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/prices.ts src/lib/telemetry/price-seed.ts src/lib/telemetry/__tests__/prices.test.ts` and `git commit -m "feat(telemetry): seed sourced model prices and weight calls"`.

### Task 4: Read and edit hub prices

**Files:** Modify `src/lib/telemetry/prices.ts` at Task 3’s price exports. Create `src/app/api/settings/prices/route.ts`. Mirror `src/app/api/sync/settings/route.ts:21–66`. Test `src/lib/telemetry/__tests__/price-settings.test.ts`.

**Interfaces:** Produce `putPrices(rows: Omit<PriceRow,"updated_at">[]): PriceRow[]`. GET returns `{prices: PriceRow[]}` sorted by `model_pattern`. PUT accepts `{prices: Omit<PriceRow,"updated_at">[]}` and returns the same data as GET.

- [ ] **Step 1: Write the failing test** — `edits hub prices atomically and preserves other rows`. PUT two edits including `reasoning_per_mtok:null`, read GET, then PUT a mixed batch containing one invalid row. Parameterize invalid inputs with embedded wildcard, bare `*`, negative/nonfinite rate, duplicate pattern, malformed JSON, invalid date and missing source; toggle `isCollectorMode()`.

```ts
expect(saved.status).toBe(200)
expect(await fetched.json()).toEqual(await saved.json())
expect(otherModelAfter).toEqual(otherModelBefore)
expect(invalid.status).toBe(400)
expect(await afterInvalid.json()).toEqual(await beforeInvalid.json())
expect([collectorGet.status,collectorPut.status]).toEqual([409,409])
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/price-settings.test.ts -t "edits hub prices atomically and preserves other rows"`. Expected: settings route missing.
- [ ] **Step 3: Implement `putPrices(rows: Omit<PriceRow,"updated_at">[]): PriceRow[]` in `src/lib/telemetry/prices.ts`** — Validate a nonempty batch, exact required fields, finite nonnegative numeric rates, optional rate represented by explicit NULL, nonblank literal or single trailing wildcard, absolute HTTP(S) source URL and round-trippable YYYY-MM-DD. Bind all values, assign server `updated_at`, UPSERT only supplied patterns in one transaction. Return `INVALID_INPUT` or `HUB_ONLY` envelopes; test normal usage after an edit through `weightUsd`.

- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/price-settings.test.ts` must report all cases passing.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/prices.ts src/app/api/settings/prices/route.ts src/lib/telemetry/__tests__/price-settings.test.ts` and `git commit -m "feat(api): expose editable hub model prices"`.

### Task 5: Resolve recursive ownership once

**Files:** Create `src/lib/telemetry/burn.ts`. Read `src/lib/db.ts:484–544` for agent/session identity. Test `src/lib/telemetry/__tests__/burn-graph.test.ts`.

**Interfaces:** Produce `readBurnGraph(): BurnGraph`. Key agents by `(machine_id,id)`, sessions by `(machine_id,id)` and calls by `(machine_id,provider,call_id)`. `BurnGraph` provides `parent(machine:string, agentId:string): {session_id:string,agent_id:string|null,link_quality:AgentLink["link_quality"]|null}|null` and `descendants(machine:string, agentId:string): ReadonlySet<string>` excluding self. Carry source agent `kind`, `launch_method`, and native session ID in the graph.

- [ ] **Step 1: Write the failing test** — `resolves recursive work without duplicating linked calls`. On machine A seed a Claude orchestrator p, its child a with both pointers to p, a separately sessioned Codex child b of a, a child u whose only link is to p’s session, and guardian g linked to p. Add a mirror p on machine B, a missing parent, and a cycle `cycle-a → cycle-b → cycle-a`. In a separate fixture, Claude child a has the verified same-session `parent_agent_id=p` plus a conflicting stale `link_parent_agent_id=q`. Also read a native exact edge before and after the Plan 5 linker sees weaker evidence. Read the graph twice with insertion order reversed.

```ts
expect([...graph.descendants("A","p")].sort()).toEqual(["a","b","g"])
expect(graph.parent("A","u")).toMatchObject({session_id:"s",agent_id:null})
expect([...graph.descendants("B","p")]).toEqual([])
expect(graph.parent("A","g")?.agent_id).toBe("p")
expect(graph.parent("A","cycle-a")).toBeNull()
expect(graph.parent("A","cycle-b")?.agent_id).toBe("cycle-a")
expect(conflictingGraph.parent("A","a")).toMatchObject({session_id:"s",agent_id:"p",link_quality:"exact"})
expect(nativeAfterWeakerEvidence).toEqual(nativeBefore)
expect(nativeAfterWeakerEvidence.link_quality).toBe("exact")
expect(cycleWalkA).toEqual(cycleWalkReverseInsert)
expect(new Set(cycleWalkA).size).toBe(cycleWalkA.length)
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/burn-graph.test.ts -t "resolves recursive work without duplicating linked calls"`. Expected: graph export missing.
- [ ] **Step 3: Implement `readBurnGraph(): BurnGraph` in `src/lib/telemetry/burn.ts`** — Read `agents` joined to `sessions` on `s.machine_id=a.machine_id AND s.id=a.session_id` through `getDb()`, including agents from all four providers even when their parent uses another provider. Prefer a same-session `parent_agent_id` verified against its machine/session; otherwise resolve `link_parent_agent_id` inside `link_parent_session_id` on the same machine. Attach session-only links to an “agent unknown” session branch. Missing parents leave standalone nodes until sync supplies them. Break a cycle at the lexicographically smallest member’s parent edge; traverse with a visited set. Keep approval reviews visible with `kind:'approval_review'`, including their actual usage under the parent, outside the delegated subagent category. Plan 6 reads edges without calling `setAgentLink` or persisting cycle repairs. Plan 2 owns Claude `agent_tool`, Plan 3 owns Codex `native_subagent`, Plan 4b owns Antigravity `native_subagent`, and Plan 5 owns only `exec_child` and `herdr_child`. An exact edge keeps its quality and parent when weaker evidence arrives.

- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/burn-graph.test.ts` must report all cases passing.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/burn.ts src/lib/telemetry/__tests__/burn-graph.test.ts` and `git commit -m "feat(telemetry): resolve machine-scoped recursive agent ownership"`.

### Task 6: Rank priced self activity and report unpriced counts

**Files:** Modify `src/lib/telemetry/burn.ts` after `readBurnGraph`. Read `src/lib/providers/antigravity-analytics.ts:31–61,256–284,385–398` and `src/lib/analytics/antigravity-session-source.ts:164–201` for surface coverage. Test `src/lib/telemetry/__tests__/burn-ranking.test.ts`.

**Interfaces:** Produce `rankBurn(q: BurnQuery): BurnRanking`. `BurnQuery = {from:number,to:number,group:"agent"|"subagent"|"session"|"model"|"machine"|"provider",provider?:DbProvider,machine?:string}`. `BurnRanking = {rows:BurnActor[],unpriced:UnpricedActivity[],priced_weight_usd:number,call_count:number,unpriced_call_count:number,warning:string|null}`. Each actor has `key` (identity tuple of strings), `self_weight_usd`, `with_descendants_weight_usd`, `share_pct` (nullable), `call_count` (nullable when a mixed turn lacks per-model request counts), `tokens` (five contract token column names), `label:"estimated"`. For splitless records use null for unavailable tokens. Unpriced entries identify machine/provider/session/agent/model where known, `reason`, `unit:"call"|"turn"|"step"`, `count:number|null` (raw units), `call_count:number|null` (represented API requests, null for step-only surfaces), `label:"no price"`, `coverage:"period"|"period_unavailable"`, `snapshot_count:number|null`, `observed_at:number|null` (epoch ms), and `surface:"app"|"ide"|null`. Ordinary unpriced calls/turns have `coverage:"period"` and null snapshot context.

- [ ] **Step 1: Write the failing test** — `ranks self weight and reports unpriced units separately`. Use ended-at `[100,200)`: priced self USD 6 on parent, 3 on child, 1 on grandchild; a fourth priced zero call plus one unpriced call. Set `request_count:null` on these five rows. In a separate threshold fixture, seed eight priced rows with NULL counts plus one unpriced Grok turn with `request_count:2` from `modelCalls`; update the same turn to 3 and query again. For the priced Grok case seed one turn with `request_count:3`, 1,000,000 fresh input tokens at USD 2/MTok and all other token counts zero. Separately rank Task 3’s mixed turn by model and by provider. Seed one priced call per provider in another fixture, with no legacy totals or provider snapshots. Also exercise step-only Google activity, an empty window and a large cache-read/low-weight competitor. Group the fixture six ways, isolate a second machine with reused IDs and check an unpriced ancestor with a priced child. Use separate fixtures for a priced-zero-only denominator and the guardian: seed priced guardian g, delegated b and parent p. For the partial-day case include app=12, ide=4 and cli=9 cumulative steps plus a priced CLI call.

```ts
expect(parent).toMatchObject({self_weight_usd:6,with_descendants_weight_usd:10,share_pct:60,label:"estimated"})
expect(ranking.rows.map(r=>r.self_weight_usd)).toEqual([6,3,1,0])
expect(fiveCalls).toMatchObject({call_count:5,unpriced_call_count:1,warning:null})
expect(atThreshold).toMatchObject({call_count:10,unpriced_call_count:2,warning:null})
expect(aboveThreshold).toMatchObject({call_count:11,unpriced_call_count:3,warning:"More than 20% of API requests have no price; the top-ranked actor may be wrong."})
expect(aboveThreshold.unpriced).toContainEqual(expect.objectContaining({unit:"turn",count:1,call_count:3,label:"no price"}))
expect(pricedGrok.rows[0]).toMatchObject({call_count:3,self_weight_usd:2,tokens:{input_tokens:1_000_000}})
expect(mixedByModel.rows.map(r=>[r.key,r.self_weight_usd,r.call_count])).toEqual([[["grok-b"],8.5,null],[["grok-a"],2,null]])
expect(mixedByProvider).toMatchObject({priced_weight_usd:10.5,call_count:3,unpriced_call_count:0})
expect(allProvidersRank.rows.map(r=>r.key[0]).sort()).toEqual(["anthropic","google","openai","xai"])
expect(emptyWindow).toMatchObject({call_count:0,unpriced_call_count:0,warning:null})
expect(surfaceRows.map(r=>[r.surface,r.unit,r.count,r.coverage,r.snapshot_count,r.label]).sort()).toEqual([
  ["app","step",null,"period_unavailable",12,"no price"],["ide","step",null,"period_unavailable",4,"no price"]])
expect(surfaceRows.every(r=>r.call_count===null)).toBe(true)
expect(surfaceRows.map(r=>r.surface)).not.toContain("cli")
expect(subagentRank.rows.map(r=>r.key)).toEqual([delegatedBKey])
expect(guardianAgentRank.self_weight_usd).toBeGreaterThan(0)
expect(allUnpriced).toMatchObject({rows:[],priced_weight_usd:0})
expect(zeroWeightActorInPositiveRanking).toMatchObject({self_weight_usd:0,share_pct:0})
expect(zeroDenominatorRanking.priced_weight_usd).toBe(0)
expect(zeroDenominatorRanking.rows[0].share_pct).toBeNull()
expect(unpricedAncestor).toMatchObject({self_weight_usd:null,share_pct:null})
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/burn-ranking.test.ts -t "ranks self weight and reports unpriced units separately"`. Expected: rankBurn missing.
- [ ] **Step 3: Implement `rankBurn(q: BurnQuery): BurnRanking` in `src/lib/telemetry/burn.ts`** — Query `model_calls` directly through `getDb()` for all four providers unless a provider is requested. Filter by call completion, provider and machine, then deduplicate by composite call key. For each unique row, add `COALESCE(request_count, 1)` to the ranking’s `call_count` and the owning actor’s self `call_count`; add the same value to `unpriced_call_count` exactly when `weightUsd(call) === null`. For `group=model`, use the same priced components as Task 3, keyed by their actual model IDs with their individual weight and token classes. A mixed turn supplies no per-model request counts: `BurnActor.call_count` is nullable for a model group that includes such a turn. The full request count stays in the ranking total and all groups where the owner is known. If any component is unpriced, list the whole turn once as unpriced and leave it out of priced shares. Grok turns already hold aggregate usage. Sum their five raw token classes and USD weight once per row. Route unpriced observations separately. A pure unpriced actor has no priced row unless needed as an ancestor; represent unavailable self weight as null there. For agent/session totals take a union of reachable eligible call keys, including session-only children only in the parent session total. For model/provider/machine use the same calls for self and inclusive. For subagent emit native and linked work children, preserving the denominator of all filtered priced activity. Sort by self descending then identity. Use `share_pct = self_weight_usd === null || priced_weight_usd === 0 ? null : 100 * self_weight_usd / priced_weight_usd`. Evaluate the warning before rounding or grouping: `call_count > 0 && 5 * unpriced_call_count > call_count`. Step-only activity contributes to neither count. For an unpriced Grok entry, `unit:"turn"` and `count` describe its raw turn rows; `call_count` sums the API requests they represent.

For Google app/IDE, read `readAntigravityAnalytics()` locally and `remoteAntigravity(machine?)` per collector. Include observed per-surface raw step counts with their actual coverage. Existing `history.surfaces[].steps` are cumulative; `history.daily[]` merges CLI, App and IDE. Return each surface’s raw snapshot total as context (`snapshot_count`, `observed_at`) and `count:null, coverage:"period_unavailable"` if the requested period cannot be isolated. Only use `count` for a supported whole-period total. Skip CLI in this list, and never apportion a daily total across surfaces. Test a partial day with 12 app steps, 4 IDE steps and CLI calls; the raw totals survive while the window counts remain null. For Grok preserve `granularity:'turn'`; no synthetic inner call rows.

- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/burn-ranking.test.ts` must report all cases passing.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/burn.ts src/lib/telemetry/__tests__/burn-ranking.test.ts` and `git commit -m "feat(analytics): rank priced activity and disclose unpriced counts"`.

### Task 7: Measure quota rises and expose the burn API

**Files:** Modify `src/lib/telemetry/burn.ts` after `rankBurn`. Create `src/app/api/analytics/burn/route.ts`. Follow `src/app/api/analytics/models/route.ts:7–28`, `src/lib/machine-param.ts:19–37`. Test `src/lib/telemetry/__tests__/burn-windows.test.ts`.

**Interfaces:** Produce `measureWindows(q: Pick<BurnQuery,"from"|"to"|"provider">): MeasuredWindow[]`, `readBurnQuery(url:URL): BurnQuery` and `getBurn(q:BurnQuery): BurnRanking & {windows:MeasuredWindow[]}`. Each window has `provider,account_key,window_key,label:"measured, whole account",rise_points:number|null,unattributed_min_points:number|null,unattributed_label:string|null,ticks:{observed_at:number,used_percent:number,thread_id:string|null}[]`.

- [ ] **Step 1: Write the failing test** — `keeps account rises whole across filters and resets`. Query `[0,1_000)` ms. Insert the following `(observed_at,used_percent,resets_at,source)` tuples **in the listed order** for OpenAI acct-1, `codex:10080m`. The sample at 500 arrives before 300 and 400. Insert a duplicate of the second observation from a different machine. Seed a machine B call `[290,410]` and a machine A call outside the rise intervals. In a separate account use `(100,40,60000)`, `(200,42,120000)`, `(300,43,121000)` to isolate a reset with a rising counter. Add a singleton, a flat pair, a call missing start and conflicting simultaneous readings as separate cases. Seed priced xAI and OpenAI activity and two `grok:weekly` file series with the same observation times and reset: synthetic decoded keys `synthetic-a.weekly-usage.cache` and `synthetic-b.weekly-usage.cache` have SHA-256 prefixes `259a048cadab` and `5e1609025d5c`. Use rises 2→5 and 40→41 respectively, request `group=provider` with `provider=xai` and `provider=nope`, and compare GET with/without `machine=A`.

For reset jitter, use an isolated poll at `(100,10,119500)` and rollout at `(200,13,120500)` with NULL thread IDs and no tracked activity. For open turns, freeze `now=400000` and seed three readings at 100, 200 and 300 with percentages 10, 13 and 18 and identical resets. Use a separate DB per case with one turn started at 50, stored as `running` with NULL end and incomplete call timing. Compare a completed session (`ended_at=150, updated_at=350`), a stale active session (`ended_at=NULL, updated_at=150`) and a fresh active session (`ended_at=NULL, updated_at=400000`).

```ts
const samplesInArrivalOrder = [
  [100,10,60_000,"poll"], [200,13,61_000,"rollout"], [500,1,120_000,"poll"],
  [300,13,60_000,"poll"], [400,15,61_000,"rollout"], [600,5,121_000,"rollout"]
] as const
// Insert these rows before the GETs above. Minute buckets in observation order: 1,1,1,1,2,2.
expect(window.ticks.map(t=>[t.observed_at,t.used_percent])).toEqual([[200,13],[400,15],[600,5]])
expect(positiveResetWindow.rise_points).toBe(1)
expect(jitterWindow).toMatchObject({rise_points:3,unattributed_min_points:3,ticks:[{observed_at:200,used_percent:13,thread_id:null}]})
expect([completedWindow,staleWindow,freshWindow].map(w=>[w.rise_points,w.unattributed_min_points])).toEqual([[8,5],[8,5],[8,0]])
expect(window).toMatchObject({rise_points:9,unattributed_min_points:7,unattributed_label:"at least 7 points unattributed",label:"measured, whole account"})
expect(filtered.windows).toEqual(all.windows)
expect(filtered.rows).not.toEqual(all.rows)
expect([singleton.rise_points,observedFlat.rise_points]).toEqual([null,0])
expect(unknownStart.unattributed_min_points).toBe(0)
expect(window.ticks.every(t=>!("agent_id" in t || "allocated_points" in t))).toBe(true)
expect(invalidRange.status).toBe(400)
expect(invalidProvider.status).toBe(400)
expect(await invalidProvider.json()).toMatchObject({success:false,error:{code:"INVALID_INPUT"}})
expect(xaiResponse.status).toBe(200)
expect(xaiData.rows.map(r=>r.key)).toEqual([["xai"]])
expect(xaiData.windows.map(w=>[w.provider,w.account_key,w.window_key,w.rise_points]).sort()).toEqual([
  ["xai","259a048cadab","grok:weekly",3],["xai","5e1609025d5c","grok:weekly",1]])
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/burn-windows.test.ts -t "keeps account rises whole across filters and resets"`. Expected: burn route / measurement export missing.
- [ ] **Step 3: Implement `measureWindows(q: Pick<BurnQuery,"from"|"to"|"provider">): MeasuredWindow[]` and `getBurn(q:BurnQuery)` in `src/lib/telemetry/burn.ts`** — Read `quota_samples` directly. For Grok, preserve Plan 4a’s `account_key` verbatim: the first 12 hex characters of SHA-256 of the decoded Grok Bot cache key. Never substitute `default` or rehash the stored value. Partition by provider/account/window across machines, order by `observed_at`, collapse identical readings at one instant. Treat conflicting simultaneous readings as a break. Only compare adjacent observed endpoints wholly inside `[from,to)`; do not interpolate partial boundary intervals. For known resets compare `Math.round(resets_at / 60_000)` on both raw epoch-ms values. Break on changed reset minute, known↔unknown reset or decrease. For two absent resets compare nondecreasing readings as observed. Sum positive differences and keep zero for an observed flat pair. No comparable pair means null. Expose rollout ticks for increases only as timeline context, with no actor assignment.

For each positive interval `(a,b]`, test a fleet-wide overlap independently of the ranking and its filters: `start <= b && end > a`, including calls excluded by the ranking end-time predicate. When the start is missing, use turn start then session start as the earliest possible bound. If neither is known, an ending after `a` can overlap, so withhold that interval from the lower bound. For an incompletely timed turn with `outcome='running'` and NULL end, join its own session by machine and session ID. Treat the turn as ongoing only if `sessions.status='active'` and `sessions.updated_at >= now - STALE_SESSION_MS` using the tracker’s existing freshness window. Otherwise bound its end by `COALESCE(sessions.ended_at, sessions.updated_at)` and apply the same overlap test. Share this read-time rule with Tasks 8–9 and preserve the stored turn. A detected overlap suppresses the entire delta for attribution. Verify whole-account windows even when the selected machine has no rows. GET takes optional provider/machine and group (default `agent`), decimal safe integer `from,to` (default trailing 7 d, `0 <= from < to`); the client expresses 5 h/today/custom as absolute bounds. Invalid group/provider/range returns `400 INVALID_INPUT`, invalid machine uses `invalidMachineResponse()`. For this route validate a supplied provider against all four `DbProvider` literals before querying. Only absent, empty or `all` means unscoped. The permissive `readProvider` at `src/lib/provider-param.ts:10–12` would silently broaden `nope`. Exercise all four valid literals.

- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/burn-windows.test.ts` must report all cases passing.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/burn.ts src/app/api/analytics/burn/route.ts src/lib/telemetry/__tests__/burn-windows.test.ts` and `git commit -m "feat(api): expose measured account rises alongside burn estimates"`.

### Task 8: Page drill-down children at every level

**Files:** Create `src/lib/telemetry/tree.ts` and `src/app/api/analytics/burn/tree/route.ts`. Test `src/lib/telemetry/__tests__/burn-tree.test.ts`.

**Interfaces:** Consume `BurnQuery`, `readBurnQuery`, `rankBurn`, `readBurnGraph`, `makeWeigher`. Produce `readBurnTree(q: BurnQuery, parent:string|null, limit:number, offset:number): TreePage`. `TreePage={nodes:TreeNode[],next_offset:number|null}`. Nodes have `id,parent_id,kind,name,has_children` and applicable burn metrics, source, link fields, `tracker_hook_ms` on calls. Kinds: `machine|session|agent|unknown_agent|model|call|step`.

- [ ] **Step 1: Write the failing test** — `pages each tree level with the ranking totals`. Seed two siblings at each level, three agent depths, a linked child session, a session-only link, two model names containing punctuation and two same-timestamp calls. Walk actual GET pages with `limit=1`, passing each emitted ID back as `parent`; repeat on an unchanged DB. Join turn hook time 7, other hooks 31, and a turn with unknown tracker time. In a separate branch, page one Grok model whose sole single-model turn row covers three requests. Seed four separate priced sessions (one per provider) without legacy totals/snapshots; collect provider IDs while traversing their call nodes. In a separate tree, follow each constituent model of Task 3’s mixed turn to the same call detail. Page calls joined to Task 7’s completed, stale and fresh sessions with an open turn. Use the same frozen clock and timestamps.

```ts
expect(paths).toContainEqual(["machine","session","agent","agent","agent","model","call","step"])
expect(allIdsAtEachParent.map(ids=>new Set(ids).size)).toEqual(allIdsAtEachParent.map(ids=>ids.length))
expect(secondWalk).toEqual(firstWalk)
expect(parentNode.with_descendants_weight_usd).toBe(parentRanking.with_descendants_weight_usd)
expect([...providersInWalk].sort()).toEqual(["anthropic","google","openai","xai"])
expect(mixedModelChildren.map(n=>[n.name,n.self_weight_usd,n.call_count]).sort()).toEqual([["grok-a",2,null],["grok-b",8.5,null]])
expect(mixedDetailKeysUnderA).toEqual([mixedTurnDetailKey])
expect(mixedDetailKeysUnderB).toEqual([mixedTurnDetailKey])
expect(grokModelNode.call_count).toBe(3)
expect(grokCallPage.nodes.map(n=>n.call_count)).toEqual([3])
expect([knownCall.tracker_hook_ms,unknownCall.tracker_hook_ms]).toEqual([7,null])
expect([completedCall.turn,staleCall.turn,freshCall.turn]).toEqual([
  {status:"ended",ended_at:150,outcome:null}, {status:"ended",ended_at:150,outcome:null},
  {status:"running",ended_at:null,outcome:"running"}
])
expect(lastPage.next_offset).toBeNull()
expect(outsideFilter.nodes).toEqual([])
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/burn-tree.test.ts -t "pages each tree level with the ranking totals"`. Expected: tree route missing.
- [ ] **Step 3: Implement `readBurnTree(q: BurnQuery, parent:string|null, limit:number, offset:number): TreePage` in `src/lib/telemetry/tree.ts`** — Read `model_calls`, `tool_steps` and `turns` directly through `getDb()` with Task 5’s machine-scoped graph. GET accepts burn filters plus `parent` (absent = root), `offset` (default 0) and `limit` (default 50, 1–100). Use a base64url JSON tuple of kind and composite identity for node IDs, validate decoded arity/types and reapply scope on every read. Emit root machines, root sessions, and nested child agents at their resolved location, retaining their native session ID. Session-only children appear below “agent unknown”. Session IDs in the node tuple include machine/provider/session; agent tuples add agent ID; model tuples add the model literal. Call/step tuples use the contract primary keys. An agent page mixes child agents and its own models, models page calls, calls page steps. Order by kind then identity, calls newest completion first with call ID tie-break, steps by time then ID. Fetch `limit+1` at the requested level; never serialize a whole tree to slice it. Include a nullable `turn` summary on call nodes with `status`, `ended_at` and `outcome`. Apply Task 7’s freshness rule when projecting open turns. Show inactive or stale turns as ended at the session bound with outcome unavailable (`null`), and fresh active turns as running. Keep a recorded end and outcome when supplied. Use Task 6’s request counts for tree metrics. Under a model, page each matching composite call key once. A mixed turn can be reached from each constituent model. Show that model’s contribution on its branch and resolve the same call-detail key from either branch. Agent/session totals and live last-N lists deduplicate by the original composite key. Reuse ranking’s set/price/label rules, include unpriced nodes, and keep whole-account overlays at the burn root. Test malformed paging and parent IDs (400), terminal steps, and no call/step leakage across machines.

- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/burn-tree.test.ts` must report all cases passing.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/tree.ts src/app/api/analytics/burn/tree/route.ts src/lib/telemetry/__tests__/burn-tree.test.ts` and `git commit -m "feat(api): page the recursive burn drill-down tree"`.

### Task 9: Serve the live forest and reconcile session deltas

**Files:** Modify `src/lib/telemetry/tree.ts` after `readBurnTree`, and Plan 1’s local write path in `src/lib/telemetry/store.ts`. Create `src/app/api/monitor/live-tree/route.ts`. Reuse `src/lib/ws.ts:17–37` and `src/app/api/monitor/stream/route.ts:12–43`. Test `src/lib/telemetry/__tests__/live-tree.test.ts`.

**Interfaces:** Produce `readLiveTree(n:number, machine?:string, session?:string): LiveSnapshot`. GET accepts optional `limit` (default 10, 1–100), `machine`, `session`; session requires a concrete machine. `LiveSnapshot={roots:LiveAgent[],removed_sessions:{machine_id:string,session_id:string}[]}`. Each `LiveAgent` has machine/session/agent identity, parent identity, `kind`, `launch_method`, `link_quality`, `status`, `active_skill:string|null`, `children`, `calls` and `steps`. A call includes its stored turn self-time. Reuse the contract event `{type:"telemetry_updated",data:{machine_id,session_ids}}`.

- [ ] **Step 1: Write the failing test** — `hydrates live activity and refreshes only committed changed sessions`. Seed four fresh active root sessions, one per provider, each with its own working agent and call. Query unfiltered with no snapshots available. In the delta fixture use an active remote agent, idle sibling, stale former orchestrator, a current explicit Skill step, a new call lacking attribution after a finished Skill, a Codex step without a call ID and a pending hook step. Connect the actual stream, hydrate, commit a local change, decode one application frame and request its changed subtree. Repeat with hub sync, a rolled-back write, an identical replay, a deactivated session and a reparented child. At Task 7’s frozen clock and timestamps, retain the stale former orchestrator as a structural ancestor of a fresh active child. Give each a recent call joined to its own open turn. Repeat with the ancestor completed at 150 and updated at 350. Check the ancestor and child in both the full snapshot and scoped refresh.

```ts
expect(fleet.roots.flatMap(r=>r.calls.map(c=>c.provider)).sort()).toEqual(["anthropic","google","openai","xai"])
expect(latest.calls.map(c=>c.call_id)).toEqual(["c3","c2"])
expect(latest.steps.map(s=>s.step_id)).toEqual(["running","without-call"])
expect([runningSkill.active_skill,afterSkill.active_skill,codex.active_skill]).toEqual(["review",null,null])
expect(latest.calls[0].tracker_hook_ms).toBe(7)
expect([staleAncestorCall.turn,completedAncestorCall.turn,activeChildCall.turn]).toEqual([
  {status:"ended",ended_at:150,outcome:null}, {status:"ended",ended_at:150,outcome:null},
  {status:"running",ended_at:null,outcome:"running"}
])
expect(decodedFrame).toEqual({type:"telemetry_updated",data:{machine_id:"local",session_ids:["s"]}})
expect(changedSubtree).toEqual(sameSubtreeInFreshSnapshot)
expect(removed.removed_sessions).toContainEqual({machine_id:"A",session_id:"s"})
expect(replayAndRollbackFrames).toHaveLength(0)
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/live-tree.test.ts -t "hydrates live activity and refreshes only committed changed sessions"`. Expected: live-tree route missing.
- [ ] **Step 3: Implement `readLiveTree(n:number, machine?:string, session?:string): LiveSnapshot` in `src/lib/telemetry/tree.ts`** — Use prepared `getDb()` reads of `agents`, `sessions`, `model_calls`, `tool_steps` and `turns` across all four providers. Apply the current-session predicate at `src/lib/db.ts:492–523`, include working/idle agents of fresh active sessions plus structural ancestors of active children. Query all current identities directly, preserving machine/session joins and Grok hook-duplicate exclusion; bound recent calls and steps independently per agent with composite keys, descending timestamp then ID. Use Task 8’s turn summary on returned calls, including calls on structural ancestors. Evaluate freshness against each turn’s own session for snapshots and deltas. Limit current-turn skill attribution to ongoing turns. Read explicit running Skill steps, or the latest current-turn call’s own skill; do not carry an earlier attribution into a new unattributed call. Keep unassociated steps at the agent. Include source/quality and null timings. Scoped refresh returns the affected root forest and machine/session IDs for client replacement, including empty tombstones for ended sessions.

Open the SSE stream first, buffer invalidations during the initial GET, then refresh affected roots. The stream uses `event: message` with JSON `type`, not `event: telemetry_updated`. On reconnect or parent topology change fetch the full snapshot, so an old root can disappear. For ordinary edits re-read only named machine/session subtrees. Reuse Plan 1's post-commit sync notification. For local live changes, coalesce `(machine,session)` in a microtask after the synchronous outer transaction completes. Capture the final expected row hash for each pending composite key and verify the committed hash before emitting; rollbacks must produce no delta. Skip unchanged upserts, expiry clears and backfill floods. Exercise actual store and sync writes rather than calling `broadcastEvent` in the test; also exercise an agent-only start/stop through the existing `agent_updated`/`session_updated` messages. Cancel the test stream and verify listener removal.

- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/live-tree.test.ts` must report all cases passing.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/tree.ts src/lib/telemetry/store.ts src/app/api/monitor/live-tree/route.ts src/lib/telemetry/__tests__/live-tree.test.ts` and `git commit -m "feat(monitor): expose live trees and session invalidations"`.

### Task 10: Return call detail and open masked source text locally

**Files:** Modify `src/lib/telemetry/tree.ts` after `readLiveTree`. Create `src/lib/telemetry/full-text.ts`, `src/app/api/monitor/calls/[machine]/[provider]/[callId]/route.ts`, `src/app/api/monitor/calls/[machine]/[provider]/[callId]/full/route.ts`, `docker-compose.full-text.yml` and `integrations/local-full-text/nginx.conf`. Test `src/lib/telemetry/__tests__/call-detail.test.ts`.

**Interfaces:** Produce `getCallDetail(machine:string,provider:DbProvider,callId:string): CallDetail|null` in `tree.ts`, where `CallDetail={machine_id:string,call:ModelCallRow,steps:ToolStepRow[],turn:TurnRow|null,tracker_hook_ms:number|null}`. Produce `readFullText(detail:CallDetail,localAccess:boolean): Promise<{available:true,text:string}|{available:false,machine_label:string}>` in `full-text.ts`. Both GET routes await `params: Promise<{machine:string,provider:string,callId:string}>`.

- [ ] **Step 1: Write the failing test** — `reads only matching masked text on its originating machine`. Seed identical call/turn/step IDs locally and on a second machine labelled `Studio`. Write only synthetic provider records in temporary roots, including multibyte text before the byte offset, an allowed reply longer than 2,000 characters, a credential marker, dropped fields, and a neighboring call. Parameterize missing/rotated source, invalid ref, unsafe path, symlink and unauthorized ingress. Generate the following records through each provider’s writer so the route receives the same `source_ref` as production. For Claude, interleave two same-message public text fragments with a foreign message and a tool block. For Codex write the unique same-turn completed AgentMessage and a later usage row at different offsets. Run the same case in a plain rollout and a Zstd archive, compressing a multibyte prefix (line 1) followed by the reply (line 2) and its accounting row. Add a foreign-turn-only case. For Grok feed two `agent_message_chunk.content` fragments in one verified turn plus a chunk in the next turn. For Antigravity feed short and capped text-bearing planner replies and a tool-only step to the host export. Use a fixture session key `0123456789abcdef`, step 7 for the short reply, and the local machine label `Test Mac`. Include an unrelated generic row. Use distinct synthetic markers, a maskable credential in each matched reply and a Grok reply longer than the preview cap. Compare detail with stored previews. For Claude, Codex and Grok compare `/full` with the complete masked reply. For Google count file opens during `/full` independently of fixture creation. Run tests with network fetch stubbed to throw.

```ts
expect(localDetail).toMatchObject({machine_id:"local",call:{call_id:"c"},steps:[{step_id:"s"}],turn:{hook_ms:31,tracker_hook_ms:7},tracker_hook_ms:7})
expect(untimed.tracker_hook_ms).toBeNull()
expect(full).toEqual({available:true,text:expectedFullMaskedReply})
expect(expectedFullMaskedReply.length).toBeGreaterThan(2000)
expect(claudeFull).toEqual({available:true,text:maskedClaudeFragmentsInOrder})
expect(replyRef.offset).not.toBe(usageRef.offset)
expect(archiveRef).toEqual({path:"archived_sessions/rollout-sample.jsonl.zst",offset:Buffer.byteLength(archivePrefix),line:2})
expect(archiveFull).toEqual({available:true,text:expectedCodexReply})
expect(plainCodexFull).toEqual(archiveFull)
expect(foreignTurnOnlyFull.available).toBe(false)
expect(grokDetail.call.preview).toBe(maskedGrokTurn.slice(0,2000))
expect(grokFull).toEqual({available:true,text:maskedGrokTurn})
expect(agyDetail.call.preview).toBe(maskedPlannerReply.slice(0,2000))
expect(JSON.parse(agyDetail.call.source_ref!)).toEqual({path:"calls/planner/0123456789abcdef/7.jsonl",offset:0,line:1})
expect(agyFull).toEqual({available:false,machine_label:"Test Mac"})
expect(googleFullFileOpens).toBe(0)
expect([toolOnlyFull.available,clippedExportFull.available]).toEqual([false,false])
expect(remoteFull).toEqual({available:false,machine_label:"Studio"})
expect(remoteFileOpens + remoteFetches + rejectedIngressFileOpens).toBe(0)
expect(stale.available || escaped.available || unsupported.available).toBe(false)
expect(missing.status).toBe(404)
expect(fullResponse.headers.get("cache-control")).toContain("no-store")
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/call-detail.test.ts -t "reads only matching masked text on its originating machine"`. Expected: call detail / full route missing.
- [ ] **Step 3: Implement `getCallDetail(machine:string,provider:DbProvider,callId:string)` and `readFullText(detail:CallDetail,localAccess:boolean)` in `src/lib/telemetry/tree.ts and src/lib/telemetry/full-text.ts`** — Validate machine/provider and nonempty call ID; join steps and optional turn by machine/provider/ID, order steps chronologically. For an existing remote record return the unavailable object before parsing its reference or touching the filesystem/network. Use `LOCAL_MACHINE_ID` (`src/lib/machine.ts:4–14`) and the stored label or machine ID (`src/lib/db.ts:817–831`). Return 404 for a missing composite key. For a local record require trusted local ingress before opening a file. Always send `Cache-Control: no-store` for `/full`.

Detail returns the persisted masked `call.preview` for local and synced calls, including Grok and Antigravity. For `google`, return the unavailable envelope with the machine label from `/full` before opening any file, including on trusted local ingress. For supported full-text providers, only the local `/full` handler follows the persisted `SourceRef {path,offset,line}`. Apply the four producer associations below.

| Provider | Authorized source and reply association |
|---|---|
| Claude (Plan 2) | Under `claudeProjectsDir()`, verify the same session, agent stream and assistant `message.id === call_id` at the reference. Assemble that message’s public text blocks in transcript order using Plan 2’s fragment grouping, excluding tools, thinking and other message IDs. See `docs/superpowers/research/2026-12-10-per-call/claude-transcript-fields.md:45–49`. |
| Codex (Plan 3 Tasks 4 and 7) | Resolve relative to the writer’s Codex home, including an archive-only home. Allow `sessions/**/rollout-*.jsonl` and `archived_sessions/**/rollout-*.jsonl.zst`. For plain files read the UTF-8 JSONL record at the byte boundary. For archives stream from frame start through `node:zlib.createZstdDecompress()`, count **decompressed bytes**, then decode the complete JSONL line at the stored offset and line. Validate Plan 3’s same-thread/same-turn AgentMessage association with the requested response, using its explicit response ID or the unique candidate in its accounting interval. A usage record, a foreign turn or ambiguous candidates cannot supply reply text. |
| Grok (Plan 4a) | Under the Grok sessions root, resolve the turn’s text-bearing reference in its own `updates.jsonl`. Use the writer’s verified turn boundaries and concatenate only that turn’s public `agent_message_chunk.content` in file order. Apply masking after assembly, including credentials split across chunks. The usage record supplies counters; other turns, tool updates and session-wide chat history supply no reply bytes for this read. |
| Antigravity (Plan 4b) | Allow `calls/planner/<s16>/<step>.jsonl` relative to `ANTIGRAVITY_USAGE_DIR` as a preview source reference only. Plan 4b matches the session and planner step and supplies the masked, capped preview. Detail uses the persisted preview, including NULL after expiry. The export supplies no full-text source, even for a short reply. Keep `brain/` outside the container. |

For each full-text source opened, verify canonical containment including symlinks, regular-file type, integer byte offset and line boundary. Check the identity even after a file rotates. Stream bounded chunks, close handles and decompression streams on every outcome, and project only the matched public reply. Apply Plan 1 dropped-field/environment rules and `maskSecrets(text)` before responding without preview truncation. Missing files, incomplete or corrupt records, and ambiguous associations return the unavailable envelope.

**Local transport acceptance.** `docker-compose.yml:7–8` publishes the unauthenticated tracker on every interface. Row identity alone cannot distinguish a browser on this Mac. Keep the normal shared deployment returning unavailable for full text. Add an opt-in Compose overlay with one private Next upstream and a two-listener reverse proxy **on the same machine**, preserving the named volume and existing service. Replace the tracker's published ports via Compose `!reset []`. Publish the ordinary UI/API on 3789 and a same-origin local UI/API on `127.0.0.1:3790`. Strip any incoming private-ingress header on both listeners; set it only at the loopback listener, allow only loopback Host/Origin there, and disable proxy buffering on SSE. Use the server-only switch TELEMETRY_PRIVATE_INGRESS=1 and proxy-supplied X-Tracker-Local-View: 1. Enable trust in this header only in the isolated overlay; the direct/default Next process ignores it. Apply the same arrangement on a collector for its own local viewer. No hub-to-collector requests. In an isolated Compose project with unused ports and synthetic source, verify ordinary routes/SSE on the shared listener, identical remote unavailability on both, denial of a spoofed header on the shared listener, and masked local text on the loopback listener. Check rendered Compose config for no published upstream port. Do not change a running deployment.

- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/call-detail.test.ts` must report all cases passing. Run `npm test`, `npx tsc --noEmit` and `npm run lint`; all three must exit 0.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/tree.ts src/lib/telemetry/full-text.ts 'src/app/api/monitor/calls/[machine]/[provider]/[callId]/route.ts' 'src/app/api/monitor/calls/[machine]/[provider]/[callId]/full/route.ts' docker-compose.full-text.yml integrations/local-full-text/nginx.conf src/lib/telemetry/__tests__/call-detail.test.ts` and `git commit -m "feat(monitor): expose call detail and machine-local masked text"`.

## Scope check

| Approved design | Acceptance evidence |
|---|---|
| §4 polling, observation time, identity and heartbeat | Tasks 1–2. Plan 1 owns deduplication; Plans 3, 4a and 4b own rollout and file samples. |
| §4 editable official model rates, estimated self/inclusive rankings, unknown prices | Tasks 3–6. The threshold uses represented API requests from `request_count` (NULL = 1); desktop/IDE step counts retain their original unit and coverage. |
| §4 whole-account movement, reset boundaries, unattributed lower bound and tick context | Task 7. No actor allocation, calibration or numeric residual in v1. |
| §8 paged historical tree and live snapshot/delta contract | Tasks 8–9. Part 2 owns rendering, including estimated weights as a proxy for subscription burn. |
| §5 machine-local text and §6/§8 hook self-observation | Tasks 8–10 read the producer's turn measurement unchanged. Plan 2 extracts it; Plan 1 owns masking patterns, preview expiry and purge. |

## Contract changes requested

- **Antigravity windowed surface counts.** To give an exact App/IDE step total for arbitrary sub-day ranges, Plan 4b would need time-bounded per-surface step changes. Current per-surface snapshots expose lifetime counts and mixed-surface daily history. Task 6 exposes coverage and the original counts without synthesizing a window split.
