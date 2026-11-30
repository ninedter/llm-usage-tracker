# Multi-machine Telemetry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. In this session the implementers and reviewers are **Codex agents started through Herdr (`hc`)**, per Henry's instruction.

**Goal:** A tracker container in "collector mode" forwards everything it records (DB rows plus Grok/Antigravity snapshots) to the hub on Henry's Mac mini, so one tailnet address shows all three machines' analytics.

**Architecture:** Collectors keep writing their own local DB exactly as today. A forwarder inside the container pages changed rows out by a trigger-maintained change sequence and POSTs them, with file-derived snapshots, to a new authenticated hub endpoint `POST /api/ingest/v1/sync`. The hub upserts them under the collector's `machine_id`. Its Grok/Antigravity readers merge stored snapshots with local files, and it re-broadcasts new events on SSE.

**Tech Stack:** Next.js 16 App Router route handlers, TypeScript strict, better-sqlite3 (sync, raw SQL, prepared statements), vitest, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-11-30-multi-machine-telemetry-design.md`

## Global Constraints

- API responses: `{ success: true, data }` or `{ success: false, error: { code, message } }`.
- No ORMs. Raw SQL with `prep()`/prepared statements. DB functions stay synchronous.
- Never bind-mount the SQLite DB. Every machine keeps the `llm-tracker-data` named volume.
- `INGEST_TOKEN` appears only in an `Authorization: Bearer` header. Never log it, return it or print it, and never put it in git, `hc` task text or chat.
- `machine_id` rule: `normalizeMachineId` in `src/lib/machine.ts` (`[A-Za-z0-9._:-]`, 1–128 chars). The id `local` is reserved for the hub's own host and is rejected by sync.
- Per-stream cap: **500 rows per request** (`MAX_BATCH_SIZE` from `src/lib/machine.ts`). Snapshot payload cap: **4 MiB** serialized per snapshot.
- Forwarder timing: loop every **5 s**, nudge **~250 ms** after local inserts. Backoff **2 s → 5 min**, ±20 % jitter. Snapshots are re-sent when changed, or at least every **5 min**.
- New env vars, read at runtime (never `NEXT_PUBLIC_*`): `HUB_URL`, `INGEST_TOKEN`, `MACHINE_ID`, `MACHINE_LABEL`, `LOCAL_MACHINE_LABEL`. They arrive via the existing `env_file: .env.local`.
- Content rule: snapshots carry only what the existing readers keep. Grok ids are digested, there are no prompts, titles, paths or transcript text, and Antigravity data is the collector's already-sanitized documents.
- Tests: `npm test`, `npx tsc --noEmit`, `npm run lint` must pass at the end of every task.

**Supersedes two spec lines (same intent, sturdier mechanism):** the spec's "`agents.updated_at` column" and "re-send a 60 s overlap" are replaced by a trigger-maintained `sync_seq` on `sessions`, `agents`, `token_usage` and `daily_usage`, paged by keyset `(sync_seq, rowid)`. Triggers catch every write path (including raw `UPDATE agents …` in `archiveStaleAgents`/`completeSessionAgents`) with no clocks and no ties. `daily_usage` therefore streams by `sync_seq` instead of by date.

## Review Focus

1. **Huge first backfill** (MacBook: months of rows, thousands of rows sharing `sync_seq = 0`): paging must make progress page by page and never stall or resend the same page forever. → Task 4 test `pages a 1,200-row backfill in three pages`.
2. **Child agent synced before its parent** (FK `(machine_id, parent_agent_id)` is enforced, `foreign_keys = ON`): the hub must not fail the batch. → Task 4 test `includes missing parent agents in the page`; Task 2 test `applies agents parents-first`.
3. **The same batch delivered twice** (timeout after the hub committed): there must be no duplicate events and no double tokens. → Task 2 test `is idempotent on replay`.
4. **The hub down for minutes, then back**: nothing is lost, cursors don't advance on failure, and a 401 halts with a visible error. → Task 7 tests.
5. **Machine filter = a remote machine** on Session analysis / Usage comparison / Monitor for Grok and Antigravity: it shows that machine's snapshot data, not empty and not the hub's own files. → Task 6 tests.

---

### Task 1: Change sequence, snapshot storage, cursors and machine labels (DB)

**Files:**
- Modify: `src/lib/db.ts` (migrations after `migrateMachineColumns(db)`, new exports, `listMachines`)
- Modify: `src/types/index.ts` (new types below)
- Test: `src/lib/__tests__/sync-db.test.ts`

**Interfaces:**
- Produces (in `src/lib/db.ts`):
  - columns `sync_seq INTEGER NOT NULL DEFAULT 0` on `sessions`, `agents`, `token_usage`, `daily_usage`, plus table `sync_counter(id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL)` seeded `(1, 0)`.
  - For each of the four tables, triggers `<table>_sync_ins` (AFTER INSERT) and `<table>_sync_upd` (AFTER UPDATE `WHEN NEW.sync_seq = OLD.sync_seq`). Each increments `sync_counter.seq` and sets the row's `sync_seq` to the new value `WHERE rowid = NEW.rowid`. Migrations must run after the machine-column rebuild, so rebuilt tables get the column and triggers. Existing rows keep `sync_seq = 0`.
  - table `machine_snapshots(machine_id TEXT NOT NULL, kind TEXT NOT NULL, generated_at INTEGER NOT NULL, received_at INTEGER NOT NULL, label TEXT, payload TEXT NOT NULL, PRIMARY KEY (machine_id, kind))`.
  - `upsertMachineSnapshot(machine: MachineCtx, kind: SnapshotKind, generatedAt: number, payloadJson: string): void`
  - `listMachineSnapshots(kind: SnapshotKind, machineId?: string): StoredSnapshot[]` (newest `received_at` first; `machineId` narrows).
  - `getSyncCursor(stream: SyncStream): SyncCursor` / `setSyncCursor(stream: SyncStream, cursor: SyncCursor): void`. Stored in `app_settings` under key `sync_cursor:<stream>` as JSON. Default `{ seq: -1, rowid: 0 }` for every stream. For `events` only `seq` is used, and it holds the last shipped `agent_events.id`.
  - `listMachines()` also unions `machine_snapshots` (`MAX(received_at)`). For id `local` with no label it returns `process.env.LOCAL_MACHINE_LABEL?.trim() || null`.
- Produces (in `src/types/index.ts`): `type SyncStream = "sessions" | "agents" | "events" | "token_usage" | "daily_usage"`, `type SnapshotKind = "grok_sessions" | "antigravity" | "grok_live" | "antigravity_live"`, `interface SyncCursor { seq: number; rowid: number }`, `interface StoredSnapshot { machine_id: string; label: string | null; kind: SnapshotKind; generated_at: number; received_at: number; payload: unknown }` (payload parsed).

- [ ] **Step 1: Write failing tests** in `sync-db.test.ts`. Use a temp `LLM_DATA_DIR`, following the pattern in `src/app/api/__tests__/ingest-route.test.ts`.
  - `stamps a new sync_seq on insert and on every update path`: `createSession`, then `updateSession`, `createAgent`, `updateAgent`, `completeSessionAgents`, `archiveStaleAgents` (with an old `ended_at`), `upsertTokenUsage` twice. After each write, the touched row's `sync_seq` is strictly greater than before, and all values are distinct.
  - `migrates an existing database`: a DB file created with tables but no `sync_seq` (build it via raw SQL with the pre-change `CREATE_*` text) opens without error, old rows read `sync_seq = 0`, and a later update stamps > 0.
  - `stores the latest snapshot per machine and kind`: two `upsertMachineSnapshot` calls for `("auriga-macmini","grok_sessions")` leave one row with the second payload. `listMachineSnapshots("grok_sessions","auriga-macmini")[0].payload` deep-equals it.
  - `round-trips cursors with defaults`: `getSyncCursor("agents")` → `{ seq: -1, rowid: 0 }`; after `setSyncCursor("agents",{seq:7,rowid:3})` it returns that value.
  - `labels local and lists snapshot-only machines`: with `LOCAL_MACHINE_LABEL="Henry's Mac mini"` and one local session, `listMachines()` contains `{id:"local", label:"Henry's Mac mini"}`. A machine with only a snapshot is listed.
- [ ] **Step 2: Run** `npx vitest run src/lib/__tests__/sync-db.test.ts`. Expected: FAIL (missing exports/columns).
- [ ] **Step 3: Implement** the migrations, triggers, table and functions above in `src/lib/db.ts`, and the types in `src/types/index.ts`.
- [ ] **Step 4: Run** `npx vitest run src/lib/__tests__/sync-db.test.ts && npm test`. Expected: all PASS, with no existing test changed.
- [ ] **Step 5: Commit** `feat(sync): change sequence, snapshot store and cursors`.

---

### Task 2: Sync wire format and hub-side apply

**Files:**
- Create: `src/lib/sync/types.ts`, `src/lib/sync/apply.ts`
- Test: `src/lib/sync/__tests__/apply.test.ts`

**Interfaces:**
- Consumes: Task 1 (`upsertMachineSnapshot`, `SyncStream`, `SnapshotKind`); `upsertTokenUsage`, `createEvent`, `maybeRollupRange` from `src/lib/db.ts`; `broadcastEvent` from `src/lib/ws.ts`.
- Produces (`src/lib/sync/types.ts`):
  - `SyncSessionRow` = sessions columns `id, status, project, cwd, entrypoint, provider, started_at, ended_at, updated_at, metadata`.
  - `SyncAgentRow` = agents columns `id, session_id, parent_agent_id, type, subagent_type, description, status, current_tool, started_at, ended_at, metadata, created_at`.
  - `SyncEventRow` = `{ source_id: string; agent_id; session_id; provider; event_type; tool_name; summary; content; files_affected; timestamp }`.
  - `SyncTokenRow` = token_usage columns minus `machine_id`/`sync_seq`.
  - `SyncDailyRow` = daily_usage columns minus `machine_id`/`sync_seq`.
  - `SyncSnapshot { kind: SnapshotKind; generated_at: number; payload: unknown }`.
  - `SyncBatch { machine_id: string; label?: string | null; sessions?: SyncSessionRow[]; agents?: SyncAgentRow[]; events?: SyncEventRow[]; token_usage?: SyncTokenRow[]; daily_usage?: SyncDailyRow[]; snapshots?: SyncSnapshot[] }`.
  - `SyncRejection { stream: SyncStream | "snapshots"; key: string; reason: string }`.
  - `SyncResult { machine_id: string; accepted: Record<SyncStream | "snapshots", number>; duplicates: number; rejected: SyncRejection[] }`.
  - `validateSyncRow(stream, row): string | null` (reason or null), and `SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024`.
- Produces (`src/lib/sync/apply.ts`): `applySyncBatch(machine: MachineCtx, batch: SyncBatch): SyncResult`.

Behaviour `applySyncBatch` must have (the tests pin it):
- The whole batch runs in one `getDb().transaction`, in this order: sessions, then agents (parents before children: topologically by `parent_agent_id` within the page, unknown parents last), events, token_usage, daily_usage, snapshots.
- Sessions and agents: `INSERT … ON CONFLICT(machine_id, id) DO UPDATE SET` every column. Sessions also set `machine_label` from `machine.label`.
- An event inserts with `createEvent(row, row.provider, row.source_id, machine.id)`. `inserted === false` counts as a duplicate. Inserted events are collected and broadcast with `broadcastEvent({ type: "event_created", data: event })` **after** commit.
- token_usage goes through `upsertTokenUsage(row, row.provider, machine.id)`. daily_usage is `INSERT … ON CONFLICT(machine_id, date, model, project) DO UPDATE`.
- A row that fails `validateSyncRow`, or whose insert throws a constraint error, is skipped and appended to `rejected` with the reason. The rest of the batch still commits (wrap each row's write in a SAVEPOINT).
- Snapshots: reject kinds not in `SnapshotKind`, or a serialized payload over `SNAPSHOT_MAX_BYTES`. Otherwise call `upsertMachineSnapshot`.
- After commit, call `maybeRollupRange(minStartedAt, Date.now())` over the synced sessions' `started_at`, so the hub's per-machine rollup refreshes.

- [ ] **Step 1: Write failing tests** in `apply.test.ts` (temp DB). Here `m = { id: "auriga-macmini", label: "Auriga Mac mini" }`:
  - `stores rows under the collector's machine id`: a batch with 1 session, 1 agent, 2 events, 1 token row and 1 daily row. Then `getSession(id,"auriga-macmini")` is non-null with `machine_label === "Auriga Mac mini"`, `getSessionTokenUsage(id,"auriga-macmini")` has 1 row, and `result.accepted` = `{sessions:1,agents:1,events:2,token_usage:1,daily_usage:1,snapshots:0}`.
  - `is idempotent on replay`: applying the same batch twice gives `result2.duplicates === 2`, one `agent_events` row per source_id, and unchanged token totals.
  - `applies agents parents-first`: the child is listed before its parent in `agents[]`. Both are stored and `rejected` is empty.
  - `rejects bad rows without dropping good ones`: a token row with `input_tokens: -1` and one valid row. Result: one rejected `{stream:"token_usage"}`, and the valid one is stored.
  - `does not touch local rows`: a local session with the same id is unchanged after the sync.
  - `stores snapshots and refuses oversized ones`: a `grok_sessions` snapshot is stored, and a payload of 4 MiB + 1 byte is rejected with the reason `"snapshot too large"`.
  - `broadcasts only newly inserted events`: spy `broadcastEvent`. It is called 2× on the first apply and 0× on the replay.
