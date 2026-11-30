# Live Monitor relay: collectors push agent activity to the hub within seconds

Date: 2026-11-30 · Status: draft for approval · Builds on
[`2026-11-30-multi-machine-telemetry-design.md`](2026-11-30-multi-machine-telemetry-design.md)

## Intent

Henry watches all three Macs from the hub's web console, http://henrys-mac-mini:3789.
In his words: **"I want to see agents working live, within seconds."** The hub's
Monitor tab should show agents on Henry's MacBook Pro and Auriga Mac mini working as
it happens: sessions starting, agents becoming working or idle, the current tool,
each tool call and result, and subagents.

The hub shows each machine's agents **exactly as that machine's own Monitor shows
them**. The Monitor's visibility rules stay as they are: the current feed lists
working and idle agents in active sessions. A finished agent leaves the live view
within seconds on the hub, as it does locally today. *(My call: the builder check
asked whether finished agents should stay visible. Changing that is a separate
Monitor feature, not part of the relay.)*

Today that data reaches the hub only with the scheduled sync, every 10 minutes by
default. Grok and Antigravity live activity never leaves the machine it runs on.

## How it works today

- **Collector forwarder** (`src/lib/sync/forwarder.ts`) runs one sync every
  `interval_minutes`, which the hub sets (default 10).
  - Each sync sends outbox pages (`readOutboxPage` in `src/lib/sync/outbox.ts`) of
    five streams (sessions, agents, events, token_usage, daily_usage), plus
    snapshots, to `POST /api/ingest/v1/sync`.
  - Cursors are kept per stream: `(sync_seq, rowid)` keysets for four streams,
    events by `id`. They are committed only after the hub answers successfully.
  - One run is in flight at a time (`state.inFlight`). After a failure, backoff
    starts at 30 s and is capped at the interval.
- **Local writes on a collector:**
  - Claude Code hooks call `POST /api/monitor/events` → `processMonitorEvent`
    immediately.
  - The Codex watcher polls rollouts every 4 s.
  - Every insert or update on sessions, agents, token_usage or daily_usage takes a
    new `sync_seq` from `sync_counter` (triggers). `agent_events` is append-only,
    ordered by `id`.
- **The hub's Monitor page** (`src/hooks/use-agent-monitor.ts`) polls
  `GET /api/monitor/current` every 4 s.
  - Claude (`anthropic`) and Codex (`openai`) come from the DB, either for all
    machines or for one.
  - Grok and Antigravity come from local files through `readGrokLive` /
    `readAntigravityLive` (`src/lib/monitor/*-live.ts`), which return raw
    `FrontierSource { state, calls[] }` limited to a 5-minute window.
    `readMonitorFeed` returns `state: "local-only"` for any other machine, and the
    All machines view shows only the hub's own.
- **What this means:** once rows reach the hub's DB, the page shows them within 4 s.
  The whole delay is the 10-minute sync, and Grok and Antigravity have no path to
  the hub at all.

## Goals

1. **Claude Code and Codex activity** on a collector shows on the hub's Monitor
   within seconds. This covers new sessions, agent status, the current tool, tool
   calls and results, and subagents.
   - Target for Claude Code: ≤ 6 s from the hook to the hub's page.
   - Target for Codex: ≤ 10 s, because its watcher polls every 4 s.
2. **Grok Build and Antigravity live activity** from each collector shows on the
   hub's Monitor, both per machine and in All machines. It uses the same 5-minute
   live window as on the machine itself.
3. **An idle collector sends nothing.** An active collector sends small batches,
   at most about one every 2 s. The only traffic while idle is the existing
   10-minute sync.
4. **Heavy data stays on the 10-minute schedule.** This covers token_usage,
   daily_usage, and the analytics and usage snapshots.
5. **It starts automatically** when a collector starts. Nothing needs setting up on
   any Mac beyond a rebuild, and no new environment variables are needed.
6. **A switch in the hub's Settings** turns live relay on or off for all collectors.
   It defaults to on, and collectors learn the value with each sync response, the
   same way they learn the interval. *(My call: Henry asked earlier for a way to
   keep bandwidth under control.)*

## Non-goals

- Sub-second latency.
- Any connection from the hub to a collector. The hub never calls a collector.
- Changing the 10-minute sync, the Analytics pages or the Monitor's layout.
- Relaying the hub's own activity, which is already local.

## Anti-goals (failures even if it "works")

- An idle collector making network requests on a timer.
- Live sends and the scheduled sync racing on the outbox cursors, so rows are skipped
  or cursors move backwards.
