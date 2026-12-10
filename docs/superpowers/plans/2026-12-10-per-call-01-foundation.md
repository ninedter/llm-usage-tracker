# Per-call Telemetry Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the four provider readers one durable, privacy-preserving store whose live records, historical records and quota observations reach the hub.
**Architecture:** Each tracker writes to its own SQLite database. The collector pages local records by origin and the hub applies the same store functions under the validated collector ID from the authenticated sync request. Collectors ship explicit tombstones for superseded records. Each database expires previews, purges sessions and masks its pre-upgrade event log locally.
**Tech Stack:** Next.js 16 App Router, strict TypeScript, Node crypto, synchronous better-sqlite3 in WAL mode, Python 3 standard library, Vitest.
**Spec:** docs/superpowers/specs/2026-12-10-per-call-telemetry-design.md
**Contract:** docs/superpowers/plans/2026-12-10-per-call-00-contract.md
**Depends on:** No earlier implementation plan. Use the shared contract as the source for all column definitions and public interfaces.

## Global Constraints

- Docker on three Macs. Keep SQLite on the `llm-tracker-data` named volume and transcript mounts read-only.
- Use prepared raw SQL, synchronous transactions, INTEGER epoch milliseconds and `LOCAL_MACHINE_ID` (`local`) for omitted machine arguments. Keep nulls for unavailable measurements.
- Cap previews at 2,000 characters after masking. Clear after `30 * 86_400_000` ms on every machine. Keep session metadata until its session is purged.
- A hook runs as one `python3 -S` process. Keep existing network deadlines. The separate linking plan may call `hc get` at most once per session start with about a 200 ms timeout.
- Use `{ success: true, data } | { success: false, error: { code, message } }`. Keep the 500-row wire-array limit, the 2 s live tick and the ~5 s local / ~7 s hub targets.
- Plan 6’s post-commit store notifier is the sole local producer of `telemetry_updated`. It coalesces changed live rows per `(machine, session)` after the outer transaction commits. Plan 1 keeps the separate hub-apply emitter in Task 12.
- Store the reading's own observation time. Codex may expose only `codex:10080m`. Only a fresh Claude/OpenAI poll can generate a heartbeat.
- Preserve provider-relative source references and the existing text-free snapshots. Use hand-written synthetic fixtures. Set `LLM_DATA_DIR` to a new temporary directory **before** importing the DB in tests.

## Review Focus

1. A deployed DB upgrades with its existing parent relationships, totals and sync position intact. Task 1, `upgrades a populated database twice`.
2. A secret in a tool result crosses the preview boundary and travels in an event or a path. Tasks 3 and 12, `masks before slicing the hook payload` and `keeps hook secrets off the hub`.
3. A collector reconnects after 31 days with no open Monitor. Tasks 9 and 13, `expires offline previews with retention disabled` and `sends empty expired previews on reconnect`.
4. Identical transcript rows or hub retries can trigger a resend or restore expired text. Tasks 4 and 12, `keeps the sequence stable on replay` and `applies telemetry once under the collector id`.
5. A 100,000-row backfill holds the forwarder's single flight while a new call waits. Task 13, `sends a live call between two backfill pages`.

---

## File Structure

Paths and line ranges below refer to the starting branch. Test assertions use synthetic fixtures; create each fixture in the task that first needs it.

| Files to create | Responsibility |
|---|---|
| `src/lib/telemetry/schema.ts` | Seven contract tables, indexes, sequence triggers and eight guarded agent columns. |
| `src/lib/telemetry/store.ts` | Machine-scoped writes and reads, atomic deletions, quota deduplication, parser cursors and derived totals. |
| `src/lib/telemetry/deletion-key.ts` | Pure table allowlist, key validation and canonical encoding shared by local storage and wire intake. |
| `hooks/secret-patterns.json`, `src/lib/telemetry/redact.ts` | Shared portable patterns and TypeScript redaction/preview functions. |
| `src/lib/telemetry/retention.ts` | Sticky preview expiry, legacy event migration and headless maintenance scheduling. |
| `src/lib/telemetry/__tests__/fixtures/rows.ts` | Typed synthetic row builders shared by DB, wire and relay tests. |
| `src/lib/telemetry/__tests__/providers.test.ts`, `redact.test.ts`, `store.test.ts`, `deletions.test.ts`, `quota.test.ts`, `retention.test.ts`, `wire.test.ts` (all in the same directory) | Public provider mapping, Python/TS parity, persistence, atomic deletions, quota history, expiry and wire validation respectively. |

| Existing files to modify | Responsibility in this plan |
|---|---|
| `src/lib/db.ts`, `src/types/index.ts` | Migration entry point, maintenance/purge and shared row, stream and result types. |
| `src/lib/provider-param.ts`, `src/lib/monitor-ingest.ts` | Recognize all four DB provider IDs in filters and event intake. |
| `src/lib/analytics/provider-activity.ts`, `src/lib/analytics/db-session-source.ts`, `src/lib/monitor/frontier-types.ts`, `src/lib/monitor/current.ts`, `src/components/ui/ProviderFilter.tsx` | Exhaustive DB maps, source dispatch and public labels. |
| `src/components/monitor/AgentCard.tsx`, `src/components/monitor/AgentMonitorPanel.tsx` | Exhaustive Monitor provider badge styles and empty-feed hints. |
| `.dockerignore` | Include the shared redaction patterns in the Docker builder context. |
| `src/app/api/monitor/clear/route.ts` | Expose all seven purge counts through the DELETE response type. |
| `hooks/agent-monitor-hook.py` | Sanitize fields before constructing the body sent to any tracker. |
| `src/instrumentation.ts` | Start privacy maintenance before watcher and forwarder startup. |
| `src/lib/sync/types.ts`, `src/app/api/ingest/v1/sync/route.ts` | Row validation, result shape and per-array limits. |
| `src/lib/sync/outbox.ts`, `src/lib/sync/apply.ts`, `src/lib/sync/forwarder.ts`, `src/lib/ws.ts` | Wire projection, hub writes, acknowledged paging, live priority and SSE. |
| `src/app/api/monitor/__tests__/purge-routes.test.ts` | Verify the clear route returns all seven counts. |
| `src/lib/__tests__/machine-migration.test.ts`, `src/lib/__tests__/schema.test.ts`, `src/lib/__tests__/purge.test.ts` | Upgrade, fresh schema and purge compatibility. |
| `src/lib/sync/__tests__/outbox.test.ts`, `apply.test.ts`, `forwarder.test.ts` (same directory), `src/app/api/__tests__/sync-route.test.ts` | Exercise public sync entry points, limits, complete cursor sets and retention eligibility. |

Research anchors: the Claude inventory §1 documents repeated message IDs; the Codex inventory §“Model usage and quota” distinguishes per-response usage from running totals. The Grok/Antigravity inventory distinguishes turn-level and call-level observations. Keep those distinctions in fixtures. For any Next.js implementation change, read the corresponding installed guide under `node_modules/next/dist/docs/` first.

### Task 1: Upgrade fresh and existing databases

**Files:** Create `src/lib/telemetry/schema.ts`. Modify `src/lib/db.ts:129–132,181–225,298–305`. Test `src/lib/__tests__/machine-migration.test.ts:13–124` and `src/lib/__tests__/schema.test.ts:12–54`.

**Interfaces:** Consumes `getDb(): Database.Database` and the contract’s **Tables** section. Produces `migrateTelemetryStorage(d: Database.Database): void`. Move the existing `hasColumn(d: Database.Database, table: string, column: string): boolean` into schema.ts and import it in db.ts to avoid a circular module dependency.

- [ ] **Step 1: Write the failing test** — `upgrades a populated database twice`. Use the existing `seedLegacyDb` fixture in a separate temporary directory. Exercise the actual first `getDb()`, save a nonzero sync cursor, close/reset modules, then open through `getDb()` again. Assert on the reopened handle:

```ts
expect(pk("model_calls")).toEqual(["machine_id", "provider", "call_id"])
expect(pk("tool_steps")).toEqual(["machine_id", "provider", "step_id"])
expect(pk("turns")).toEqual(["machine_id", "provider", "turn_id"])
expect(pk("quota_samples")).toEqual(["machine_id","provider","account_key","window_key","observed_at"])
expect(pk("sync_deletions")).toEqual(["machine_id","table_name","row_key"])
expect(d.pragma("table_info(model_calls)")).toContainEqual(expect.objectContaining({name:"request_count",type:"INTEGER",notnull:0,dflt_value:null}))
expect(d.pragma("table_info(model_calls)")).toContainEqual(expect.objectContaining({name:"model_usage",type:"TEXT",notnull:0,dflt_value:null}))
for (const [name, type] of [
  ["cache_write_1h_tokens","INTEGER"],
  ["attribution_plugin","TEXT"],
  ["service_tier","TEXT"],
  ["speed","TEXT"],
]) {
  const columns = d.pragma("table_info(model_calls)") as {name:string}[]
  expect(columns.filter(column => column.name === name)).toEqual([
    expect.objectContaining({name,type,notnull:0,dflt_value:null}),
  ])
}
expect(pk("model_prices")).toEqual(["model_pattern"])
expect(pk("file_ingest")).toEqual(["provider","file_path"])
expect(d.prepare("SELECT parent_agent_id, kind FROM agents WHERE id='legacy-sub'").get()).toEqual({parent_agent_id:"legacy-main",kind:null})
expect(d.prepare("SELECT input_tokens, cost FROM token_usage WHERE session_id='legacy-session'").get()).toEqual({input_tokens:10,cost:0.25})
expect(db.getSyncCursor("agents")).toEqual({seq:17,rowid:4})
expect(d.pragma("foreign_key_check")).toEqual([])
```