- [ ] **Step 2: Run** `npx vitest run src/lib/sync/__tests__/apply.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `types.ts` and `apply.ts` as specified.
- [ ] **Step 4: Run** that test file, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): hub-side batch apply`.

---

### Task 3: `POST /api/ingest/v1/sync` route

**Files:**
- Create: `src/lib/ingest-auth.ts` (move `tokensMatch` and the 503/401 bearer check out of `src/app/api/ingest/v1/route.ts`)
- Modify: `src/app/api/ingest/v1/route.ts` (use the shared helper; behaviour unchanged)
- Create: `src/app/api/ingest/v1/sync/route.ts`
- Test: `src/app/api/__tests__/sync-route.test.ts`

**Interfaces:**
- Consumes: Task 2 `applySyncBatch`, `SyncBatch`, `SyncResult`; `normalizeMachineId`, `normalizeMachineLabel`, `MAX_BATCH_SIZE`.
- Produces: `checkIngestAuth(req: NextRequest): NextResponse | null`, which returns the 503 `INGEST_DISABLED` / 401 `UNAUTHORIZED` response or null. Also the route `POST /api/ingest/v1/sync` → `ApiResponse<SyncResult>`.

- [ ] **Step 1: Write failing tests**:
  - `503 when INGEST_TOKEN unset`, `401 on a wrong token` (same codes as `/api/ingest/v1`).
  - `400 INVALID_INPUT` when `machine_id` is missing or invalid, **and when `machine_id === "local"`**.
  - `400 BATCH_TOO_LARGE` when any stream has 501 rows.
  - `400 INVALID_INPUT` when the body is not JSON, or a stream is present but not an array.
  - `200 with SyncResult` for a valid batch. `GET /api/machines` afterwards lists `auriga-macmini` with its label.
  - `existing ingest-route tests still pass` (no edits to `ingest-route.test.ts`).
