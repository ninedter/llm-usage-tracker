# Live Monitor Relay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Collectors push their Monitor data (sessions, agents, events, plus Grok and
Antigravity live calls) to the hub within seconds of activity, and send nothing while
idle.

**Architecture:**
- A 2 s local tick in the collector's forwarder notices new local rows (cheap DB
  reads) and new Grok/Antigravity live calls. It then sends a small batch, using only
  the three Monitor streams plus a `monitor_live` snapshot, through the existing
  `POST /api/ingest/v1/sync`.
- The hub stores `monitor_live` per machine, ages it by its own clock, and serves it
  through `readMonitorFeed`.
- A hub switch (`live_monitor_enabled`) reaches collectors through the sync
  response's `config`.

**Tech Stack:** Next.js 16 App Router, TypeScript strict, better-sqlite3, vitest, React 19, SWR.

**Spec:** `docs/superpowers/specs/2026-11-30-live-monitor-relay-design.md`

## Global Constraints

**Timing:**
- Live tick every **2000 ms**. Grok/Antigravity live sources are read on every second
  tick, i.e. every **4000 ms**.
- `monitor_live` keepalive: every **60 000 ms** while any source has a pending
  `kind: "started"` call.

**Hub-side aging of `monitor_live`** (hub clock):
- Pending `started` calls are kept, and count as working, only while
  `now − received_at ≤ 150 000 ms`.
- Every other call is kept only if `now − 300 000 ≤ at ≤ now + 60 000`.
- If `now − received_at > 300 000 ms`, the feed has `state: "missing"` and no calls.

**Payload limits:**
- `monitor_live` payload is `{ grok: FrontierSource | null, antigravity: FrontierSource | null }`.
- At most **300** calls per source, newest first. Strings are at most **512** chars.
- The hub rejects an invalid payload as a whole.

**Settings and status:**
- Hub setting key `live_monitor_enabled` (default `true`). Collector copy key
  `collector_live_monitor_enabled` (default `true`). Both are stored in
  `app_settings` as `"1"`/`"0"`.
- The sync response gains `config.live_monitor_enabled: boolean`. When a response
  lacks it, the collector keeps its previous value.
- `CollectorStatus` gains `live_enabled: boolean`, `last_live_at: number | null` and
  `live_requests_total: number`.

**Live flush behaviour:**
- It sends only the streams `sessions`, `agents` and `events`, plus `monitor_live`
  when due. It never sends token_usage, daily_usage or the other snapshot kinds.
- It never cancels or reschedules the scheduled sync timer, and never changes
  `next_sync_at`.
- It shares the forwarder's single in-flight lock:
  - a live tick skips while any run is in flight;
  - a scheduled, manual or retry run that arrives during a live flush runs **after**
    it and is not merged into it.
- It makes no request when there is nothing to send.
- Failures:
  - Network error, non-OK status or invalid response → the existing `backoff()`.
  - 401/403 → halted.
  - 413 → halve the page limit.
- Live ticks do nothing while the state is `halted` or `backoff`, or while live is
  disabled.

**Unchanged:**
- The ingest limits (64 MiB, `MAX_BATCH_SIZE` rows per stream) and the cursor
  semantics (`(sync_seq, rowid)` keysets; events by id; commit only after the hub's
  acknowledgement).
- `INGEST_TOKEN` is never printed, logged or committed. No new environment variables.

**Every task:**
- Must leave `npm test`, `npx tsc --noEmit` and `npm run lint` green.
- The Codex sandbox makes `.git` read-only, so **the controller makes every commit**.
  Implementers stop after the tests pass and report.

## Review Focus

1. **A scheduled sync firing during a live flush** must still run its own full sync
   afterwards. It must not be swallowed by sharing the live promise. Test in Task 5.
2. **An unreachable hub during activity** must not get hammered. The first failed
   live flush enters backoff, and later ticks send nothing until the retry succeeds.
   Test in Task 5.
3. **Collector clock ahead of the hub:** a remote call with `at > now + 60 s` is
   dropped on the hub and never shows as working. Test in Task 2.