On a fresh DB repeat the four model_calls column assertions above, assert all eight nullable TEXT agent columns and check the contract index column orders using `PRAGMA index_info`. For each synced table insert one row, update one content field and assert two successive increases in the singleton counter. For calls and steps clear text and set the marker together, assert the sequence and counter stay constant. For a remote row in each of model_calls, tool_steps, turns and token_usage, update only updated_at from 100 to 201 and assert `[updated_at,sync_seq,counter]` equals `[201,originalSeq,originalCounter]` on fresh and upgraded databases. A subsequent content edit must advance the counter by 1. For sync_deletions assert the insert and changed deleted_at advance sequence, and verify its `(machine_id,sync_seq)` index. Reopen a populated model_calls fixture created without request_count, model_usage or the four Claude columns and assert its call survives with all six columns NULL. Also upgrade a fixture that already has service_tier and assert its stored value survives and the column appears once. The two local-only tables have no sync triggers. Verify the pre-telemetry shape on a populated machine-aware fixture too: include sync_counter, a nonzero sync_cursor:agents and existing sync_seq before the first telemetry migration, then assert all survive that first open.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/__tests__/machine-migration.test.ts -t "upgrades a populated database twice"`. The first missing PK is an empty list.
- [ ] **Step 3: Implement `migrateTelemetryStorage(d)` in `src/lib/telemetry/schema.ts`** — Execute the seven contract DDL statements and all listed indexes in one transaction. In model_calls use one service_tier declaration, between attribution_plugin and speed. Add eight guarded ALTERs. Keep the existing same-session parent FK. Follow the insert/update trigger bodies in db.ts:210–222. Keep the clearance-marker exception on calls and steps. For model_calls, tool_steps, turns and token_usage also exempt remote version-only updates from the sequence trigger: compare OLD/NEW updated_at and require all other stored values to match (NULL-safe `IS`). Preserve normal sequencing for content edits and local writes. Replace an existing trigger definition during migration, including the legacy `token_usage_sync_upd` installed by `migrateSyncStorage`; `CREATE TRIGGER IF NOT EXISTS` alone keeps the old body. Quota samples and sync_deletions use the normal sequence condition. Include `request_count INTEGER`, `model_usage TEXT`, `cache_write_1h_tokens INTEGER`, `attribution_plugin TEXT`, `service_tier TEXT` and `speed TEXT` in model_calls, all nullable with no default. On an existing table guard each nullable column’s ALTER separately and preserve stored values for columns already present. Call immediately after `migrateSyncStorage(db)`.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/__tests__/machine-migration.test.ts src/lib/__tests__/schema.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/schema.ts src/lib/db.ts src/lib/__tests__/machine-migration.test.ts src/lib/__tests__/schema.test.ts` and `git commit -m "feat: migrate per-call telemetry storage"`.

### Task 2: Publish row types and widen DB provider handling

**Files:** Modify `src/types/index.ts:222–302`, `src/lib/provider-param.ts:1–13`, `src/lib/monitor-ingest.ts:72–79`, `src/lib/sync/types.ts:88–94`, `src/lib/monitor/frontier-types.ts:18–31`, `src/lib/monitor/current.ts:81–109`, `src/lib/analytics/provider-activity.ts:68,151–208`, `src/lib/analytics/db-session-source.ts:10–17`, `src/components/ui/ProviderFilter.tsx:57–75`, `src/components/monitor/AgentCard.tsx:25–28,129–136`, `src/components/monitor/AgentMonitorPanel.tsx:486–500`. Create/test `src/lib/telemetry/__tests__/providers.test.ts`.

**Interfaces:** Consumes the contract **Types**, **Providers**, **Tables**. Produces those exact exported definitions plus `FileIngestRow` and `isDbProvider(value: unknown): value is DbProvider` in provider-param.ts.

- [ ] **Step 1: Write the failing test** — `recognizes four database providers`. For each pair, assert the filter, existing session/event/token validation, actual stored provider from `processMonitorEvent`, and the badge’s rendered label (React server render). Add compile-time assignments for every contract row type. Keep dashboard slugs and default snapshot selection under test.
```ts
for (const [id,label] of [["anthropic","Claude"],["openai","OpenAI"],["xai","Grok"],["google","Antigravity"]] as const) {
  expect(readProvider(new URL("http://x/?provider="+id))).toBe(id)
  expect(MONITOR_LABELS[id]).toBe(label)
  expect(renderToStaticMarkup(createElement(ProviderBadge,{provider:id}))).toContain(label)
}
expect(readProvider(new URL("http://x/?provider=all"))).toBeUndefined()
expect(MONITOR_PROVIDERS).toEqual(["anthropic","openai","grok","antigravity"])
```

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/providers.test.ts -t "recognizes four database providers"`. The xai filter currently returns undefined.
- [ ] **Step 3: Implement the contract types in `src/types/index.ts` and `isDbProvider(value)` in `src/lib/provider-param.ts`** — Copy `RowOrigin`, `SourceRef`, `ModelCallRow`, `ToolStepRow`, `TurnRow`, `QuotaSampleRow`, `AgentLink`, `LaunchInfo` exactly, including `ModelCallRow.request_count: number | null` and `model_usage: string | null`. The latter stores the provider’s per-model token split as JSON when available. Include `cache_write_1h_tokens: number | null`, `attribution_plugin: string | null`, `service_tier: string | null` and `speed: string | null` on ModelCallRow. Declare service_tier once. For these fields NULL means unreported, distinct from a reported 0 for the token count. Store NULL for an unspecified count (effective count 1). A Grok turn can supply its measured `modelCalls`. Add eight optional nullable `AgentRecord` fields using the DDL enums, including `kind?: "work" | "approval_review" | null`. Define `FileIngestRow` using all eight file_ingest columns: provider DbProvider, file_path string, byte_offset/file_size/mtime_ms/last_seen_at number, state string|null, status "active"|"done"|"missing". Reuse the guard in ingest, validation and monitor dispatch. Add both label entries and both empty placeholder-model arrays. Type `AgentCard.PROVIDER_BADGES` and `AgentMonitorPanel.SOURCE_HINTS` as `Record<MonitorProvider, string>`. Give `xai` the badge style and hint used by `grok`, and `google` those used by `antigravity`. Keep `readDbSessionSource`’s snapshot-era argument scoped to `Extract<DbProvider, "anthropic" | "openai">`. Audit with `rg -n 'DbProvider|"anthropic" \| "openai"|MonitorProvider|MONITOR_LABELS|PROVIDER_BADGES|SOURCE_HINTS|validateSyncRow' src`; preserve existing explicit dashboard source selection.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/providers.test.ts` passes. Run `npx tsc --noEmit` now to check both Monitor maps and their indexed access sites.
- [ ] **Step 5: Commit** — `git add src/types/index.ts src/lib/provider-param.ts src/lib/monitor-ingest.ts src/lib/sync/types.ts src/lib/monitor/frontier-types.ts src/lib/monitor/current.ts src/lib/analytics/provider-activity.ts src/lib/analytics/db-session-source.ts src/components/ui/ProviderFilter.tsx src/components/monitor/AgentCard.tsx src/components/monitor/AgentMonitorPanel.tsx src/lib/telemetry/__tests__/providers.test.ts` and `git commit -m "feat: support four telemetry database providers"`.

### Task 3: Mask preview and hook text from one shared pattern list

**Files:** Create `hooks/secret-patterns.json`, `src/lib/telemetry/redact.ts`; modify `hooks/agent-monitor-hook.py:61–170` and `.dockerignore:14–21`; create/test `src/lib/telemetry/__tests__/redact.test.ts`.

**Interfaces:** Produces `maskSecrets(text: string): string`, `toPreview(value: unknown, max = 2000): { preview: string | null; bytes: number | null }`, `DROP_FIELDS`, `ENV_ALLOWLIST` and Python `mask_secrets(text)`.

- [ ] **Step 1: Write the failing test** — `masks before slicing the hook payload`. Run the real Python `build_body` by `runpy.run_path` in one `python3 -S` child with synthetic stdin and `CLAUDE_HOOK_TYPE=PostToolUse`; capture its returned JSON without networking. Feed a fake credential whose start falls just before the truncation boundary and use the same credential in description and file_path. Repeat across all seven hook types and the unknown fallback.
```ts
const fake = "sk-ant-"+"X".repeat(48)
expect(toPreview("é"+fake)).toEqual({preview:"é[REDACTED]",bytes:Buffer.byteLength("é"+fake)})
expect(toPreview(null)).toEqual({preview:null,bytes:null})
expect(toPreview("😀".repeat(2001)).preview).toBe("😀".repeat(2000))
expect(body.content).toBe(("a".repeat(1994)+"[REDACTED]").slice(0,2000))
expect(JSON.stringify(body)).not.toContain(fake)
expect(body.files_affected).toEqual(["/synthetic/[REDACTED]"])
expect(body.summary).toHaveLength(200) // description: 198 safe chars then fake
```
For each listed family assert exact TS/Python parity, a second mask gives identical output, and a benign lookalike survives. Include headers with spaces and multiple cookies, private keys with real and JSON-escaped newlines, a quoted JSON password, an unterminated key in a legacy capped preview, a nested dropped field and `CLAUDE_CODE_MESSAGING_TOKEN` set to a unique sentinel absent from every body.

For each of `env`, `environment` and `envVars`, use this nested input and result in TS and the real Python PreToolUse/PostToolUse paths. Parse the Python body's content and assert the same object as `expected`. The ordinary sentinel text deliberately matches no credential pattern.