- [ ] **Step 2: Run** `npx vitest run src/app/api/__tests__/sync-route.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the helper, the refactor and the route. Validate the request shape fully before calling `applySyncBatch`. Per-row problems are the apply step's job.
- [ ] **Step 4: Run** `npx vitest run src/app/api/__tests__/ && npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): authenticated /api/ingest/v1/sync endpoint`.

---

### Task 4: Collector outbox (reading pages) and the retention guard

**Files:**
- Create: `src/lib/sync/outbox.ts`
- Modify: `src/lib/db.ts` (`purgeOlderThan`/`deleteBefore` guard)
- Test: `src/lib/sync/__tests__/outbox.test.ts`

**Interfaces:**
- Consumes: Task 1 cursors and `sync_seq`; Task 2 row types.
- Produces:
  - `readOutboxPage(limit = MAX_BATCH_SIZE): OutboxPage`, where `OutboxPage { batch: Omit<SyncBatch, "machine_id" | "label" | "snapshots">; next: Partial<Record<SyncStream, SyncCursor>>; more: boolean }`.
  - `commitOutboxPage(page: OutboxPage): void` (writes `next` via `setSyncCursor`).
  - `isCollectorMode(): boolean` (true when `HUB_URL` and `MACHINE_ID` are both set).

Algorithm for each `sync_seq` stream (an exact choice the tests pin):

```sql
SELECT rowid AS _rowid, sync_seq AS _seq, <columns> FROM <table>
WHERE machine_id = 'local' AND (sync_seq > :seq OR (sync_seq = :seq AND rowid > :rowid))
ORDER BY sync_seq, rowid LIMIT :limit
```

`next[stream]` = the last row's `{ seq: _seq, rowid: _rowid }`. Events: `WHERE machine_id='local' AND id > :seq ORDER BY id LIMIT :limit`, with `source_id` sent as `COALESCE(source_id, 'row:' || id)` and `next.events = { seq: lastId, rowid: 0 }`. After selecting agents, add any `parent_agent_id` rows (machine `local`) that are not in the page, repeated until closed. `more` = any stream returned `limit` rows. Internal `_rowid`/`_seq`/`machine_id`/`sync_seq` never appear in the batch.

- Retention guard: when `isCollectorMode()`, `deleteBefore(cutoff)` adds `AND sync_seq <= <cursor.seq>` (per table, with that table's cursor) and `AND id <= <events cursor>` for events. Rows not yet shipped survive. Outside collector mode, behaviour is unchanged.

- [ ] **Step 1: Write failing tests**:
  - `pages a 1,200-row backfill in three pages`: insert 1,200 token rows on pre-existing data (force `sync_seq = 0` via raw SQL). Three `readOutboxPage(500)` + `commitOutboxPage` rounds return 500/500/200 distinct rows with `more` true/true/false, and a fourth page is empty.
  - `picks up updates after the cursor`: once caught up, `updateSession` on an already-shipped session makes the next page contain exactly that session.
  - `includes missing parent agents in the page`: the parent's `sync_seq` is older than the cursor, and the child changes. The page contains both.
  - `never ships remote rows`: rows with `machine_id = 'auriga-macmini'` are absent.
  - `uses row:<id> when an event has no source_id`.
  - `retention keeps unshipped rows in collector mode`: with `HUB_URL`/`MACHINE_ID` set and cursors at 0, `deleteBefore(Date.now())` deletes nothing. After committing pages, the same call deletes the shipped rows. With the env unset, it deletes as before.
- [ ] **Step 2: Run** `npx vitest run src/lib/sync/__tests__/outbox.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run** that file, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): collector outbox paging and retention guard`.

---

### Task 5: Split the Grok and Antigravity readers into "load" and "compute"

Pure refactor. Existing outputs must not change. It lets the hub run the same computation over remote data.

**Files:**
- Modify: `src/lib/analytics/grok-sessions.ts`, `src/lib/analytics/antigravity-session-source.ts`, `src/lib/analytics/provider-activity.ts` (only the Antigravity call site)
- Test: existing `src/lib/analytics/__tests__/grok-sessions.test.ts`, `antigravity-session-source.test.ts`, `session-analysis.test.ts` (unchanged), plus a new `src/lib/analytics/__tests__/reader-split.test.ts`

**Interfaces:**
- Produces (`grok-sessions.ts`):
  - `interface GrokSessionInput { machine: string; key: string /* digest, as today */; project: string | null; startedAt: number | null; lastActivityAt: number | null; turns: Turn[]; tools: ToolMarker[] }`. Export the existing `Turn`/`ToolMarker` interfaces. Include only fields `scanGrok` already reads.
  - `loadGrokSessions(machine = LOCAL_MACHINE_ID): GrokSessionInput[] | null` (null when the root is missing; it throws where `scanGrok` throws today).
  - `scanGrokInputs(inputs: GrokSessionInput[], range: ActivityRange): GrokScan` — the old `scanGrok` body minus the file I/O. `scanGrok(range)` becomes `scanGrokInputs(loadGrokSessions() ?? [], range)` with the same null/empty semantics.
  - `readGrokActivityFrom(inputs, range)` and `readGrokSessionSourceFrom(inputs, query)`. The existing `readGrokActivity`/`readGrokSessionSource` delegate to them. Records carry `machine: input.machine`.
- Produces (`antigravity-session-source.ts`): `readAntigravitySessionSourceFrom(analytics: AntigravityAnalytics | null, calls: AntigravityInvocation[] | null, query: SessionQuery, machine: string): SessionSource`. The existing `readAntigravitySessionSource(query)` delegates with the local readers and `LOCAL_MACHINE_ID`, and keeps its "other machine → empty" rule for now (Task 6 replaces it).

- [ ] **Step 1: Write failing tests** in `reader-split.test.ts`:
  - `scanGrokInputs over loaded inputs equals the file-based result`: use the fixture directory the existing Grok test uses. `readGrokSessionSourceFrom(loadGrokSessions()!, q)` deep-equals `readGrokSessionSource(q)`.
  - `inputs survive a JSON round trip`: `JSON.parse(JSON.stringify(inputs))` gives an identical `readGrokSessionSourceFrom` result.
  - `inputs carry no text`: the serialized inputs contain no string longer than 128 chars, and none of the fixture's prompt text.
  - `readAntigravitySessionSourceFrom tags records with the machine passed`.
- [ ] **Step 2: Run** `npx vitest run src/lib/analytics/__tests__/reader-split.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the split.
- [ ] **Step 4: Run** `npx vitest run src/lib/analytics && npm test`. Expected: PASS, with no existing test edited.
- [ ] **Step 5: Commit** `refactor(analytics): separate Grok/Antigravity loading from computation`.