- A collector that goes offline leaving its agents shown as **working** on the hub
  indefinitely.
- A collector hammering an unreachable hub. Live sends must respect the existing
  backoff.

## Approaches

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| **A** | **The collector pushes on activity.** A 2 s local change check, then a small send through the existing sync endpoint | ~2–6 s latency. Reuses cursors, idempotency, auth and backoff. An idle machine sends nothing | **Picked by Henry, 2026-11-30** |
| B | The hub holds a live connection open to each collector and relays it | Sub-second latency, but collectors must accept inbound connections with auth, the hub must know every address, and a dropped connection loses events until the next 10-minute sync | Rejected |
| C | The browser connects to every Mac directly | Works only from devices that reach all three, and the hub keeps nothing | Dropped |
| D | Shorten the sync to 1 minute | Still not "within seconds", and sends data while idle | Dropped |

## Design (decided)

### 1. Change detection on the collector: the live tick

A local timer runs only in collector mode, only after `startForwarder`, and only
while live relay is enabled and the forwarder is not halted or in backoff.

- **Every 2 s:** read `sync_counter.seq` and the largest local `agent_events.id`.
  If either has changed since the last tick, run a live flush.
  - This is two indexed single-row reads, with no network.
  - A change that only touches token_usage or daily_usage also moves `seq`. The
    flush then finds no Monitor rows and sends nothing.
- **Every 4 s:** call `readGrokLive(now)` and `readAntigravityLive(now)`. Compare
  the result with the last `monitor_live` snapshot the hub acknowledged. Run a live
  flush only on new activity:
  - a call id the hub hasn't seen;
  - a change in the set of pending `started` calls, because one appeared or
    resolved;
  - a change in a source's `state`.

  Calls only dropping out of the reader's window do **not** trigger a send; the hub
  ages them out itself (§3). That keeps a collector silent once activity stops.
  *(My call, from the builder check.)*

### 2. The live flush

A live flush is a request to the existing `POST /api/ingest/v1/sync`.

- **What it carries:** only the **sessions, agents and events** streams, plus the
  `monitor_live` snapshot (§3) when it is due.
  - `readOutboxPage` gains a stream subset. The agent parent closure and the Grok
    hook-session exclusion apply exactly as today.
  - `commitOutboxPage` commits only the cursors of the streams that were read.
  - The flush loops while `more` is set, just as the scheduled sync does.
- **It shares the forwarder's single in-flight lock.**
  - If the scheduled sync is running, the tick skips; that run carries the same
    rows.
  - If a live flush is running when the scheduled sync fires, the scheduled sync
    waits for it.
- **It does not touch the scheduled timer.** `next_sync_at` and the 10-minute
  schedule are unchanged. Today's `send()` cancels and reschedules the timer, and
  the live path must not.
- **Failures:**
  - A network error, a 5xx or an invalid response enters the existing backoff
    (state `backoff`). Live ticks pause until a retry succeeds.
  - 401/403 halts, as today.
  - 413 halves the page, as today.
- **Status:** `CollectorStatus` gains `live_enabled`, `last_live_at` and
  `live_requests_total`. `live_requests_total` counts HTTP requests the live path
  made, so "idle sends nothing" can be checked. Settings shows them in the existing
  Collector sync section.
- **Hub side:** `applySyncBatch` already upserts rows and calls `touchMachineSync`.
  The hub's "last sync" for a machine therefore means *last contact*, which is
  acceptable. *(My call.)*

### 3. Grok and Antigravity live data: the `monitor_live` snapshot

- **New `SnapshotKind`:** `"monitor_live"`.
  - Payload: `{ grok: FrontierSource | null, antigravity: FrontierSource | null }`.
    These are the raw `FrontierSource` values from `readGrokLive` /
    `readAntigravityLive`, not built feeds.
  - Each `calls` array is capped at **300** entries, newest first.
- **When the collector sends it:**
  - on new activity, as defined in §1, or
  - every **60 s** while any source has a pending `kind: "started"` call. This is a
    keepalive, so the hub can tell a long-running call from a collector that went
    offline.

  The readers keep a pending call for up to 30 min (Grok) or 15 min (Antigravity),
  so a long call keeps its keepalive running for that long.
- **It never goes out with the scheduled sync** and is not subject to the hourly
  resend in `SnapshotTracker`. With live relay off it is not sent, because 10-minute
  delivery of a 5-minute window is useless.