4. **Activity stops:** the collector's calls then only age out of the 5-minute window,
   which must produce no request. Test in Task 4 (tracker) and Task 5 (no fetch).
5. **An older hub without `live_monitor_enabled` in its response:** the collector
   keeps its previous live setting rather than turning off. Test in Task 5.

---

### Task 1: Hub live switch

**Files:**
- Modify: `src/lib/db.ts` (next to `getSyncIntervalMinutes`, ~line 950)
- Modify: `src/app/api/sync/settings/route.ts`
- Modify: `src/app/api/ingest/v1/sync/route.ts` (the `config` in the response)
- Modify: `src/lib/sync/types.ts` (`SyncResponse`)
- Modify: `src/components/settings/CollectorSync.tsx` (hub view only)
- Test: `src/app/api/__tests__/sync-route.test.ts`, `src/components/settings/__tests__/collector-sync.test.ts`

**Interfaces:**
- Produces:
  - `type LiveMonitorKey = "live_monitor_enabled" | "collector_live_monitor_enabled"`
  - `getLiveMonitorEnabled(key: LiveMonitorKey): boolean` returns `true` unless the
    stored value is `"0"`.
  - `setLiveMonitorEnabled(key: LiveMonitorKey, enabled: boolean): void`
  - `SyncResponse = SyncResult & { config: { sync_interval_minutes: number; live_monitor_enabled?: boolean } }`.
    The hub always sends `live_monitor_enabled`. It is optional in the type so a
    collector can tolerate an older hub.

- [ ] **Step 1: Write failing tests** in `sync-route.test.ts`:

```ts
it("tells collectors whether live Monitor relay is on, defaulting to on", async () => {
  const first = await (await POST(syncRequest({ machine_id: "edge" }))).json();
  expect(first.data.config).toEqual({ sync_interval_minutes: 10, live_monitor_enabled: true });
  db.setLiveMonitorEnabled("live_monitor_enabled", false);
  const second = await (await POST(syncRequest({ machine_id: "edge" }))).json();
  expect(second.data.config.live_monitor_enabled).toBe(false);
});
it("reads and updates live_monitor_enabled through /api/sync/settings", async () => {
  expect((await (await settingsGET()).json()).data).toMatchObject({ sync_interval_minutes: 10, live_monitor_enabled: true });
  const res = await settingsPUT(jsonRequest({ live_monitor_enabled: false }));
  expect((await res.json()).data.live_monitor_enabled).toBe(false);
  expect((await settingsPUT(jsonRequest({ live_monitor_enabled: "no" }))).status).toBe(400);
  expect((await settingsPUT(jsonRequest({}))).status).toBe(400);
  // interval-only updates keep working and leave the switch alone
  const both = await (await settingsPUT(jsonRequest({ sync_interval_minutes: 5 }))).json();
  expect(both.data).toMatchObject({ sync_interval_minutes: 5, live_monitor_enabled: false });
});
```

Use the file's existing request helpers. Add a `jsonRequest` helper only if none
exists.

In `collector-sync.test.ts`, render the hub view (`collector: null`) and assert the
markup contains a checkbox with `aria-label="Live Monitor from other machines"`.

- [ ] **Step 2: Run them and confirm they fail.**
  `npx vitest run src/app/api/__tests__/sync-route.test.ts src/components/settings/__tests__/collector-sync.test.ts`
  Expected: FAIL (`setLiveMonitorEnabled` is not a function, and the label is
  missing).

- [ ] **Step 3: Implement.**
  - **db helpers** as listed in Interfaces.
  - **`PUT /api/sync/settings`** accepts `{ sync_interval_minutes?, live_monitor_enabled? }`.
    - At least one field must be present.
    - Each field present must be valid: the interval one of the presets, the switch
      a boolean.
    - Otherwise return 400 `INVALID_INPUT`.
    - Apply the given fields.
  - **`GET /api/sync/settings`** returns `live_monitor_enabled` as well.
  - **The ingest route's `config`** adds
    `live_monitor_enabled: getLiveMonitorEnabled("live_monitor_enabled")`.
  - **Hub view of `CollectorSync`:** add a labelled checkbox under the interval
    select, with visible text "Live Monitor from other machines" and helper text
    "Collectors send agent activity within seconds while they're busy, and nothing
    while idle."
    - It PUTs `{ live_monitor_enabled }` and refreshes settings.
    - It is disabled while busy or loading.