---

### Task 6: Snapshots: collector builders and hub merge

**Files:**
- Create: `src/lib/sync/snapshots.ts`
- Modify: `src/lib/analytics/session-analysis.ts`, `src/lib/analytics/grok-sessions.ts` (exports only if needed), `src/lib/analytics/antigravity-session-source.ts`, `src/lib/analytics/provider-activity.ts`, `src/lib/monitor/current.ts`
- Test: `src/lib/sync/__tests__/snapshots.test.ts`, plus additions to `src/lib/analytics/__tests__/session-analysis.test.ts`

**Interfaces:**
- Consumes: Task 1 `listMachineSnapshots`; Task 5 `loadGrokSessions`, `readGrokSessionSourceFrom`, `readGrokActivityFrom`, `readAntigravitySessionSourceFrom`; `readAntigravityAnalytics`, `readInvocations`, `readGrokLive`, `readAntigravityLive`.
- Produces (`snapshots.ts`):
  - `buildSnapshots(now = Date.now()): SyncSnapshot[]`. It builds `grok_sessions` (payload `GrokSessionInput[]`), `antigravity` (payload `{ analytics, invocations }`), `grok_live` and `antigravity_live` (payload `FrontierSource`). Every reader is wrapped in try/catch, and a failed or missing source is simply omitted.
  - `class SnapshotTracker { due(s: SyncSnapshot, now: number): boolean; acked(s: SyncSnapshot, now: number): void }`. A snapshot is due when the SHA-256 of `JSON.stringify(payload)` differs from the last acked one for that kind, or 5 min have passed since its last ack. Stored in memory.
  - `remoteGrokInputs(machine?: string): GrokSessionInput[]` and `remoteAntigravity(machine?: string): Array<{ machine: string; analytics; invocations }>`, read from `listMachineSnapshots`.
  - `remoteLiveCalls(kind: "grok_live" | "antigravity_live", machine?: string, now = Date.now()): Array<{ machine: string; source: FrontierSource }>`, which ignores snapshots received more than 2 min ago.
  - `mergeSessionSources(a: SessionSource, b: SessionSource): SessionSource` and `mergeActivityRows(a: ProviderActivityRow, b: ProviderActivityRow): ProviderActivityRow`. Numbers are summed with `null + null = null` and `null + x = x`. `days`/`models`/`tools` merge by their natural key (date / model / tool name), and records are concatenated.