```ts
const raw = {items:[{[key]:{HC_TERMINAL_ID:"t7",PRIVATE_TAG:"orchid-42"}}],PRIVATE_TAG:"public"}
const expected = {items:[{[key]:{HC_TERMINAL_ID:"t7"}}],PRIVATE_TAG:"public"}
const preview = toPreview(raw)
expect(JSON.parse(preview.preview!)).toEqual(expected)
expect(preview.bytes).toBe(Buffer.byteLength(JSON.stringify(raw)))
expect(JSON.parse(body.content)).toEqual(expected)
expect(JSON.stringify(body)).not.toContain("orchid-42")
```
Repeat with only the private key and expect an empty map. With all four allowlisted keys present, expect all four to survive. Put a second environment map inside a retained structured value and assert that only its allowlisted entries survive.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/redact.test.ts -t "masks before slicing the hook payload"`. Missing redact module; the existing hook slices raw text.
- [ ] **Step 3: Implement `maskSecrets`, `toPreview` and `mask_secrets` in the listed files** — Use one ordered JSON array of {pattern, flags, replacement}; use portable regex syntax and literal [REDACTED] replacements. Cover sk-/sk-ant-/xai-/AIza/gh[pousr]_/xox[abpr]-/AKIA, Authorization bearer/basic, Cookie/Set-Cookie/sessionKey, PEM private keys and password/passwd/secret/token assignments. Walk structured tool inputs and results in TS `toPreview` and Python `build_body` before extracting summaries, paths or serializing previews. Recurse through objects and arrays, omit the four DROP_FIELDS everywhere, and when an object is the value of `env`, `environment` or `envVars`, keep only its own ENV_ALLOWLIST keys. Recurse into retained values, mask string leaves and cap the serialized preview by Unicode code points. TS reports the byte length of the original string or JSON representation. Treat absent/unserializable input as unavailable. Export the exact four ENV_ALLOWLIST strings from the contract; hostname comes from the OS when plan 5 implements capture. Replace the `hooks` rule in `.dockerignore` with `hooks/*` followed immediately by `!hooks/secret-patterns.json`. The `COPY . .` and `RUN npm run build` steps in `Dockerfile:14–15` then receive the shared JSON. Static-import that JSON on the server; Python loads it beside __file__ and compiles once per process. Apply masking before the first slice on every branch, including extracted filenames; preserve 200-char short summaries and 2,000-char content. Missing/unreadable patterns must never send raw text. Keep the existing post path, timeouts and single process. In the hook parity test stub the transport and time build_body on a large synthetic tool result with and without a credential; verify a single pattern load and zero new network or subprocess calls.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/redact.test.ts` passes. Run `docker build --target builder -t llm-usage-tracker:telemetry-patterns-check .` and `docker run --rm --entrypoint sh llm-usage-tracker:telemetry-patterns-check -c 'test -r /app/hooks/secret-patterns.json && test ! -e /app/hooks/agent-monitor-hook.py'`. Both exit 0.
- [ ] **Step 5: Commit** — `git add .dockerignore hooks/secret-patterns.json hooks/agent-monitor-hook.py src/lib/telemetry/redact.ts src/lib/telemetry/__tests__/redact.test.ts` and `git commit -m "feat: share credential masking between hooks and telemetry"`.

### Task 4: Persist and list reconciled records

**Files:** Create `src/lib/telemetry/store.ts`, `src/lib/telemetry/__tests__/fixtures/rows.ts` and `src/lib/telemetry/__tests__/store.test.ts`. Use the prepared-statement and per-open-DB conventions in `src/lib/db.ts:10–26,720–743`.

**Interfaces:** Consumes the three contract row interfaces and Task 3’s capped/masked previews. Produces `upsertModelCall(row: ModelCallRow, machineId?: string): boolean`, `upsertToolStep(row: ToolStepRow, machineId?: string): boolean`, `upsertTurn(row: TurnRow, machineId?: string): boolean`, `listSessionCalls(sessionId: string, machineId?: string): ModelCallRow[]`, `listSessionSteps(sessionId: string, machineId?: string): ToolStepRow[]`.

- [ ] **Step 1: Write the failing test** — `keeps the sequence stable on replay`. Define typed builders `call(overrides?: Partial<ModelCallRow>)`, `step(overrides?: Partial<ToolStepRow>)`, `turn(overrides?: Partial<TurnRow>)` returning their respective row types. Defaults: provider anthropic, session/agent "s", IDs "c"/"k"/"s:t", model "m", live origin, present timestamps 100, nullable fields null, counters 0, contract default enums. Use a fixture clock at 100 in store tests. In relay and expiry tests set the fixture clock explicitly before inserting, so synthetic epochs exercise the intended side of the 30-day boundary. Inspect stored hash, rowid, updated_at, sync_seq and preview with direct SQL.
```ts
expect(upsertModelCall(call({preview:"ok"}))).toBe(true)
const before = d.prepare("SELECT * FROM model_calls").get()
expect(upsertModelCall(call({preview:"ok",updated_at:101,origin:"backfill"}))).toBe(false)
expect(d.prepare("SELECT * FROM model_calls").get()).toEqual(before)
expect(upsertModelCall(call({output_tokens:7,origin:"backfill"}))).toBe(true)
expect(listSessionCalls("s")[0]).toMatchObject({origin:"live",output_tokens:7})
expect(listSessionSteps("s","remote")).toEqual([])
```
Repeat for steps and turns, reordered input properties, same keys on two machines/providers, changed backfill→live, and a >2,000-code-point preview. Stamp a step cleared via SQL; replay with new duration and non-null input/result previews, assert both stay NULL, then assert identical replay returns false. For a synthetic `xai` turn, assert a NULL request_count round-trips unchanged, changing only request_count to 3 updates the hash and sync_seq once, and replay returns false. Preserve an explicit 0. Use model `mixed:a+b` and a JSON model_usage object keyed by `a` and `b`, each with input/output/cache_read/cache_write/reasoning. Assert the stored split is returned, changing only the split updates the content hash, and a single-model fixture round-trips NULL. For a Claude call, start with all four Claude fields NULL and assert the full row round-trips. Change only cache_write_1h_tokens from NULL to 0, then change attribution_plugin, service_tier and speed one field at a time. After each change assert the new value, a different row_hash and one sync_seq advance. Replay each changed row and assert the whole stored row and sync_seq stay equal. Assert the exact SHA-1 hex independently using the canonical tuple in DDL column order, including the four Claude fields.

Exercise the store's inbound write path on machine `edge` for calls, steps and turns. Insert version 100, save the full SQL row and singleton counter, then send identical content at 201. Expect the readback to equal `{...first,updated_at:201}` and the counter to equal its saved value. Replay 201, then send older version 150 with a changed content field. Both leave the entire 201 row and counter untouched. Keep the local replay assertions above.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/store.test.ts -t "keeps the sequence stable on replay"`. The store module is missing.
- [ ] **Step 3: Implement the five signatures above in `src/lib/telemetry/store.ts`** — Normalize to named DDL columns and cap previews. Include cache_write_1h_tokens, attribution_plugin, service_tier and speed in the explicit model_calls INSERT columns and bindings, conflict UPDATE assignments and public read projection. Serialize a JSON array of content values in canonical DDL column order (including the effective machine ID) and hash with SHA-1 to hex. In that tuple place cache_write_1h_tokens after cache_write_tokens and attribution_plugin, service_tier and speed after skill. Preserve NULL values and explicit 0. Exclude exactly origin, updated_at, row_hash, sync_seq, previews_cleared_at. Hash effective persisted values after applying a stored clearance marker. Use an atomic read/merge/UPSERT transaction, `WHERE <table>.row_hash IS NOT excluded.row_hash`, and the existing row’s live origin on changed backfill writes. Local writer booleans report content changes. An identical local re-parse preserves the complete row. Provide Task 12 an explicit inbound write path within the transaction: ignore older versions before the content upsert. For identical hashes with a strictly newer version, update only `updated_at` by scoped primary key. Return a distinct version-only outcome so the hub skips its content notification. Identical hashes retain origin, rowid and sync_seq under Task 1’s trigger. List explicit public columns filtered by machine/session with deterministic ascending ended_at then call_id for calls, and ascending COALESCE(ended_at,started_at,updated_at) then step_id for steps.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/store.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/store.ts src/lib/telemetry/__tests__/fixtures/rows.ts src/lib/telemetry/__tests__/store.test.ts` and `git commit -m "feat: upsert and read reconciled telemetry records"`.

### Task 5: Update agent links and retain parser resume state

**Files:** Modify `src/lib/telemetry/store.ts` and test `src/lib/telemetry/__tests__/store.test.ts`. Mirror `src/lib/db.ts:750–767` for local cursors.

**Interfaces:** Produces `setAgentLink(agentId: string, link: AgentLink, machineId?: string): boolean`, `setAgentFields(agentId: string, fields: Partial<Pick<AgentRecord, "transcript_agent_id" | "herdr_terminal" | "model" | "kind">>, machineId?: string): boolean`, `getFileIngest(provider: DbProvider, filePath: string): FileIngestRow | null`, `upsertFileIngest(row: FileIngestRow): void`.

- [ ] **Step 1: Write the failing test** — `updates a child before its cross-session parent arrives`. Insert local and remote agents with the same id via existing agent fixture or SQL; leave the remote parent session absent.
```ts
const link: AgentLink = {launch_method:"exec_child",link_quality:"exact",link_parent_session_id:"later",link_parent_agent_id:null}
expect(setAgentLink("a",{...link,link_quality:"guess"},"remote")).toBe(true)
expect(setAgentLink("a",{...link,link_quality:"strong"},"remote")).toBe(true)
expect(setAgentLink("a",link,"remote")).toBe(true)
const readEdge = d.prepare("SELECT launch_method,link_quality,link_parent_session_id,link_parent_agent_id,sync_seq FROM agents WHERE id=? AND machine_id=?")
const exact = readEdge.get("a","remote")
for (const quality of ["strong","guess"] as const) {
  expect(setAgentLink("a",{launch_method:"herdr_child",link_quality:quality,link_parent_session_id:"other",link_parent_agent_id:"other:a"},"remote")).toBe(false)
  expect(readEdge.get("a","remote")).toEqual(exact)
}
expect(setAgentLink("a",link,"remote")).toBe(false)
expect(setAgentLink("a",{...link,link_parent_agent_id:"later:main"},"remote")).toBe(true) // equal quality may add the parent agent (plan 5)
expect(setAgentLink("a",{...link,link_parent_agent_id:"later:main"},"remote")).toBe(false)
expect(setAgentFields("a",{kind:"approval_review",model:"m"},"remote")).toBe(true)
expect(setAgentFields("a",{model:null},"remote")).toBe(true)
expect(setAgentFields("a",{},"remote")).toBe(false)
expect(setAgentLink("missing",link)).toBe(false)
expect(getFileIngest("google","relative/file")).toBeNull()
```
Read both agents back: remote kind survives explicit model clear, local fields stay NULL. Upsert active→done→missing cursor states with distinct byte_offset/file_size/mtime_ms/state/last_seen_at under the same path for two providers. Assert one row per provider, exact round-trip including null state, and no sync_counter movement.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/store.test.ts -t "updates a child before its cross-session parent arrives"`. The agent setters and file cursor functions are undefined.
- [ ] **Step 3: Implement the four synchronous functions in `src/lib/telemetry/store.ts`** — Allowlist field identifiers, bind values and use null-safe differences so missing/unchanged updates return false. Guard the four link columns together in the machine-scoped UPDATE: `(link_quality IS NOT 'exact' OR @link_quality = 'exact')` alongside the existing difference check. A rejected downgrade writes zero rows and returns false. Allow stronger observations to upgrade weaker ones. Preserve existing same-session parent_agent_id. Conflict on (provider,file_path) for cursor replacement.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/store.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/store.ts src/lib/telemetry/__tests__/store.test.ts` and `git commit -m "feat: store agent links and parser cursors"`.

### Task 6: Delete superseded synced rows atomically

**Files:** Modify `src/lib/telemetry/store.ts`, create `src/lib/telemetry/deletion-key.ts`, and create/test `src/lib/telemetry/__tests__/deletions.test.ts`. Use the token primary key from `src/lib/db.ts:85–99` and the telemetry keys from Task 1.

**Interfaces:** Produces `deleteSyncedRows(table: "token_usage" | "model_calls" | "tool_steps" | "turns", keys: unknown[][], machineId?: string): number`. The return value counts removed target rows. Local callers use the collector clock. Hub ingestion in Task 12 preserves the transmitted deleted_at.

| table_name | row_key, in primary-key order without machine_id |
|---|---|
| token_usage | `[session_id, model]` |
| model_calls | `[provider, call_id]` |
| tool_steps | `[provider, step_id]` |
| turns | `[provider, turn_id]` |

- [ ] **Step 1: Write the failing test** — `deletes rows and records their keys in the same transaction`. Seed a local delta call and the same call on another machine. Freeze Date.now at 200 and seed updated_at at 100. Use an ID containing a quote and a comma to exercise key encoding.

```ts
const key = ["openai", 'delta:",1']
expect(deleteSyncedRows("model_calls",[key,key])).toBe(1)
const read = d.prepare("SELECT table_name,row_key,deleted_at,sync_seq FROM sync_deletions WHERE machine_id='local'")
const first = read.get()
expect(first).toMatchObject({table_name:"model_calls",row_key:JSON.stringify(key),deleted_at:200})
expect(deleteSyncedRows("model_calls",[key])).toBe(0)
expect(read.get()).toEqual(first)
expect(listSessionCalls("s","remote")).toHaveLength(1)
```

  With the local clock and removed row both at 200, assert the tombstone is 201 so the hub can apply a strictly newer deletion. Repeat for the other three target tables and a non-default machine ID. An empty list changes nothing. Inject a temporary SQLite trigger that aborts the second tombstone insert in a two-key call. Both target rows and the original tombstone state must survive the rollback.
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/deletions.test.ts -t "deletes rows and records their keys in the same transaction"`. The store lacks deleteSyncedRows.
- [ ] **Step 3: Implement `deleteSyncedRows` in `src/lib/telemetry/store.ts`** — In deletion-key.ts export `type DeletionTable = "token_usage" | "model_calls" | "tool_steps" | "turns"` and `encodeDeletionKey(table: DeletionTable, key: unknown): string` (throws TypeError on invalid keys). Use a fixed map of the four tables and ordered key columns. Keep this module independent of the DB so the wire validator can use it. Require exactly two nonempty strings per key and a valid DbProvider in position zero for call/step/turn. Bind machine and key components. In one transaction delete each matching row and upsert its canonical JSON.stringify(key) tombstone, retaining the greatest deleted_at. Set the local deleted_at to the greatest of the collector clock, the removed row’s updated_at + 1, and any retained deleted_at + 1 so the hub can remove the shipped version even within the same millisecond. Validate the entire input or roll back on error. Repeated/missing keys leave the previous tombstone untouched. When deleting a local anthropic hook copy excluded by grokHookSessionIds, record its exclusion while the source session is still readable (Task 11). Use plain scoped deletes for retention in Task 14.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/deletions.test.ts src/lib/telemetry/__tests__/store.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/store.ts src/lib/telemetry/deletion-key.ts src/lib/telemetry/__tests__/deletions.test.ts` and `git commit -m "feat: record synced row deletions atomically"`.

### Task 7: Derive legacy token totals from scoped calls

**Files:** Modify `src/lib/telemetry/store.ts`; test `src/lib/telemetry/__tests__/store.test.ts`. Existing token PK and writer: `src/lib/db.ts:85–99,720–743`; flat subscription cost callers: `src/lib/providers/claude-watcher.ts:186–197`, `src/lib/providers/codex-ingest.ts:224–238`.

**Interfaces:** Produces `deriveTokenUsage(sessionId: string, provider: DbProvider, machineId?: string): void`; consumes stored ModelCallRow and Task 6’s deleteSyncedRows. It calls `upsertTokenUsage` only for an absent or changed aggregate.

- [ ] **Step 1: Write the failing test** — `replaces model totals and freezes sessions without calls`. Seed local calls for model m with (fresh input, output, read, write)=(10,7,90,5) and (2,3,1,0); reasoning_tokens=2 is already represented by provider output in this fixture. Seed stale model "gone" in token_usage for the same scope, plus remote and source-missing totals.
```ts
deriveTokenUsage("s","anthropic")
expect(getSessionTokenUsage("s","local")).toEqual([expect.objectContaining({model:"m",input_tokens:12,output_tokens:10,cache_read_tokens:91,cache_write_tokens:5,cost:0})])
expect(d.prepare("SELECT table_name,row_key FROM sync_deletions WHERE machine_id='local'").all())
  .toEqual([{table_name:"token_usage",row_key:JSON.stringify(["s","gone"])}])
const frozen = getSessionTokenUsage("absent","local")
deriveTokenUsage("absent","anthropic")
expect(getSessionTokenUsage("absent","local")).toEqual(frozen)
```
Add two independent cases with matching token sums under the same primary key. Seed one with the correct provider and cost 0.25, the other with the wrong provider and cost 0. Each first derivation must correct the row and advance its sequence. After correction, run the derivation again and assert the entire row, including updated_at and sync_seq, equals the previous readback. Also check an unrelated model for another provider and an identically named remote session.

Keep one call for model B throughout so the session remains eligible for derivation. Derive model A from one call with input 4 at version 100, assert the stored total is `[4,100]`, then remove its contributing call and derive at clock 200. Assert A is absent with tombstone 200. Restore its historical call with input 4 at version 150, derive, then correct the historical input to 5 at version 150 and derive again. Correct it a second time to 6 at the same version and derive once more. Read the scoped A total after each derivation and expect `[input_tokens,updated_at]` exactly `[4,201]`, `[5,202]`, `[6,203]`. Assert the tombstone stays at 200 and one additional unchanged derivation preserves the full 203 row, including its sync_seq.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/store.test.ts -t "replaces model totals and freezes sessions without calls"`. deriveTokenUsage is missing.
- [ ] **Step 3: Implement `deriveTokenUsage` in `src/lib/telemetry/store.ts`** — In one transaction group by model within machine/provider/session. Return before any write if no rows. Look up the existing aggregate by its actual PK `(machine_id, session_id, model)` and compare `(provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost)` with the derived values including cost 0. On every insert or change, read the retained tombstone for `(machine_id,"token_usage",[sessionId,model])` and call `upsertTokenUsage` with `max(previous aggregate updated_at + 1, retained deleted_at + 1, MAX(contributing call.updated_at))`, omitting absent terms. The existing writer unconditionally updates on conflict, so skip the call on equality. Collect `[sessionId, staleModel]` only for existing scoped models absent from the grouped set. Call `deleteSyncedRows("token_usage", keys, machineId)` within the same outer transaction as aggregate replacement. A zero-call session returns before tombstone creation. Never re-add cache or reasoning to the normalized token columns. Callers in plans 2/3 decide when a session is complete enough to derive.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/store.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/store.ts src/lib/telemetry/__tests__/store.test.ts` and `git commit -m "feat: derive session totals from model calls"`.

### Task 8: Record changed quota readings and polled heartbeats

**Files:** Modify `src/lib/telemetry/store.ts`, `src/lib/telemetry/__tests__/fixtures/rows.ts`. Create/test `src/lib/telemetry/__tests__/quota.test.ts`.

**Interfaces:** Produces `recordQuotaSample(s: QuotaSampleRow, opts?: { heartbeatMs?: number }, machineId?: string): boolean`. Add a synthetic `sample(overrides?: Partial<QuotaSampleRow>): QuotaSampleRow` builder with default account "default", window "codex:10080m", provider openai, used_percent 12.5, source rollout, thread_id null.

- [ ] **Step 1: Write the failing test** — `uses observation time and emits heartbeats only for fresh polls`. Use resets 121000 and 122000 (same minute), then 180000 (new minute); cover null resets. On an empty quota table, use two rollout observations with the same percent and window key. Their resets straddle 00:02:00 by half a second on each side (00:01:59.500 and 00:02:00.500). Both belong to reset minute 2.
```ts
const rollout = sample({observed_at:1000,resets_at:119500})
expect(recordQuotaSample(rollout)).toBe(true)
expect(recordQuotaSample({...rollout,observed_at:2000,resets_at:120500})).toBe(false)
expect(d.prepare("SELECT observed_at,resets_at FROM quota_samples").all())
  .toEqual([{observed_at:1000,resets_at:119500}])
```

On a separate clean Claude poll series:
```ts
const poll = sample({provider:"anthropic",window_key:"claude:5h",source:"poll",observed_at:1000})
expect(recordQuotaSample(poll,{heartbeatMs:120000})).toBe(true)
expect(recordQuotaSample({...poll,observed_at:121000},{heartbeatMs:120000})).toBe(false)
expect(recordQuotaSample({...poll,observed_at:121001},{heartbeatMs:120000})).toBe(true)
expect(d.prepare("SELECT source FROM quota_samples ORDER BY observed_at DESC LIMIT 1").pluck().get()).toBe("heartbeat")
expect(recordQuotaSample({...poll,source:"file",observed_at:999999},{heartbeatMs:1})).toBe(false)
```
Verify changed percent and changed minute each write, identical PK retries no-op, separate account/window/provider groups, latest by observed_at across observer machines, and insertion of a distinct older reading never makes it the newest. Include file/rollout and weekly-only inputs.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/quota.test.ts -t "uses observation time and emits heartbeats only for fresh polls"`. recordQuotaSample is missing.
- [ ] **Step 3: Implement `recordQuotaSample` in `src/lib/telemetry/store.ts`** — In one transaction query latest by (provider,account_key,window_key) ORDER BY observed_at DESC with deterministic tie breaking. Compare used_percent and the reset minute of each reading. For both stored and incoming values, keep NULL as NULL and otherwise compute `Math.round(resets_at / 60_000)`. Compare these buckets for equality and persist the raw `resets_at` epoch milliseconds on insert. Unchanged poll with elapsed observation time strictly greater than heartbeatMs inserts as heartbeat; an unchanged file/rollout returns false even with options. Keep machine_id as observer on insert. On replay of the exact PK do nothing. Validate finite 0–100 and epoch units at the wire boundary in Task 10.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/quota.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/store.ts src/lib/telemetry/__tests__/fixtures/rows.ts src/lib/telemetry/__tests__/quota.test.ts` and `git commit -m "feat: record quota changes and poll heartbeats"`.

### Task 9: Expire previews and scrub the pre-upgrade event log

**Files:** Create `src/lib/telemetry/retention.ts`, `src/lib/telemetry/__tests__/retention.test.ts`; modify `src/lib/telemetry/store.ts`, `src/lib/db.ts:227–239,302–305,1216–1233`, `src/instrumentation.ts:8–19`. The request-driven tick is `src/lib/monitor/maintenance.ts:4–16`.

**Interfaces:** Produces `clearExpiredPreviews(nowMs: number, maxAgeMs = 30 * 86_400_000): { calls: number; steps: number }`, `maskExistingEvents(): number`, `startPreviewMaintenance(): void`. Consumes Task 3 masking, Task 4 effective-content hashing and the Task 1 sequence exception.

- [ ] **Step 1: Write the failing test** — `expires offline previews with retention disabled`. At a fixed time write local and remote calls/steps at the 30-day cutoff and 1 ms earlier. Include steps with null end, then null end and start, plus an old row with an already-null preview. Seed the legacy expiry cases using direct SQL or by inserting when the rows were still fresh. Advance the clock, disable retention, and exercise the normal tick. Verify the boundary and each COALESCE fallback. On a separate isolated run:
```ts
expect(clearExpiredPreviews(now)).toEqual({calls:1,steps:1}) // one expired row per table
expect(clearExpiredPreviews(now)).toEqual({calls:0,steps:0})
expect(d.prepare("SELECT preview,previews_cleared_at,sync_seq FROM model_calls WHERE call_id='old'").get())
  .toEqual({preview:null,previews_cleared_at:now,sync_seq:oldSeq})
expect(upsertModelCall({...old,preview:"replayed",updated_at:now})).toBe(false)
```
Test with fake timers and no HTTP request that startup and the next scheduled sweep run on hub and collector. Reopen the same DB within 24 h and verify `last_preview_clear_at` still throttles. Clear app_settings, use the earlier synthetic clock from purge.test.ts, and verify the first sweep runs immediately. A sweep failure leaves the persisted timestamp unchanged. Seed a *pre-upgrade* event with synthetic secrets in all three fields (files as JSON), a clean event and an existing event cursor. Check masked text, valid JSON array, unchanged event ids, created_at, cursor and sync_counter; in the isolated migration-function test clear the rollout flag after fixture setup; first explicit migration returns 1 changed row, second returns 0 and the marker survives reopening. Simulate a failed chunk, restart and assert completion only after the last successful chunk.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/retention.test.ts -t "expires offline previews with retention disabled"`. No privacy sweep is registered, and the opt-in flag currently bypasses maintenance.
- [ ] **Step 3: Implement the three retention functions in `src/lib/telemetry/retention.ts`** — Stamp every unmarked expired call/step (even already-null previews), NULL only preview columns, and update the hash of the resulting content in the same UPDATE as the marker. Use the Task 4 hash routine; keep updated_at and sync_seq. When a metadata update coincides with first expiry, perform the clearance-only update first and the real content upsert second in the same transaction, so the exception suppresses only clearance. Test one sequence increment for that metadata edit. Apply the same age policy at first write so old backfills and late wire arrivals never persist text or regain it. For legacy events walk stable id pages, mask summary/content and individual decoded file strings (mask malformed legacy text as text), update changed rows in place. Use `telemetry_events_masked_v1` = "1" in app_settings only after completion; idempotent committed chunks can be retried. Run this migration before the first outbox can read events, including direct reads through getDb. On failure propagate the error and close/reset the cached DB so a retry cannot skip unfinished initialization; use the initialized DB handle to avoid recursive initialization. Run the due check before forwarding at startup, from one unref’d daily timer per Node process, and from runRetentionIfDue *before* its early returns, using the `app_settings` key `last_preview_clear_at`. Read it with `getSetting` on each due check. An absent key is due immediately. Persist `String(nowMs)` with `setSetting` only after a successful sweep, and throttle subsequent sweeps for `24 * 60 * 60 * 1000` ms. Do not advance last_purge_at on an expiry-only run.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/retention.test.ts src/lib/telemetry/__tests__/store.test.ts src/lib/__tests__/purge.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/retention.ts src/lib/telemetry/store.ts src/lib/db.ts src/instrumentation.ts src/lib/telemetry/__tests__/retention.test.ts` and `git commit -m "feat: expire previews and mask legacy events on every tracker"`.

### Task 10: Validate telemetry rows at the sync boundary

**Files:** Modify `src/types/index.ts:302–305`, `src/lib/sync/types.ts:1–95`, `src/lib/sync/apply.ts:40–47`, `src/app/api/ingest/v1/sync/route.ts:9–10,50–70`, `src/lib/sync/__tests__/apply.test.ts:78–123`, `src/app/api/__tests__/sync-route.test.ts:129–163`. Create/test `src/lib/telemetry/__tests__/wire.test.ts`.

**Interfaces:** Consumes Task 2 types and guards. Produces widened `SyncStream`, `SyncBatch`, `SyncResult` and `validateSyncRow(stream: SyncStream, row: unknown): string | null`. The four telemetry arrays use their matching public row types. The fifth field is `deletions?: { table_name: "token_usage" | "model_calls" | "tool_steps" | "turns"; row_key: string; deleted_at: number }[]`. Each row_key carries the JSON-encoded key from Task 6.

- [ ] **Step 1: Write the failing test** — `validates all telemetry wire fields before SQLite coercion`. Use the complete typed fixtures. Mutate one field per row in table-driven tests, on both stream names for each origin-bearing table. Test all enum alternatives, nullable IDs, optional agent columns from old clients, null and omitted required fields, integral counters/timestamps, nonnegative durations/byte sizes, signed exit codes, finite percentages, and all four DB providers.
```ts
expect(validateSyncRow("model_calls_backfill",call({origin:"backfill"}))).toBeNull()
expect(validateSyncRow("tool_steps",{...step(),duration_ms:"7"})).toBe("invalid duration_ms")
expect(validateSyncRow("turns",{...turn(),outcome:"idle"})).toBe("invalid outcome")
expect(validateSyncRow("quota_samples",{...sample(),used_percent:100.1})).toBe("invalid used_percent")
expect(validateSyncRow("model_calls",{...call(),reasoning_tokens:-1})).toBe("invalid reasoning_tokens")
```
For deletions test all four table/key combinations. Verify the same key encoded with extra JSON whitespace resolves to one tombstone. Reject an unknown table, invalid JSON, a three-item array containing a machine ID, nulls, non-string or empty IDs, a non-provider in a record key, and non-integer/negative deleted_at. Token keys accept a session ID as their first component. For model_calls and its backfill alias accept request_count NULL, 0 and 3; reject negative, fractional and string values. On both aliases, pair cache_write_1h_tokens with a sufficient total for every valid positive fixture. Reject negative, fractional, unsafe integer and string values. For each of attribution_plugin, service_tier and speed accept NULL and a reported string, and reject non-string values.
```ts
expect(validateSyncRow("deletions",{table_name:"token_usage",row_key:'["s","old"]',deleted_at:200})).toBeNull()
expect(validateSyncRow("deletions",{table_name:"model_calls",row_key:'["edge","openai","c"]',deleted_at:200})).toBe("invalid row_key")
```

Run this matrix twice, through `validateSyncRow("model_calls", ...)` with live origin and `validateSyncRow("model_calls_backfill", ...)` with backfill origin. Use valid defaults for every other field. Each listed error is the exact return value.

| Fields | Expected |
|---|---|
| (output_tokens,reasoning_tokens) = (0,0), (2,1), (2,2) | `null` |
| (output_tokens,reasoning_tokens) = (1,2) | `"invalid reasoning_tokens"` |
| (cache_write_tokens,cache_write_1h_tokens) = (0,NULL), (0,0), (2,1), (2,2) | `null` |
| (cache_write_tokens,cache_write_1h_tokens) = (0,1) | `"invalid cache_write_1h_tokens"` |

For the split cases serialize objects as JSON text. Use a split entry `{input:0,output:1,cache_read:0,cache_write:0,reasoning:1}` for both models, with row output and reasoning both 2. On each alias expect `null` for label `mixed:a+b` and keys inserted in order `b,a`, including a case with split reasoning 0. Raise only b.reasoning to 2 and expect `"invalid model_usage"`. Expect the same error for malformed JSON, a negative split counter, or label `mixed:a+b` paired with NULL, an empty map, keys `[a]`, `[a,c]` or `[a,b,c]`. Reject `mixed:a` with just a and `mixed:b+a` with both keys using the same error. For labels `a` and `unsplit` expect `null` with SQL NULL and `"invalid model_usage"` with the valid two-key map.

Extend the real route's array suite for all five new fields: a nonarray yields 400 INVALID_INPUT, 501 entries yield 400 BATCH_TOO_LARGE before any write. Verify legacy fractional timestamp rounding still passes.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/wire.test.ts -t "validates all telemetry wire fields before SQLite coercion"`. Unknown stream or invalid value accepted; new route arrays escape the current per-stream cap.
- [ ] **Step 3: Implement `validateSyncRow(stream,row)` in `src/lib/sync/types.ts` and extend route array checks** — Add the eight contract SyncStream names, including `deletions`. For the deletions wire array reuse the Task 6 table/key map, decode row_key as JSON and canonically re-encode valid keys for storage/lookups. Project table_name, row_key and deleted_at only. On model_calls and its backfill alias validate request_count and cache_write_1h_tokens as nullable nonnegative safe integers. Validate attribution_plugin, service_tier and speed as nullable text. Keep all four Claude fields in the public projection and preserve NULL and explicit 0. Use the same cross-field checks on both aliases. After validating counter types, require reasoning_tokens ≤ output_tokens and non-NULL cache_write_1h_tokens ≤ cache_write_tokens. If model starts with `mixed:`, require model_usage to decode to a JSON object with at least two distinct model keys whose sorted names joined by `+` exactly equal the suffix. Require nonnegative integer input/output/cache_read/cache_write/reasoning in every entry and reasoning ≤ output there. For every other label, including `unsplit`, require model_usage to be NULL. Define typed required text, nullable text, integer, nullable integer, timestamp and enum lists from the **Types** section; reuse base lists for each backfill alias. Use explicit checks on nonnegative integer token counts, byte counts, duration/TTFT/hook fields, safe integer epochs and 0–100 REAL used_percent. Validate source_ref as null or JSON for a relative SourceRef with integer nonnegative offset/line; files_affected as null or JSON string[]. Check optional nullable agent link enums and work/approval_review. Project known fields only on writes. Keep the route's 64 MiB cap. Initialize all eight new accepted counters at zero in apply and update old exact-object tests, including the route response. No new top-level backfill wire keys.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/telemetry/__tests__/wire.test.ts src/app/api/__tests__/sync-route.test.ts src/lib/sync/__tests__/apply.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/types/index.ts src/lib/sync/types.ts src/lib/sync/apply.ts src/app/api/ingest/v1/sync/route.ts src/lib/telemetry/__tests__/wire.test.ts src/app/api/__tests__/sync-route.test.ts src/lib/sync/__tests__/apply.test.ts` and `git commit -m "feat: validate telemetry sync rows and batch limits"`.

### Task 11: Page live and backfill records with independent acknowledgements

**Files:** Modify `src/lib/sync/outbox.ts:7–45,68–144`, `src/lib/telemetry/schema.ts`; test `src/lib/sync/__tests__/outbox.test.ts:43–186,214–247`. Reuse `src/lib/db.ts:942–949` for cursor persistence.

**Interfaces:** Produces the expanded `ALL_SYNC_STREAMS`, `MONITOR_STREAMS`, backward-compatible `readOutboxPage(limit?: number, streams?: readonly SyncStream[], cursorOverride?: Partial<Record<SyncStream,SyncCursor>>, nowMs?: number): OutboxPage` and `commitOutboxPage(page: OutboxPage): void`.

- [ ] **Step 1: Write the failing test** — `acknowledges live and backfill cursors independently`. Seed same-seq pairs (different rowids), both origins, a remote row, an anthropic Grok-hook-copy session, a canonical xai Grok session, quota samples, and all eight agent columns. Add two local tombstones tied on sync_seq and one remote tombstone. Read with limit 1 and initial cursor.
```ts
const live = readOutboxPage(1,["model_calls"])
expect(live.batch.model_calls?.map(r=>r.call_id)).toEqual(["live"])
expect(Object.keys(live.next)).toEqual(["model_calls"])
commitOutboxPage(live)
expect(getSyncCursor("model_calls_backfill")).toEqual({seq:-1,rowid:0})
const history = readOutboxPage(1,["model_calls_backfill"])
expect(history.batch.model_calls?.[0].origin).toBe("backfill")
expect(history.batch).not.toHaveProperty("model_calls_backfill")
```
Read two successive `deletions` pages with limit 1. Assert exact wire objects {table_name,row_key,deleted_at}, (seq,rowid) tie-breaking, no remote rows, no internal fields, separate durable cursors after ACK, and identical retry before ACK. Read a deletion-only MONITOR_STREAMS page and an ALL_SYNC_STREAMS page. Round-trip request_count on a live and a backfilled call. Delete an excluded hook copy and assert its tombstone is skipped after restart while a canonical xai row’s tombstone is forwarded.

Run the same cursor tests for steps and turns, quota’s single stream, acknowledged excluded-only pages, explicit cursor overrides and restarts. Select both twins together: the shared wire array stays ≤ limit, live rows consume capacity first, and unread history has no advanced cursor. Check the new projections omit machine_id, row_hash, previews_cleared_at, sync_seq and internal rowids; check every agent column survives. Assert all four Claude call columns survive the shared wire projection in live and backfill pages, including explicit NULL and 0. Verify EXPLAIN QUERY PLAN uses an origin-constrained keyset seek even when 100,000 earlier rows have the other origin.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/sync/__tests__/outbox.test.ts -t "acknowledges live and backfill cursors independently"`. The stream has no emitted rows and its cursor never advances.
- [ ] **Step 3: Implement `readOutboxPage` and `commitOutboxPage` in `src/lib/sync/outbox.ts`** — Use fixed table/column descriptors; keyset on local (seq,rowid) and filter origin in SQL before LIMIT. Keep the contract indexes; add the three supporting (machine_id,origin,sync_seq) indexes for bounded seeks. MONITOR_STREAMS = sessions, agents, events, model_calls, tool_steps, turns, deletions. Page `sync_deletions` as `batch.deletions` by `(machine_id,sync_seq,rowid)` using the existing seek predicate and `sync_cursor:deletions`. The table has no origin or backfill alias. Project request_count and model_usage in both model_calls streams. ALL_SYNC_STREAMS also includes token_usage, daily_usage, quota_samples and three backfill aliases. Include only file/rollout quota rows for the collector; poll/heartbeat samples are hub-local. Exclude local anthropic hook copies by session_id for both twins. A deleted call/step/turn no longer has a queryable session_id. Task 6 stores a local app_settings flag keyed by `telemetry_excluded_deletion:` plus `JSON.stringify([machineId,table,key])` for an excluded deletion, and clears that flag when the same key is later deleted from an included session. Filter flagged tombstones while advancing the consumed keyset. Account-level quota has no session_id. Advance next from consumed candidates including filtered rows, and compute more only for selected streams. Share capacity within each wire array, preserve existing parent closure and legacy empty-array behavior, and commit only page.next cursors transactionally by iterating ALL_SYNC_STREAMS. The forwarder still owns ACK timing. Default the trailing `nowMs` to `Date.now()` and compute the retention cutoff from that argument for the entire page. Project expired previews as NULL at read time, including after sleep between sweeps.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/sync/__tests__/outbox.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/lib/sync/outbox.ts src/lib/telemetry/schema.ts src/lib/sync/__tests__/outbox.test.ts` and `git commit -m "feat: page live and historical telemetry independently"`.

### Task 12: Apply one collector page and publish committed changes

**Files:** Modify `src/lib/sync/apply.ts:40–148`, `src/lib/ws.ts:4–24`; test `src/lib/sync/__tests__/apply.test.ts:38–132,189–200`.

**Interfaces:** Consumes Task 6’s key map, `upsertModelCall`, `upsertToolStep`, `upsertTurn`, `recordQuotaSample`, `maskSecrets`, `validateSyncRow`. Produces `applySyncBatch(machine: MachineCtx,batch: SyncBatch): SyncResult` and the SSE message `{type:"telemetry_updated", data:{machine_id:string,session_ids:string[]}}`.

- [ ] **Step 1: Write the failing test** — `applies telemetry once under the collector id`. Build one batch with a call, a backfill step, a turn and a rollout sample for machine "edge", a malformed sibling, and an old-format agent. Set `claudeCall = call({started_at:now,ended_at:now,updated_at:now,cache_write_1h_tokens:0,attribution_plugin:"example-plugin",service_tier:"standard",speed:"fast"})` using the test clock as the batch call. Capture `firstCalls` from listSessionCalls and `firstStoredCall` from test-local `readStoredCall()`, a SELECT * scoped by machine, provider and call ID, after the first apply. Reapply the batch; inspect the actual DB and spy on broadcastEvent.
```ts
expect(first.accepted).toMatchObject({model_calls:1,tool_steps_backfill:1,turns:1,quota_samples:1})
expect(first.rejected).toHaveLength(1)
expect(firstCalls).toEqual([claudeCall])
expect(listSessionCalls("s","edge")).toEqual(firstCalls)
expect(readStoredCall()).toEqual(firstStoredCall)
expect(listSessionCalls("s","local")).toEqual([])
expect(broadcast).toHaveBeenCalledWith({type:"telemetry_updated",data:{machine_id:"edge",session_ids:["s"]}})
expect(replay.accepted.model_calls).toBe(0)
```
Add `converges on both tombstone arrival orders and replay` to apply.test.ts. Use `post(rows: Partial<SyncBatch>)` as a test-local wrapper for applySyncBatch with the same remote machine. For each of the four tables, create a row at updated_at 100, a deletion at 200 and a re-created row at 201. Reset the DB for each order.

| Input pages, in order | Hub readback |
|---|---|
| upsert(100), delete(200), replay both pages | Target absent; one retained tombstone at 200. |
| delete(200), upsert(100), upsert(200) | Target absent; both upserts counted as duplicates. |
| one page containing upsert(100) and delete(200) | Target absent after commit; tombstone retained. |
| delete(200), upsert(201), replay delete(200) and upsert(100) | Version 201 survives; tombstone stays at 200. |
| upsert(100), identical content at 201, delete(200), replay upsert(100) | Full target equals its first stored row except updated_at = 201; retained deleted_at = 200. |
| upsert(200), delete(200) | Existing target survives at 200; retained deleted_at = 200. |
| upsert(201), delete(200), delete(199) | Version 201 survives; retained deleted_at stays 200. |
| one page containing upsert(201) and delete(200) | Version 201 survives; tombstone retained. |

  For each table read the row and counter just before and after the identical-content 201 page. Assert only updated_at changed, the counter delta is 0 and the page added zero broadcasts. Token totals use their six content fields for equality. For each replay assert no extra deletion accepted, no tombstone sync_seq bump and no notification for an unchanged target/tombstone. Seed the same key on a second machine and verify every readback there is unchanged. A deletion-only batch with an absent target must still persist the tombstone. Test one malformed key beside a valid deletion for independent row rejection.
```ts
const deletion = {table_name:"model_calls" as const,row_key:JSON.stringify(["openai","delta"]),deleted_at:200}
expect(post({deletions:[deletion]}).accepted.deletions).toBe(1)
expect(post({model_calls:[call({provider:"openai",call_id:"delta",updated_at:200})]}).duplicates).toBe(1)
expect(post({deletions:[deletion]}).duplicates).toBe(1)
```

  Exercise both producers through collector outbox → hub apply. First seed a shipped model A total, derive a replacement B and retry the deletion page; the hub ends with B only and the source-missing session keeps its frozen total. Re-create A and deliver the three Task 7 historical totals in order. Read back `[4,201]`, `[5,202]`, `[6,203]` for A on the hub. Retry deletion 200 and assert `[6,203]` survives with tombstone 200 on both machines. Then ship a Codex delta call, replace it using Task 6 and an exact call with a distinct response ID, and deliver the live deletion and backfill pages in both orders. Assert exactly the exact call survives, with its token sum counted once. Use independent collector and hub fixtures; read back both databases.

For the initial telemetry batch and its replay, assert one telemetry notification in total and none on rollback. Add a Grok turn with request_count 3 to a separate collector page and a synthetic two-model model_usage split. Assert the hub retains 3 and the complete split after replay. Send a second call with NULL request_count and all four Claude fields NULL. Compare its full public row with the submitted row and assert the raw columns are NULL. Replay and compare the full stored row, including row_hash and sync_seq. Send a quota-only change and expect one notification with []. Send all eight agent extensions, then a legacy payload omitting them. Verify omission preserves them, an explicit null clears `model`, and an incoming weaker link leaves all four exact edge fields intact while allowing a changed `model` through. Add `keeps hook secrets off the hub`: feed Task 3's real synthetic Python result through local processMonitorEvent → readOutboxPage → applySyncBatch; read all three hub event fields. Send Task 3’s nested environment fixture through this path and send its TS preview in a tool step. At the collector, on the wire and on the hub, assert both parsed previews equal the Task 3 expected object and the serialized event and step contain no `orchid-42`. Use current timestamps to keep these previews readable. Also post an old-format unmasked event and verify masked stored content, JSON paths and emitted event, including a new telemetry step's previews. Stamp `call({ended_at:now,updated_at:now})` and `step({started_at:now,ended_at:now,updated_at:now})` with the test’s current epoch. Assert the stored previews equal the expected masked strings so an expired NULL fails the test.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/sync/__tests__/apply.test.ts -t "applies telemetry once under the collector id"`. New fields are ignored and no telemetry frame is emitted.
- [ ] **Step 3: Implement `applySyncBatch` in `src/lib/sync/apply.ts` and extend `WsEventType` in `src/lib/ws.ts`** — In one outer transaction apply upserts first, then validated batch.deletions. For every inbound token_usage/model_calls/tool_steps/turns upsert (including backfill), look up the retained tombstone by machine.id, target table and canonical key. Compare normalized INTEGER updated_at to deleted_at. If updated_at <= deleted_at, increment duplicates once and skip the target write. A strictly newer row can be re-created while the tombstone stays. Compare incoming and stored target versions too: ignore an older row even when its hash differs. Use Task 4’s inbound path for the three telemetry tables. For token_usage compare the persisted provider, four token counts and cost under its actual PK before calling the legacy writer. Across all four tables, identical content at a higher version updates only updated_at under the Task 1 trigger. Count this as a content duplicate and omit it from notifications. Replaying the same version and content writes nothing. For a deletion, preserve the sender’s deleted_at, upsert the tombstone only if newer, and delete the scoped target only if the retained deleted_at is strictly greater than the target updated_at. An existing target wins a tie. A delayed deletion must preserve a newer target. Keep the tombstone even when no row exists. Reuse the local store's key validation and scoped SQL through an internal helper taking explicit deleted_at; calling the local clock-stamping API here would turn a retry into a new deletion. Count a replay with no changes as a duplicate. Capture session_id before physical removal (token key already contains it) for the post-commit notification; a newly retained deletion with an unknown session may emit an empty session_ids list. Every SQL statement binds the batch machine’s ID.

  Validate each row, choose the accepted/rejected logical stream from its validated origin, and pass only public fields and machine.id to the store in the existing row savepoint. Re-mask inbound previews/files and legacy event fields at the hub boundary. Decode, mask and reserialize JSON path arrays to keep them parseable. Do not accept remote hash, clearance marker or machine override. Count unchanged rows as duplicates, retain existing legacy counters. Extend agent INSERT/UPDATE with presence-aware binding for optional columns. Apply the Task 5 exact-link guard to the four edge columns as a unit on conflict, including legacy omissions and nulls. Apply independent agent fields normally. Collect distinct session IDs of changed telemetry after successful writes and notify once after the outer transaction commits; include agent extension changes, preserve legacy event broadcasts. A quota-only batch has no session IDs. Legacy token_usage continues to sync for frozen sessions and cumulative fallbacks; stale aggregate keys travel through the deletions stream.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/sync/__tests__/apply.test.ts src/app/api/__tests__/sync-route.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/lib/sync/apply.ts src/lib/ws.ts src/lib/sync/__tests__/apply.test.ts` and `git commit -m "feat: apply collector telemetry and notify live listeners"`.

### Task 13: Keep live traffic ahead of historical pages

**Files:** Modify `src/lib/sync/forwarder.ts:100–107,127–189,192–275,287–297`; test `src/lib/sync/__tests__/forwarder.test.ts:30–110,149–238,406–456,504–512`. The existing global marker (`src/lib/sync/live-change.ts:9–20`) already observes the new sequence triggers.

**Interfaces:** Consumes expanded stream groups, readOutboxPage and commitOutboxPage. Preserves `runLiveTick(): Promise<"sent"|"idle"|"skipped"|"failed">` and `runSync(reason: "startup"|"schedule"|"manual"|"retry"): Promise<"sent"|"idle"|"backoff"|"halted">`.

- [ ] **Step 1: Write the failing test** — `sends a live call between two backfill pages`. Use a real temporary SQLite outbox; bulk-insert 100,000 synthetic backfill rows in one transaction. Use the existing injected fetch/timers and an explicit 60 s test timeout for the full backlog drain. Queue a live call before startup, insert a second live call (plus a step and turn) in the mocked ACK of the first history page. Record origin/IDs and cursors as requests are made, then allow all requests to finish. Assertions on the relevant nonempty pages:
```ts
expect(order.slice(0,4)).toEqual(["live:first","backfill","live:second","backfill"])
expect(maxConcurrentPosts).toBe(1)
expect(historyIds.size).toBe(100000)
expect(largestWireArray).toBeLessThanOrEqual(500)
```
In a separate live-tick test insert only a local tombstone and expect one POST containing `deletions`, with every backfill cursor unchanged. Fail the ACK, confirm `getSyncCursor("deletions")` is unchanged, then retry and verify the hub has one retained tombstone. During the 100,000-row test, enqueue a deletion alongside the second live call and assert both arrive in the next non-backfill POST before history resumes.

Test a 2 s live tick with only new calls/steps/turns; it must send them without quota/history or heavy snapshots. On HTTP 413 and failed ACK assert both cursors stay put and a retry sends every outstanding row. For `sends empty expired previews on reconnect`, set `t0 = Date.now()`, stamp call/step start, end and update times with t0, and read back non-null masked previews before forwarding. Inject `now: () => clock` into the forwarder and advance clock from t0 to `t0 + 31 * 86_400_000` without a browser request. Verify NULL previews in the captured POST **before** hub apply, NULL in the hub DB after apply, retained metadata and unchanged collector sync_seq. Preserve the exact existing full-sync assertions: 1,200 totals take three POSTs, a 413 produces token-array lengths `[500,250,500,450]`, repeated 413s on one row produce `Array(9).fill(1)`, 600 totals produce snapshot counts `[1,0]`, and an empty run sends one config request. Also seed only quota or token totals and assert a full run sends them when all Monitor streams are idle.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/sync/__tests__/forwarder.test.ts -t "sends a live call between two backfill pages"`. The full sync holds inFlight while it drains all pages and never rechecks live priority.
- [ ] **Step 3: Implement live-first paging inside `send()` and `sendLive(marker,snapshot)` in `src/lib/sync/forwarder.ts`** — Use two disjoint groups in `send()`. `NON_BACKFILL_STREAMS` contains sessions, agents, events, model_calls, tool_steps, turns, deletions, token_usage, daily_usage and quota_samples. `BACKFILL_STREAMS` contains model_calls_backfill, tool_steps_backfill and turns_backfill. Build snapshots once per full run. Use one in-flight writer and pass the injected `now()` as the fourth readOutboxPage argument on every full and live read.

  1. Before each POST, read NON_BACKFILL_STREAMS together at the current limit. Traverse excluded-only pages using in-memory cursor overrides, retaining the last consumed cursor per stream. If this tier has rows or a snapshot is due, send them together in one request.
  2. Otherwise read BACKFILL_STREAMS with the same traversal rule and post one nonempty history page. Merge any skipped cursors from both tiers into page.next without overwriting a later position with an earlier one.
  3. When both tiers and due snapshots are empty, send one empty non-backfill request carrying skipped cursors if the run has sent no request yet. Otherwise finish. Only commit cursors covered by a successful ACK. Require `accepted.deletions` on ACK of a nonempty deletions array, including a deletion-only live tick. A trailing excluded-only range without an ACK remains eligible for traversal next run.
  4. After each ACK, record the sent snapshots as acknowledged and recheck NON_BACKFILL_STREAMS first. After a 413 reselect from the same durable position with the reduced limit. The timer-driven `sendLive()` reads MONITOR_STREAMS only. Full sync performs both tiers even when the live timer is disabled.

   For each nonempty new wire array, require a numeric accepted counter for its logical stream (zero is valid for replay) in the success response before committing any cursor on the page: an older hub silently ignores unknown arrays. Back off and retry on missing counters; an empty/legacy-only request remains compatible. Extend the test response helper to return all supported counters and test an old hub followed by a current one.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/sync/__tests__/forwarder.test.ts src/lib/sync/__tests__/outbox.test.ts` passes.
- [ ] **Step 5: Commit** — `git add src/lib/sync/forwarder.ts src/lib/sync/__tests__/forwarder.test.ts` and `git commit -m "feat: prioritize live telemetry during collector backfill"`.

### Task 14: Purge session metadata using the same eligibility as the preview

**Files:** Modify `src/lib/db.ts:988–1113,1116–1125,1165–1193`, `src/types/index.ts:530–542`, `src/app/api/monitor/clear/route.ts:4–14`; test `src/lib/__tests__/purge.test.ts:15–22,61–121`, `src/app/api/monitor/__tests__/purge-routes.test.ts:8–24`, `src/lib/sync/__tests__/outbox.test.ts:248–325`.

**Interfaces:** Consumes the origin-specific record cursors, existing session/child cursors and the session rollup. Local retention operates independently of the deletions cursor. Produces extended `PurgeCounts` with required numeric model_calls, tool_steps, turns; preserves `previewPurge(cutoffMs: number): PurgeCounts`, `deleteBefore(cutoffMs: number): PurgeCounts`, `clearAllMonitorData(): PurgeCounts`, and `DELETE(): Promise<NextResponse<ApiResponse<PurgeCounts>>>` on the clear route.

- [ ] **Step 1: Write the failing test** — `purges telemetry only with its eligible session`. Seed old and exact-boundary sessions with the same id on different machines. Give the old session one call/step/turn, mixed origins. Put an unrelated quota sample, price and ingest cursor in the DB. In collector mode acknowledge all old streams except turns_backfill, then acknowledge the remaining tuple.
```ts
expect(previewPurge(cutoff)).toMatchObject({sessions:0,model_calls:0,tool_steps:0,turns:0})
expect(deleteBefore(cutoff)).toMatchObject({sessions:0,model_calls:0,tool_steps:0,turns:0})
setSyncCursor("turns_backfill",lastTurnCursor)
const preview = previewPurge(cutoff)
expect(preview).toMatchObject({sessions:1,model_calls:1,tool_steps:1,turns:1})
expect(deleteBefore(cutoff)).toEqual(preview)
```
Seed an unrelated retained tombstone. Snapshot all sync_deletions columns, including deleted_at and sync_seq, before previewPurge, deleteBefore, purgeOlderThan and the explicit local clears. Assert the same snapshot afterwards even when session-owned rows are removed. For each entry point use fresh rows so the check exercises a physical deletion; verify no deletions outbox page appears past the prior cursor.

Also exercise hub age purge, same-seq/next-rowid boundary, and a metadata row on an already-shipped session blocked by an unshipped legacy child. Verify retained sessions keep **all** their telemetry; deleted sessions leave no orphan rows. Quota history and local settings/cursors survive age purge. Check the existing full monitor clear and explicit Everything purge remove all three new session record tables and report their counts. Exercise the clear route against a seeded temporary DB and assert its HTTP response includes `model_calls:1`, `tool_steps:1` and `turns:1` alongside the four legacy counts. Add the new counts at zero to legacy exact purge assertions.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/__tests__/purge.test.ts -t "purges telemetry only with its eligible session"`. A purged session currently leaves telemetry orphaned; counts omit all three tables.
- [ ] **Step 3: Implement extended `previewPurge` and `deleteBefore` in `src/lib/db.ts`** — Keep purges local: use direct DELETEs for session maintenance, never deleteSyncedRows, and preserve sync_deletions. Compute eligible machine/session keys under a consistent snapshot, using current legacy child/leaf eligibility and the session cursor. A collector must have shipped every related call/step/turn using its own origin’s (seq,rowid) cursor before the session can be deleted. Keep the existing partial-purge behavior for legacy rows; only remove the three new record types together with their eligible session. Use the same key selection for counts and transactional deletes; preserve rollup-before-purge and the exact cutoff. Return `PurgeCounts` from clearAllMonitorData and `ApiResponse<PurgeCounts>` inside the clear route’s NextResponse. In the DB and route test suites extend the fixture-only `clearAll()` list with `model_calls`, `tool_steps`, `turns`, `quota_samples`, `model_prices`, `file_ingest` and `sync_deletions` so every test starts with empty telemetry tables. Quota samples are account history, prices are settings and file_ingest is parser state; none belong to an age-purged session.
- [ ] **Step 4: Run it and see it pass** — `npx vitest run src/lib/__tests__/purge.test.ts src/lib/sync/__tests__/outbox.test.ts src/app/api/monitor/__tests__/purge-routes.test.ts` passes. Then run `npm test`, `npx tsc --noEmit` and `npm run lint`; all must exit 0.
- [ ] **Step 5: Commit** — `git add src/lib/db.ts src/types/index.ts src/app/api/monitor/clear/route.ts src/lib/__tests__/purge.test.ts src/lib/sync/__tests__/outbox.test.ts src/app/api/monitor/__tests__/purge-routes.test.ts` and `git commit -m "feat: purge telemetry with its session"`.

## Acceptance and plan boundaries

| Foundation requirement | Acceptance evidence |
|---|---|
| Upgrade and public row contracts | Tasks 1–2 compare fresh and populated schemas, repeated opens, public provider labels and existing snapshot routing. |
| Local writes, quota history, links, cursors and legacy totals | Tasks 4–8 check persisted values, machine boundaries, stable sequences, observation time and frozen totals. |
| Redaction and 30-day expiry | Tasks 3, 9, 12 and 13 exercise both runtimes, existing events, offline replay and the actual wire payload. |
| Sync, live priority and SSE | Tasks 10–13 cover validation and paging of deletions, both arrival orders, equal timestamps, later re-creation, replay, and live-priority delivery. |
| Session lifetime | Task 14 compares preview with actual deletion, checks retention of pending metadata and runs all three project gates. |

Plans 2, 3, 4a and 4b own provider parsing, file discovery, backfill classification and the decision to derive totals after a complete read. Each edge has one writer. Plan 2 writes Claude same-session `agent_tool` edges, plan 3 writes Codex `native_subagent` edges, and plan 4b writes Antigravity `native_subagent` edges. Plan 5 owns launch ingestion, host environment capture and only `exec_child` / `herdr_child` edges. Its linker skips agents already marked `agent_tool` or `native_subagent`. Plan 4a owns Grok mixed-turn parsing, account-key derivation and filtering legacy unscoped analytics/Monitor reads during the snapshot cutover. Plan 6 owns pricing each recorded model_usage split, quota polling, model price contents and query APIs. Part 2 owns the new views. Plan 1 creates the model_prices table empty and exports LaunchInfo and ENV_ALLOWLIST for their consumers.

## Contract changes requested

The accepted deletion mechanism is specified in Task 6. Task 7 uses it for stale model totals. Plan 3 uses the same function when exact Codex calls replace deltas. Tasks 10–13 verify wire validation, paging, hub convergence and live delivery, and Task 14 verifies that purge writes no tombstones.