- [ ] **Step 4: Run the tests.** Same command; expect PASS. Then run `npm test`,
  `npx tsc --noEmit` and `npm run lint`; all must be green.

- [ ] **Step 5: Hand back to the controller to commit** with the message
  `feat(sync): hub switch for live Monitor relay, sent to collectors in sync config`.

---

### Task 2: `monitor_live` on the hub — validation, storage, aging and Monitor feeds

**Files:**
- Create: `src/lib/sync/monitor-live.ts`
- Modify: `src/types/index.ts` (`SnapshotKind` adds `"monitor_live"`)
- Modify: `src/lib/sync/apply.ts` (`snapshotKinds`, plus payload validation for this kind)
- Modify: `src/lib/monitor/current.ts` (`localFeed` machine parameter, remote feeds, all-machines merge)
- Test: create `src/lib/sync/__tests__/monitor-live.test.ts`; extend `src/lib/sync/__tests__/apply.test.ts` and `src/lib/monitor/__tests__/current.test.ts`

**Interfaces:**
- Produces, in `src/lib/sync/monitor-live.ts`:
  - `MONITOR_LIVE_MAX_CALLS = 300`
  - `MONITOR_LIVE_MAX_STRING = 512`
  - `LIVE_PENDING_FRESH_MS = 150_000`
  - `LIVE_WINDOW_MS = 300_000`
  - `LIVE_FUTURE_SKEW_MS = 60_000`
  - `interface MonitorLivePayload { grok: FrontierSource | null; antigravity: FrontierSource | null }`
  - `parseMonitorLive(payload: unknown): MonitorLivePayload | null` returns null if
    anything is invalid.
  - `ageRemoteSource(source: FrontierSource, receivedAt: number, now: number): FrontierSource`
- Produces, in `src/lib/monitor/current.ts`:
  - `localFeed(provider: LocalProvider, source: FrontierSource, machineId: string = LOCAL_MACHINE_ID): MonitorFeed`.
    For a non-local machine, every event id, `session_id` and `agent_id` is prefixed
    `${provider}:${machineId}:` instead of `${provider}:`, so ids stay unique across
    machines. Local ids are unchanged.
- Consumes: `listMachineSnapshots("monitor_live", machine?)`, which returns
  `StoredSnapshot[]` with `received_at`.

- [ ] **Step 1: Write failing tests.**

`monitor-live.test.ts`:

```ts
const call = (over: Partial<FrontierCall> = {}): FrontierCall => ({ id: "c1", sessionId: "s1", model: "m", kind: "completed", at: NOW - 1000, ...over });
it("accepts a well-formed payload and nulls", () => {
  expect(parseMonitorLive({ grok: { state: "ready", calls: [call()] }, antigravity: null })).not.toBeNull();
});
it.each([
  ["missing key", { grok: null }],
  ["bad state", { grok: { state: "weird", calls: [] }, antigravity: null }],
  ["bad kind", { grok: { state: "ready", calls: [call({ kind: "boom" as never })] }, antigravity: null }],
  ["non-finite at", { grok: { state: "ready", calls: [call({ at: Number.NaN })] }, antigravity: null }],
  ["negative startedAt", { grok: { state: "ready", calls: [call({ startedAt: -1 })] }, antigravity: null }],
  ["long id", { grok: { state: "ready", calls: [call({ id: "x".repeat(513) })] }, antigravity: null }],
  ["too many calls", { grok: { state: "ready", calls: Array.from({ length: 301 }, (_, i) => call({ id: `c${i}` })) }, antigravity: null }],
])("rejects %s", (_name, payload) => expect(parseMonitorLive(payload)).toBeNull());
it("keeps a pending call only while the snapshot is fresh, whatever its age", () => {
  const src = { state: "ready" as const, calls: [call({ kind: "started", at: NOW - 20 * 60_000 })] };
  expect(ageRemoteSource(src, NOW - 150_000, NOW).calls).toHaveLength(1);
  expect(ageRemoteSource(src, NOW - 150_001, NOW).calls).toHaveLength(0);
});
it("ages finished calls by the hub clock and drops future-dated ones", () => {
  const src = { state: "ready" as const, calls: [
    call({ id: "old", at: NOW - 300_001 }), call({ id: "edge", at: NOW - 300_000 }),
    call({ id: "future", at: NOW + 60_001 }), call({ id: "skewed", kind: "started", at: NOW + 60_001 }),
  ] };
  expect(ageRemoteSource(src, NOW, NOW).calls.map(c => c.id)).toEqual(["edge"]);
});
it("reports missing once the snapshot is older than five minutes", () => {
  expect(ageRemoteSource({ state: "ready", calls: [call()] }, NOW - 300_001, NOW)).toEqual({ state: "missing", calls: [] });
});
```