- Hub merge rules (machine filter `m`):
  - Session analysis, Grok: inputs = (`m` unset or `local` → local `loadGrokSessions()`) + (`m` unset → all remote; `m` remote → that machine's), computed once with `readGrokSessionSourceFrom`. Remove the `continue` that skips Grok/Antigravity for non-local machines in `session-analysis.ts`.
  - Session analysis, Antigravity: compute `readAntigravitySessionSourceFrom` per machine in scope and fold with `mergeSessionSources`.
  - Usage comparison (`provider-activity.ts`, which stays hub-wide with no machine param): Grok = `readGrokActivityFrom(local + all remote inputs)`; Antigravity = `antigravityActivity` per machine, folded with `mergeActivityRows`.
  - Monitor (`current.ts`): Grok/Antigravity feeds append remote live calls in scope. Ids are prefixed `${machine}:`, and each event's `machine_id` is set to the remote machine.

- [ ] **Step 1: Write failing tests**:
  - `buildSnapshots omits missing sources`: with empty temp `GROK_SESSIONS_DIR`/`ANTIGRAVITY_USAGE_DIR` it returns `[]` and doesn't throw.
  - `SnapshotTracker sends on change or after 5 minutes`: same payload → due false until `now + 300_000`; a changed payload → due true immediately.
  - `session analysis shows a remote machine's Grok data` (in `session-analysis.test.ts`): store a `grok_sessions` snapshot for `auriga-macmini` built from the fixture via `loadGrokSessions("auriga-macmini")`. Then `sessionAnalysis(["grok"], {..., machine:"auriga-macmini"}, 0)` has records whose `machine === "auriga-macmini"` and the same totals as the fixture. `machine:"local"` excludes them. No machine gives local + remote.
  - `Antigravity merges per machine`: two machines' snapshots → `activity` totals equal the sum, with no duplicate model rows.
  - `usage comparison sums remote Grok`: `getProviderActivity` Grok row = local + remote.
  - `monitor feed tags remote live calls`: a `grok_live` snapshot received now shows up with `machine_id === "auriga-macmini"`, and one received 3 min ago does not.
- [ ] **Step 2: Run** `npx vitest run src/lib/sync/__tests__/snapshots.test.ts src/lib/analytics`. Expected: FAIL.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): ship and merge Grok/Antigravity snapshots`.

---

### Task 7: Forwarder loop, status, startup wiring and docs

**Files:**
- Create: `src/lib/sync/forwarder.ts`
- Modify: `src/instrumentation.ts` (start it), `src/lib/monitor-ingest.ts` and `src/lib/providers/codex-ingest.ts` (call `nudgeForwarder()` after inserts), `src/app/api/hub-info/route.ts`, `src/components/settings/HubInfo.tsx`, `src/types/index.ts` (`HubInfo.collector`)
- Modify docs: `docs/guide.md` (new "Collector mode" subsection under "Multi-machine hub", plus `/api/ingest/v1/sync` in the API reference), `CLAUDE.md` (API Routes list + Architecture line), `.env.local` example lines in the guide
- Test: `src/lib/sync/__tests__/forwarder.test.ts`

**Interfaces:**
- Consumes: Task 4 `readOutboxPage`/`commitOutboxPage`/`isCollectorMode`; Task 6 `buildSnapshots`/`SnapshotTracker`.
- Produces:
  - `startForwarder(opts?: { fetchImpl?: typeof fetch; now?: () => number; sleep?: (ms: number) => Promise<void> }): void` (no-op unless `isCollectorMode()`; idempotent).
  - `nudgeForwarder(): void`.
  - `runForwarderOnce(fetchImpl, now): Promise<"sent" | "idle" | "backoff" | "halted">`.
  - `getCollectorStatus(): CollectorStatus | null`.
  - `interface CollectorStatus { hub_url: string; machine_id: string; state: "ok" | "backoff" | "halted"; last_success_at: number | null; last_error: string | null; rejected_total: number; pending: boolean }`.
  - `/api/hub-info` returns `{ hub_url, collector: CollectorStatus | null }`.

Behaviour:
- One cycle: `readOutboxPage()` plus the due snapshots, then a POST to `${HUB_URL}/api/ingest/v1/sync` with `{ machine_id: MACHINE_ID, label: MACHINE_LABEL, ...batch, snapshots }`, header `Authorization: Bearer ${INGEST_TOKEN}`, and a 15 s timeout. Skip the POST when the batch and snapshots are empty.
- On 2xx: `commitOutboxPage(page)` and `tracker.acked(...)` for each snapshot sent. Log each `rejected` row (stream, key, reason) and add it to `rejected_total`. If `page.more`, loop immediately; otherwise wait 5 s or for a nudge.
- 401/403 → `halted` with `last_error = "hub rejected the ingest token"`, and no retries until restart. Network/5xx/503/400 → `backoff` (2 s doubling to 5 min, ±20 % jitter), with cursors untouched.
- Every log line goes through a redactor that removes the token string.

- [ ] **Step 1: Write failing tests** (fake `fetchImpl`, temp DB, env set in `beforeEach`):
  - `ships a page and advances cursors only on 2xx`: on 503 the cursors are unchanged and the state is `backoff`; the next call returns 200 and the cursors advance.
  - `halts on 401 and reports it`: `getCollectorStatus().state === "halted"` and `last_error` contains `"ingest token"`.
  - `sends the bearer token and never logs it`: the request header equals `Bearer <token>`, and a spy on `console.*` captures no string containing the token across the success, 401 and network-error paths.
  - `drains a backlog in consecutive cycles`: 1,200 local token rows → 3 POSTs, with no wait between them.
  - `does nothing outside collector mode`: with `HUB_URL` unset, `startForwarder` makes no fetch and `getCollectorStatus()` is `null`.
  - `backoff stays within bounds`: delays for 10 consecutive failures are within [1.6 s, 6 min] and non-decreasing before jitter.
- [ ] **Step 2: Run** `npx vitest run src/lib/sync/__tests__/forwarder.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the forwarder, wiring, status UI line(s) and docs.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit && npm run lint && npm run build`. Expected: all PASS / build succeeds.
- [ ] **Step 5: Commit** `feat(sync): collector forwarder, status and docs`.

---

### Task 8: Ship the branch and deploy to three machines (operations, no new code)

Done by the orchestrator plus one Codex agent per Mac mini through Herdr. **Token rule:** only the orchestrator handles `INGEST_TOKEN`. Agents never see, print or type it.

- [ ] **Step 1 (orchestrator): Push and open the PR.** `git push -u origin feat/multi-machine-telemetry`, then `gh pr create` with a summary and test evidence.
- [ ] **Step 2 (orchestrator): Hub token.** Over `hc exec --on henrys-mac-mini`, append `INGEST_TOKEN=$(openssl rand -hex 32)` to `~/Documents/Github/ninedter/llm-usage-tracker/.env.local` without echoing it. Also add `TZ=Asia/Taipei` and `LOCAL_MACHINE_LABEL=Henry's Mac mini` if they are absent. Leave `ENCRYPTION_KEY` untouched. Verify only with `grep -c '^INGEST_TOKEN=.\+'` → `1`.
- [ ] **Step 3 (Codex `hub-deploy` on henrys-mac-mini):** in `~/Documents/Github/ninedter/llm-usage-tracker`:
  1. Back up the DB with `npm run db:export`, or the equivalent `docker cp`/`sqlite3 .backup` from the running container. Confirm the backup file is non-empty and passes `PRAGMA integrity_check` = `ok`.
  2. `git fetch && git checkout feat/multi-machine-telemetry && git pull`.
  3. `docker compose -f docker-compose.yml -f docker-compose.local-watchers.yml -f docker-compose.grok-live.yml up -d --build`.
  4. Merge the `hooks_local` block of `hooks/claude-hooks-config.json` into `~/.claude/settings.json`, keeping every existing key and pointing at this checkout's `hooks/agent-monitor-hook.sh`.
  5. Verify: `curl -sf localhost:3789/api/live`; `POST /api/ingest/v1/sync` without a token returns `401`; `/api/machines` returns the `local` machine labelled "Henry's Mac mini"; `bash hooks/test-hook.sh` events appear in `/api/monitor/events`. Report with `hc send`.