- **The hub validates it** before storing it in `machine_snapshots` (latest per
  machine):
  - `state` is one of `ready`, `missing` or `error`.
  - Each call has a string `id` and `sessionId`, `model` is a string or null, and
    `kind` is from the `FrontierCall` enum.
  - `at` and the optional `startedAt` are finite and ≥ 0, and the optional `tool`
    is a string.
  - Strings are length-bounded.
  - An invalid payload is rejected as a whole and reported in `rejected`.
- **The hub builds feeds from it:** `readMonitorFeed("grok" | "antigravity", machine)`.
  - For a remote machine, the feed is built from that machine's stored source
    through the same logic as `localFeed`, stamped with that `machine_id`.
  - For All machines (`machine` undefined), the hub's own local feed is merged with
    every remote one:
    - events sorted newest first and capped at 100;
    - agents and sessions concatenated;
    - `eventCount` summed;
    - `lastSeenAt` is the maximum.
  - Event, agent and session ids must be unique across machines.
- **Staleness on the hub,** measured by the hub's clock:
  - **Pending `started` calls** are kept regardless of age, because the collector's
    reader already applied its 30/15-minute TTL. They count as working only while
    the snapshot's `received_at` is within **150 s**, which is 2.5× the keepalive.
    After that they are dropped, so an offline collector's agents stop showing as
    working.
  - **Every other call** is dropped once its `at` falls outside
    `[now − 5 min, now + 60 s]`. That is the same 5-minute window the readers use.
    The hub ages these calls out itself, because the collector does not send when
    calls only expire (§1).
  - A snapshot whose `received_at` is older than 5 min, with nothing still pending,
    yields `state: "missing"` for that machine.

### 4. The hub switch

- **Hub setting:** `live_monitor_enabled`, a boolean, default `true`. It is stored
  in the hub's settings table next to `sync_interval_minutes` and exposed through
  `GET/PUT /api/sync/settings`.
- **Sync response:** carries `config.live_monitor_enabled`. The collector persists
  it, as it does the interval (`collector_live_monitor_enabled`). If the field is
  missing, the collector keeps its previous value.
- **Settings UI:** the hub's Settings gets a toggle in the existing collector
  section: "Live Monitor from other machines".
- **When the switch changes:** collectors pick up the change on their next sync
  response. That is the next scheduled sync, or the next live flush if live is
  being turned off.

### 5. The Monitor page

No change. It already polls `/api/monitor/current` every 4 s. Remote rows and remote
Grok/Antigravity feeds show up through the existing per-machine and All machines
views.

## Constraints

- Outbox cursor semantics stay exactly as they are: a single writer, committed only
  after the hub's acknowledgement, and keyed by `(sync_seq, rowid)` and event `id`.
- The ingest limits stay: a 64 MiB request cap and at most 500 rows per stream.
- `INGEST_TOKEN` is never printed, logged or committed.
- The existing suite (707 tests), lint and typecheck stay green.
- Deploy to all three Macs, each with its own overlay set (see the memory/ops notes).
  - On the hub, run `docker build -t llm-usage-tracker .` and then
    `docker compose up -d --no-build` through Herdr (`hc`).
  - The Antigravity host collector and the quota LaunchAgents are unchanged.

## Verification (definition of done)

1. **Claude Code latency:** on the MacBook, run a Claude Code session that calls a
   few tools. The new events show up in the hub's
   `GET /api/monitor/current?machine=henrymacbook-pro` within **6 s** of each
   hook. Measure it with a script that polls the hub every 0.5 s and compares
   event timestamps.
2. **Codex:** a Codex turn on Auriga shows up on the hub within **10 s**.
3. **Grok and Antigravity:**
   - A Grok Build turn or an Antigravity invocation on a collector shows on the hub,
     both for that machine and in All machines, within 10 s.
   - It drops out of "working" once the turn completes.
4. **Idle:** with no agent activity on a collector for 2 minutes,
   `live_requests_total` does not increase.
5. **Offline:** stop a collector's container while one of its Antigravity
   invocations is pending. Within 150 s the hub stops showing that agent as working.
6. **Switch:** turning the hub's switch off stops live requests after the next
   sync. Turning it back on resumes them.

## Left to the builder

- Whether the live path lives in `forwarder.ts` or a new `src/lib/sync/live.ts`, and
  how the in-flight lock is shared.
- The id scheme that keeps remote Grok/Antigravity feed ids unique across machines.
- How the feed-building logic in `localFeed` is generalised to take a machine id.
- Test layout, using injected timers and fetch as the forwarder tests do today.