The `skewed` row pins Review Focus #3. A pending call dated more than 60 s in the
future is dropped too.

`apply.test.ts`:
- A `monitor_live` snapshot with a valid payload is stored. `listMachineSnapshots("monitor_live", "edge")` returns it.
- An invalid payload lands in `rejected` with reason `"invalid monitor_live payload"`, and nothing is stored.

`current.test.ts`:
- Replace the `machine=edge … state:"local-only"` expectation. With no `monitor_live`
  stored for `edge`, the Antigravity feed is `{ state: "missing", events: [] }`.
- New test: store `monitor_live` for machine `edge`, with `received_at` set to now,
  containing a pending Grok `started` call (`id: "1"`, `sessionId: "abc"`).
  - `GET current?machine=edge&provider=grok` returns one agent with
    `machine_id: "edge"`, `id: "grok:edge:abc"` and `status: "working"`.
  - `GET current?provider=grok` (all machines) returns both the local agent
    `grok:abc` and the remote one `grok:edge:abc`, with events sorted newest first
    and at most 100.
  - Write the snapshot with `db.upsertMachineSnapshot`. For the stale case, update
    `received_at` directly with SQL.

- [ ] **Step 2: Run them and confirm they fail.**
  `npx vitest run src/lib/sync/__tests__/monitor-live.test.ts src/lib/sync/__tests__/apply.test.ts src/lib/monitor/__tests__/current.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement.**
  - **`parseMonitorLive`:**
    - The payload has exactly the keys `grok` and `antigravity`. Each is null or
      `{ state: "ready" | "missing" | "error", calls: FrontierCall[] }`.
    - Each call has:
      - a non-empty string `id` and `sessionId`;
      - `model` as a string or null;
      - `kind` in the `FrontierCall["kind"]` set;
      - a finite `at` ≥ 0;
      - an optional finite `startedAt` ≥ 0;
      - an optional string `tool`.
    - Every string is at most 512 characters.
  - **`ageRemoteSource`:** implements the Global Constraints aging rules. It keeps
    call order.
  - **`apply.ts`:** add `"monitor_live"` to `snapshotKinds`. For that kind, a null
    result from `parseMonitorLive(snapshot.payload)` gives the reason
    `"invalid monitor_live payload"`.
  - **`readMonitorFeed(provider, machine, now)`** for `grok`/`antigravity`:
    - `machine === LOCAL_MACHINE_ID`: unchanged.
    - Another machine: build `localFeed(provider, ageRemoteSource(payload[provider], received_at, now), machine)`
      from that machine's stored snapshot. If there is no snapshot, or the
      provider's source is null, return `emptyFeed(provider, "missing")`.
    - `machine` undefined: merge the local feed with every remote machine's feed.
      - Concatenate agents and sessions.
      - Sort events by timestamp descending and keep the first 100.
      - `eventCount` is the sum, and `lastSeenAt` is the maximum.
      - `state` is `"ready"` if any feed is ready; otherwise `"error"` if any is an
        error; otherwise `"missing"`.
  - The `"local-only"` state is no longer returned. Leave it in the type.

- [ ] **Step 4: Run the tests.** Same command; expect PASS. Then the full suite,
  `tsc` and lint, all green.

- [ ] **Step 5: Hand back to the controller to commit** with the message
  `feat(monitor): hub stores and ages collectors' Grok/Antigravity live calls`.