- [ ] **Step 4 (Codex `auriga-deploy` on auriga-macmini, in parallel with Step 3's verification):**
  1. `git clone https://github.com/ninedter/llm-usage-tracker.git ~/src/llm-usage-tracker && git -C ~/src/llm-usage-tracker checkout feat/multi-machine-telemetry`.
  2. Create `.env.local` (`umask 077`) with a fresh `ENCRYPTION_KEY=$(openssl rand -hex 32)`, `TZ=Asia/Taipei`, `HUB_URL=http://henrys-mac-mini:3789`, `MACHINE_ID=auriga-macmini`, `MACHINE_LABEL=Auriga Mac mini`. The orchestrator appends the token afterwards.
  3. Run `python3 integrations/antigravity/collector.py doctor`, then `history`. Then install a LaunchAgent `com.llmusage.antigravity-collector`, with `KeepAlive` and logs under `~/Library/Logs`, running `collector.py watch --interval 30`.
  4. Report "ready for token" with `hc send` and wait.
- [ ] **Step 5 (orchestrator): Token hand-off.** Pipe the hub's `INGEST_TOKEN=` line from `hc exec --on henrys-mac-mini` straight into `hc exec --on auriga-macmini -i` appending to `~/src/llm-usage-tracker/.env.local`, and into the MacBook's `.env.local`. Never print it. Verify with `grep -c` on each.
- [ ] **Step 6 (Codex `auriga-deploy`, continued):** `docker compose -f docker-compose.yml -f docker-compose.local-watchers.yml -f docker-compose.grok-live.yml -f docker-compose.antigravity.yml up -d --build`. Then merge `hooks_local` into `~/.claude/settings.json` and run `bash hooks/test-hook.sh`. Verify that `/api/hub-info` reports `collector.state === "ok"` and that `curl -s 'http://henrys-mac-mini:3789/api/monitor/sessions?machine=auriga-macmini'` returns sessions. Report.
- [ ] **Step 7 (orchestrator, MacBook):** add `HUB_URL=http://henrys-mac-mini:3789`, `MACHINE_ID=henrymacbook-pro` and `MACHINE_LABEL=Henry's MacBook Pro` to `.env.local`. Check out the branch and rebuild with the exact compose files the running container uses: `docker-compose.yml`, `docker-compose.local-watchers.yml`, `.docker-data/runtime-preserved.compose.json`, `docker-compose.antigravity.yml`, `docker-compose.grok-live.yml`. Watch `/api/hub-info` until `pending` is false.
- [ ] **Step 8 (orchestrator): Acceptance** at `http://henrys-mac-mini:3789`:
  - The machine filter lists three named machines.
  - For a 7-day range, each machine's Session analysis totals match that machine's own `:3789` UI. **All** equals their sum.
  - A Claude Code tool call on Auriga appears in hub Monitor within ~10 s.
  - Run `docker stop llm-usage-tracker` on the hub for 60 s, make activity on the MacBook, then start the hub again. That activity arrives and the counts aren't duplicated.
  - Record the evidence in the PR.