---

### Task 3: Outbox reads a stream subset, and keyset indexes

**Files:**
- Modify: `src/lib/sync/outbox.ts`
- Modify: `src/lib/db.ts` (in the migration block that adds `sync_seq`, ~line 204)
- Test: `src/lib/sync/__tests__/outbox.test.ts`

**Interfaces:**
- Produces:
  - `ALL_SYNC_STREAMS: readonly SyncStream[] = ["sessions", "agents", "events", "token_usage", "daily_usage"]`
  - `MONITOR_STREAMS: readonly SyncStream[] = ["sessions", "agents", "events"]`
  - `readOutboxPage(limit = MAX_BATCH_SIZE, streams: readonly SyncStream[] = ALL_SYNC_STREAMS): OutboxPage`
    - Streams that are not listed are not queried. Their `batch` arrays are empty,
      and `next` has no cursor for them.
    - `more` considers only the listed streams.
  - `commitOutboxPage(page)`: unchanged. It already commits only the cursors present
    in `next`.

- [ ] **Step 1: Write failing tests** in `outbox.test.ts`:

```ts
it("reads only the Monitor streams when asked, and leaves other cursors alone", () => {
  // seed: one local session, agent, event, token_usage row and daily_usage row
  const page = outbox.readOutboxPage(500, outbox.MONITOR_STREAMS);
  expect(page.batch.sessions).toHaveLength(1);
  expect(page.batch.agents).toHaveLength(1);
  expect(page.batch.events).toHaveLength(1);
  expect(page.batch.token_usage).toEqual([]);
  expect(page.batch.daily_usage).toEqual([]);
  expect(Object.keys(page.next).sort()).toEqual(["agents", "events", "sessions"]);
  outbox.commitOutboxPage(page);
  expect(db.getSyncCursor("token_usage")).toEqual({ seq: -1, rowid: 0 });
  const full = outbox.readOutboxPage(500);
  expect(full.batch.token_usage).toHaveLength(1);
  expect(full.batch.sessions).toEqual([]);
});
it("keeps the Grok hook-session exclusion for a Monitor-only page", () => { /* mirror the existing exclusion test with MONITOR_STREAMS */ });
it("indexes the keyset columns", () => {
  const names = db.getDb().prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r: any) => r.name);
  expect(names).toEqual(expect.arrayContaining(["idx_sessions_sync", "idx_agents_sync", "idx_token_usage_sync", "idx_daily_usage_sync"]));
});
```

Use the file's existing seed helpers.

- [ ] **Step 2: Run them and confirm they fail.**
  `npx vitest run src/lib/sync/__tests__/outbox.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.**
  - Add the `streams` parameter, guarding each stream's query with
    `streams.includes(...)`.
  - In the `sync_seq` migration loop, add
    `CREATE INDEX IF NOT EXISTS idx_${table}_sync ON ${table}(machine_id, sync_seq, rowid)`
    for each of the four tables. That keeps the 2 s live reads from scanning whole
    tables.

- [ ] **Step 4: Run the tests.** Same command, then the full suite, `tsc` and lint,
  all green.

- [ ] **Step 5: Hand back to the controller to commit** with the message
  `feat(sync): outbox pages for a subset of streams; index the sync keysets`.

---

### Task 4: Collector change detection and the `monitor_live` builder

**Files:**
- Create: `src/lib/sync/live-change.ts`
- Test: create `src/lib/sync/__tests__/live-change.test.ts`

**Interfaces:**
- Consumes:
  - `MONITOR_LIVE_MAX_CALLS` and `MonitorLivePayload` (Task 2)
  - `readGrokLive(now)` from `@/lib/monitor/grok-live`
  - `readAntigravityLive(now)` from `@/lib/monitor/antigravity-live`
  - `fitSnapshot(kind, payload, now)` from `snapshots.ts`
- Produces:
  - `interface LocalChangeMarker { seq: number; eventId: number }`
  - `readLocalChangeMarker(): LocalChangeMarker`
    - `seq` is `SELECT seq FROM sync_counter WHERE id = 1`.
    - `eventId` is `SELECT COALESCE(MAX(id), 0) FROM agent_events`. That is an O(1)
      rowid read; on a collector every row is local.
  - `sameMarker(a: LocalChangeMarker | null, b: LocalChangeMarker): boolean`
  - `buildMonitorLive(now: number): { snapshot: SyncSnapshot | null; warning: string | null }`
    - Reads both sources. A reader that throws gives `null` for that source and a
      warning of the form `"<provider> live calls are unreadable"`.
    - Each source's calls are sorted newest first and capped at 300.
    - Uses `fitSnapshot("monitor_live", payload, now)`.
  - `MONITOR_LIVE_KEEPALIVE_MS = 60_000`
  - `class MonitorLiveTracker { due(payload: MonitorLivePayload, now: number): boolean; acked(payload: MonitorLivePayload, now: number): void }`

- [ ] **Step 1: Write failing tests** in `live-change.test.ts`:
  - Use a temp `LLM_DATA_DIR` and `vi.mock` the two live readers, as
    `current.test.ts` does.
  - Define `payload(...)` as a helper that builds a `MonitorLivePayload` from calls.

```ts
it("moves the marker on a local row change and on a new event", () => {
  const a = readLocalChangeMarker();
  createSession({ id: "s", project: "p", status: "active", cwd: "", entrypoint: "cli", started_at: 1, ended_at: null, metadata: null }, "anthropic");
  const b = readLocalChangeMarker();
  expect(sameMarker(a, b)).toBe(false);
  createEvent({ session_id: "s", agent_id: "a", event_type: "tool_call", timestamp: 2, summary: null, content: null, tool_name: "Read", files_affected: null }, "anthropic");
  expect(readLocalChangeMarker().eventId).toBeGreaterThan(b.eventId);
  expect(sameMarker(null, b)).toBe(false);
});
it("caps each source at 300 newest calls and warns on an unreadable reader", () => {
  grok.mockReturnValue({ state: "ready", calls: Array.from({ length: 350 }, (_, i) => ({ id: `g${i}`, sessionId: "s", model: null, kind: "completed", at: i })) });
  ag.mockImplementation(() => { throw new Error("boom"); });
  const { snapshot, warning } = buildMonitorLive(1000);
  const p = snapshot!.payload as MonitorLivePayload;
  expect(p.grok!.calls).toHaveLength(300);
  expect(p.grok!.calls[0].id).toBe("g349");
  expect(p.antigravity).toBeNull();
  expect(warning).toBe("antigravity live calls are unreadable");
});
it("is due on new calls, pending changes and state changes, never on expiry alone", () => {
  const t = new MonitorLiveTracker();
  const two = payload([{ id: "a", kind: "completed" }, { id: "b", kind: "completed" }]);
  expect(t.due(two, 0)).toBe(true);
  t.acked(two, 0);
  expect(t.due(two, 1000)).toBe(false);
  expect(t.due(payload([{ id: "b", kind: "completed" }]), 1000)).toBe(false);       // "a" aged out → silent
  expect(t.due(payload([{ id: "b", kind: "completed" }, { id: "c", kind: "tool_call" }]), 1000)).toBe(true); // new call
  expect(t.due({ ...two, grok: { ...two.grok!, state: "error" } }, 1000)).toBe(true);                       // state change
});
it("keeps a pending call alive every 60 s and notices when it resolves", () => {
  const t = new MonitorLiveTracker();
  const pending = payload([{ id: "p", kind: "started" }]);
  t.acked(pending, 0);
  expect(t.due(pending, 59_999)).toBe(false);
  expect(t.due(pending, 60_000)).toBe(true);
  expect(t.due(payload([]), 1000)).toBe(true);   // pending set changed (resolved or expired)
});
```

The "a aged out" assertion pins Review Focus #4.

- [ ] **Step 2: Run them and confirm they fail.**
  `npx vitest run src/lib/sync/__tests__/live-change.test.ts`. Expected: FAIL
  (module not found).

- [ ] **Step 3: Implement** `live-change.ts`.
  - The tracker remembers, per source:
    - the acked call-id set;
    - the acked pending-id set (calls with `kind: "started"`);
    - the acked `state` (or `null` for an absent source);
    - the time of the last ack.
  - `due` returns true if any of these hold:
    - nothing has been acked yet;
    - any current call id is not in the acked id set;
    - the pending-id set differs from the acked one;
    - a state differs;
    - some pending call exists and `now − lastAck ≥ 60_000`.

- [ ] **Step 4: Run the tests.** Same command, then the full suite, `tsc` and lint,
  all green.

- [ ] **Step 5: Hand back to the controller to commit** with the message
  `feat(sync): detect local Monitor changes and build the monitor_live snapshot`.

---

### Task 5: Forwarder live loop, status, collector Settings and docs

**Files:**
- Modify: `src/lib/sync/forwarder.ts`
- Modify: `src/types/index.ts` (`CollectorStatus`)
- Modify: `src/components/settings/CollectorSync.tsx` (collector view)
- Modify: `docs/guide.md` (the "Collector mode" section, ~line 191)
- Test: `src/lib/sync/__tests__/forwarder.test.ts`, `src/components/settings/__tests__/collector-sync.test.ts`

**Interfaces:**
- Consumes:
  - `readOutboxPage(limit, MONITOR_STREAMS)` and `commitOutboxPage` (Task 3)
  - `readLocalChangeMarker`, `sameMarker`, `buildMonitorLive` and
    `MonitorLiveTracker` (Task 4)
  - `getLiveMonitorEnabled` and `setLiveMonitorEnabled("collector_live_monitor_enabled", …)` (Task 1)
  - `SyncResponse.config.live_monitor_enabled?` (Task 1)
- Produces:
  - `CollectorStatus` adds `live_enabled: boolean`, `last_live_at: number | null`
    and `live_requests_total: number`.
  - `export function runLiveTick(): Promise<"sent" | "idle" | "skipped">`, exported
    for tests. It performs one tick's work.
  - `startForwarder` also arms the live loop, which calls `runLiveTick` every
    2000 ms through the injected `setTimer`.
  - `runSync` keeps its signature.

- [ ] **Step 1: Write failing tests** in `forwarder.test.ts`:
  - Reuse the existing `fakeTimers`, `ok()` and `settle()` helpers.
  - Extend `ok()` to take an optional `live` flag that sets
    `config.live_monitor_enabled` when it is not `undefined`.
  - Seed local rows with `db.createSession` / `db.createEvent`.
  - Mock the live readers so they return `{ state: "missing", calls: [] }` unless a
    test overrides them.

```ts
it("sends only Monitor streams on a live tick, without touching the schedule", async () => {
  // start, let the startup sync finish (fetch → ok()), note next_sync_at
  // then create a local session + event, call runLiveTick()
  // expect exactly one more fetch whose JSON body has sessions+events, no token_usage/daily_usage keys with rows,
  // no snapshots other than optional monitor_live; next_sync_at unchanged; live_requests_total === 1; last_live_at set
});
it("makes no request when a tick finds nothing to send", async () => {
  // after startup, runLiveTick() twice with no new rows → fetch count unchanged, result "idle"
  // then add only a token_usage row (moves sync_counter) → runLiveTick() → still no fetch
});
it("does not send again after calls merely age out", async () => { /* Review Focus #4: readers drop a completed call; tick → no fetch */ });
it("runs a scheduled sync after an in-flight live flush instead of sharing it", async () => {
  // make the live fetch hang on a deferred promise; fire the scheduled timer job; resolve the live fetch
  // expect a second fetch (the full sync) to follow, and next_sync_at to be rescheduled by it
});
it("backs off on a failed live flush and stays quiet until a retry succeeds", async () => {
  // live fetch rejects → state "backoff"; new local rows + runLiveTick() → "skipped", no fetch
});
it("halts on 401 from a live flush", async () => { /* state "halted", last_error "hub rejected the ingest token" */ });
it("follows the hub switch and keeps it when an older hub omits it", async () => {
  // response ok(10, [], false) → live_enabled false, getLiveMonitorEnabled("collector_live_monitor_enabled") false, runLiveTick() → "skipped"
  // a later response ok(10) with no flag (scheduled sync) → still false
});
it("never logs the ingest token on a live failure", async () => { /* reject with an error containing the token; console.warn output contains [REDACTED] and not the token */ });
```

The comments state each test's assertions. The implementer writes them out with the
helpers.

In `collector-sync.test.ts`, the collector view renders "Live Monitor", "on"/"off",
"Last live update" and the request count.

- [ ] **Step 2: Run them and confirm they fail.**
  `npx vitest run src/lib/sync/__tests__/forwarder.test.ts src/components/settings/__tests__/collector-sync.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement.**
  - **Request handling:** factor the request/response handling of `send()` into one
    helper that both paths use. The helper covers the POST, 401/403, 413, the JSON
    shape, `validResponse`, applying config, and logging rejections. Applying config
    sets the interval and the live flag; a missing live flag keeps the previous
    value.
  - **Live state:** add `liveTimer`, `liveTicks`, `lastMarker`, `liveTracker`,
    `inFlightKind: "full" | "live" | null`.
  - **`runLiveTick()`** returns `"skipped"` when any of these hold:
    - not started;
    - not in collector mode;
    - live is disabled;
    - the state is `halted` or `backoff`;
    - something is in flight.

    Otherwise:
    1. Read the marker.
    2. On even ticks, build `monitor_live` and check `liveTracker.due`.
    3. If the marker is unchanged and nothing is due, return `"idle"`.
    4. Otherwise run the live flush under the in-flight lock (`inFlightKind = "live"`).
       - Remember the marker read **before** reading pages.
       - Loop `readOutboxPage(pageLimit, MONITOR_STREAMS)`. Attach `monitor_live`
         only to the first request.
       - If a page has no rows and there is no snapshot, stop without a request.
       - Each request increments `live_requests_total`.
       - On success: commit the page; ack the tracker with the payload; set
         `lastMarker` and `last_live_at`.
       - Do not call `schedule()` or `cancelTimer()`, and do not change `state`.
  - **`runSync`:** if `inFlightKind === "live"`, chain the run after the live
    promise rather than returning it.
  - **Snapshot warnings:** surface `buildMonitorLive` warnings in
    `snapshot_warnings`, de-duplicated.
  - **Collector view of `CollectorSync`:** add the rows "Live Monitor" (on/off),
    "Last live update" (`localTime(last_live_at)`) and "Live requests"
    (`live_requests_total`).
  - **`docs/guide.md`, Collector mode section:** add one paragraph. While agents are
    working, a collector sends Monitor activity within seconds; while idle it sends
    nothing. The hub's Settings switch "Live Monitor from other machines" turns this
    on or off for every collector. Analytics still arrive on the scheduled sync.

- [ ] **Step 4: Run the tests.** Same command, then the full suite, `tsc` and lint,
  all green.

- [ ] **Step 5: Hand back to the controller to commit** with the message
  `feat(sync): collectors relay Monitor activity to the hub within seconds`.

---

## After the tasks (controller): deploy and verify

Not implementer work. The controller runs these, with remote Codex ops agents through
Herdr for the two Mac minis.

1. **Push and open the pull request.** Push `feat/live-monitor-relay` and open a PR
   against `main`.
2. **Rebuild all three Macs on the feature branch**, using each Mac's `.env`
   `COMPOSE_FILE`:
   - MacBook: locally.
   - Auriga: an `hc` ops agent.
   - Hub: through `hc`. Fetch with
     `GIT_TERMINAL_PROMPT=0 git -c credential.helper= fetch`, then
     `docker build -t llm-usage-tracker .` and `docker compose up -d --no-build`.
3. **Verify** against the spec's definition of done:
   - Claude Code latency is within 6 s, measured by polling the hub's
     `/api/monitor/current?machine=henrymacbook-pro` every 0.5 s.
   - Codex on Auriga shows up within 10 s.
   - Grok and Antigravity remote feeds appear.
   - Idle: `live_requests_total` stays flat for 2 minutes.
   - Offline: a stopped collector's pending agent stops showing as working within
     150 s.
   - Switch off, then on.
4. **Report back** with the PR link and the measurements. Merge only on request.
