# Multi-machine telemetry: forward each tracker to the hub

Date: 2026-11-30 · Status: draft for approval

## Intent

Henry works across three Macs: **Henry's Mac mini** (always on), **Auriga Mac mini**
and **Henry's MacBook Pro**. Today each one only knows its own AI activity. They want
**one web address on Henry's Mac mini's tailnet** that shows the combined, detailed
analytics of all three, so he can watch everything from wherever he is.

Quota ("usage data") is already right everywhere. All three machines are signed in to
the same Claude and Codex accounts (verified 2026-11-30 by comparing hashed account and
org ids), and quota is per account, so the hub's own Dashboard cards already show the
true limits. What has to travel is the **detailed telemetry** behind Monitor and
Analytics.

## Machines (verified 2026-11-30)

| Machine | Tailnet | Role | Today |
|---|---|---|---|
| Henry's Mac mini | `henrys-mac-mini` / `100.118.168.99` | **Hub** | Tracker container up at `:3789`, repo `~/Documents/Github/ninedter/llm-usage-tracker` at old commit `c686042` (pre-0.2.0). Mounts `~/.claude/projects` and `~/.codex`. No `INGEST_TOKEN`. No Claude Code hooks installed. Has `~/.grok/sessions` (8), no Antigravity. |
| Auriga Mac mini | `auriga-macminimac-mini` / `100.89.155.13`, user `auriga-macmini` | Collector | Docker + Node 25 installed, **no tracker, no repo, no hooks**. Has `~/.claude/projects` (2), `~/.codex`, `~/.grok/sessions` (3), Antigravity app (collector never run). |
| Henry's MacBook Pro | `henrymacbook-pro` / `100.76.22.44` | Collector | Tracker container up at `:3789` on current `main` with local-watchers + antigravity + grok-live overlays and a `.docker-data/runtime-preserved.compose.json` overlay. Hooks installed and posting to `:3789`. Months of history (105 Claude projects). |

Both minis are reachable over SSH and as Herdr machines (`henrys-mac-mini`, `auriga-macmini`).

## Goals

1. The hub shows, per machine and in total, everything Monitor and Analytics use:
   - Claude Code sessions, agents and tool events (from hooks)
   - Claude per-model token totals (from `~/.claude/projects` transcripts)
   - Codex sessions, events and tokens (from `~/.codex` rollouts)
   - Grok Build sessions (from `~/.grok/sessions`)
   - Antigravity analytics (from the host collector's `analytics.json` and friends)
2. **Backfill**: everything a collector's own DB holds reaches the hub on the first
   run — its raw rows plus its `daily_usage` history. On a fresh collector (Auriga) that
   is the watchers' default 90-day backfill from transcript and rollout files. Older
   files the collector never ingested are out of scope.
3. **Scheduled, light on the tailnet** (Henry, 2026-11-30: "every 5 seconds … might
   require some monitoring … a scheduled sync of every 10 mins … or give the option to
   adjust the time in settings"):
   - Each collector syncs **every 10 minutes by default**. The interval can be changed
     in the **hub's Settings** to 1, 5, 10, 15, 30 or 60 minutes.
   - The hub returns the interval in every sync response, so each collector picks up
     a change at its next sync.
   - A sync sends only what changed since the last one, and drains any backlog in
     back-to-back pages within that one run.
   - A collector also syncs once at startup, and immediately when **Sync now** is
     pressed in its own Settings.
   - Remote activity therefore appears on the hub up to one interval late.
4. **Durable and idempotent**: a hub or tailnet outage loses nothing that is still in
   the collector's DB when it reconnects; resending is safe and never double-counts.
   A collector's opt-in retention purge never deletes rows the forwarder hasn't shipped
   yet. A manual "Clear all" on a collector, and Antigravity's own latest-100 window,
   are accepted limits.
5. The machine filter on Monitor and Analytics lists all three machines by readable
   name; **All** is the combined total.
6. Final deliverable: one address, `http://henrys-mac-mini:3789` (fallback
   `http://100.118.168.99:3789`), showing the totals.

## Non-goals

- Per-machine or multi-account quota cards (same accounts everywhere).
- A login layer for the UI. The tailnet stays the security boundary, as documented.
- Syncing deletes or purges. A collector's retention or "Clear all" never removes hub rows.
- Windows, Postgres, multiple hubs.
- Replacing `edge/`. It stays for machines without Docker (e.g. `grok-bot-box`).

## Anti-goals (failure even if it "works")

- **Double counting.** A machine's data must reach the hub through exactly one path. The
  hub keeps watching only its own host (as `local`). Remote data arrives only via sync
  under its own `machine_id`. No remote directory is ever mounted into the hub.
- **Slower Claude Code.** Hooks keep posting to the *local* container on `:3789`, exactly
  as today; the forwarder runs inside the container, off the hook path.
- **A bind-mounted SQLite DB.** The named-volume rule in CLAUDE.md stands on every machine.
- **Leaking the ingest token** into git, logs, shell history, `hc` transcripts or chat.
- **Leaking content.** Snapshots must not carry what the local readers deliberately drop
  (Antigravity prompts/titles/paths, Grok transcript text).

## Approaches considered

**A. Collector mode in the tracker container (chosen).** Every machine runs the same
tracker image. A collector additionally runs a forwarder that copies its local rows and
file-derived summaries to the hub. All parsing stays in one codebase, so the hub's
numbers for a machine are exactly what that machine computes for itself, and the
MacBook's existing history backfills for free. Cost: Docker on every machine (all three
have it) and a new hub endpoint that accepts rows and snapshots, not just events.

**B. Extend the zero-dependency `edge/` shipper with its own readers.** Lighter (no
Docker) but re-implements transcript, rollout, Grok and Antigravity parsing in a second
program that would drift from the app's numbers. Rejected.

**C. Hub pulls remote files (SSHFS/SMB mounts).** The project already moved away from
mounting remote `~/.claude` / `~/.codex`; flaky and a double-count risk. Rejected.

Henry picked A on 2026-11-30 ("update or install the application dockers").

## Design

### 1. Collector mode (env-driven)

A tracker becomes a collector when `HUB_URL` is set. New env vars, read at runtime
(not `NEXT_PUBLIC_*`), loaded from `.env.local` via `env_file`:

| Var | Meaning |
|---|---|
| `HUB_URL` | Hub base URL, e.g. `http://henrys-mac-mini:3789`. Unset = not a collector (hub and single-machine installs unchanged). |
| `INGEST_TOKEN` | Same shared token as the hub. On the hub it guards ingest; on a collector it authenticates the forwarder. |
| `MACHINE_ID` | Stable id: `auriga-macmini`, `henrymacbook-pro`. Same charset/length rule as ingest. Required in collector mode. |
| `MACHINE_LABEL` | Display name: "Auriga Mac mini", "Henry's MacBook Pro". |
| `LOCAL_MACHINE_LABEL` | Hub only: display label for its own `local` rows ("Henry's Mac mini"), so the filter doesn't say "local". |

The forwarder starts from `src/instrumentation.ts` next to the existing watchers. The
collector's own UI keeps working against its local DB.

### 2. What the forwarder ships

The collector's local rows all have `machine_id = 'local'`. The forwarder ships them
**as rows**, and the hub stores them under the collector's `MACHINE_ID`. Row
replication, not event replay: Codex and transcript-only Claude sessions are written by
the watchers directly, not through `processMonitorEvent`, so replaying events would not
reproduce the same sessions/agents/token state on the hub.

| Stream | Change marker on the collector | Hub write |
|---|---|---|
| `sessions` | `updated_at` | upsert by `(machine_id, id)` |
| `agents` | **new `updated_at` column** (migration; set in `createAgent`/`updateAgent`/`ensureAgent`/`completeSessionAgents`/archive paths). Backfilled to `COALESCE(ended_at, started_at)` | upsert by `(machine_id, id)`; parents before children |
| `agent_events` | `id` (AUTOINCREMENT, never reused) | insert; dedupe on `(machine_id, source_id)` using the collector's `source_id`, or `row:<id>` when it has none |
| `token_usage` | `updated_at` | REPLACE by `(machine_id, session_id, model)` |
| `daily_usage` | no marker; small table — ship rows with `date` ≥ cursor date − 1 day (all rows on backfill) | REPLACE by `(machine_id, date, model, project)`. Carries history whose raw rows the collector has already purged. The hub's own per-machine rollup then recomputes recent days from the synced raw rows, which match the collector's. |

Cursors (high-water marks per stream) live in the collector's `app_settings` and advance
**only after a 2xx** from the hub. Timestamp streams re-send a short overlap (rows with
marker ≥ cursor − 60 s) because upserts are idempotent and clocks/ties are messy; the
events stream is strictly `id > cursor`. Backfill is the same loop starting from
cursor 0, paged at ≤ 500 rows per stream per request until caught up.

### 3. File-derived sources: snapshots

Grok Build sessions and Antigravity analytics are read from host files at request time
and never enter the DB. The collector ships them as **snapshots**: the output of the
same readers its own Analytics uses (`src/lib/analytics/grok-sessions.ts`,
`src/lib/providers/antigravity-analytics.ts` and the Antigravity session source), already
normalized and content-free. One snapshot per `(machine_id, kind)`; the hub keeps only
the latest (new table `machine_snapshots(machine_id, kind, generated_at, payload,
received_at)`). Kinds: `grok_sessions` and `antigravity` (analytics plus invocations).
A snapshot goes with a sync when its content changed, or at least once an hour.

Grok and Antigravity *live* call feeds (the Monitor's rolling 5-minute window) are not
forwarded. With a scheduled sync they would always be stale. Remote Claude Code and
Codex events do reach the hub's Monitor, as synced rows.

On the hub, every consumer that today hard-codes Grok/Antigravity as hub-local
(`session-analysis.ts` skips them for any non-`local` machine; `antigravity-session-source.ts`
returns empty for other machines; `provider-activity.ts` is "hub-wide, no machine axis")
is extended to merge local files **plus** stored snapshots, tagging each row with its
machine and honouring `?machine=`.

### 4. Hub endpoint

`POST /api/ingest/v1/sync`, same bearer auth, same 503-when-no-token rule, same
validation style as `/api/ingest/v1`:

```json
{
  "machine_id": "auriga-macmini",
  "label": "Auriga Mac mini",
  "sessions": [], "agents": [], "events": [], "token_usage": [],
  "snapshots": [{ "kind": "grok_sessions", "generated_at": "…", "payload": {} }]
}
```

Whole request in one transaction; validated in full before any write; per-stream caps
of 500 rows; payload size cap for snapshots. Response reports accepted/duplicate counts
per stream, plus `config: { sync_interval_minutes }` from the hub's Settings. `machine_id = 'local'` is rejected (that id belongs to the hub's host).
After commit, the hub broadcasts new events on the existing SSE stream so Monitor shows
remote activity live, and updates `last_seen_at`/label for the machine.

`/api/ingest/v1` (edge shipper) is unchanged.

### 5. Reliability and visibility

- Schedule: every `sync_interval_minutes` (default 10). Persist the last value the
  hub sent, so a restart keeps it. On network/5xx/503, retry with backoff from 30 s,
  doubling, capped at the interval, ±20 % jitter. On 401/403 stop and surface "hub
  rejected the token".
- Bad rows: the hub validates per row and accepts the valid ones, returning each
  rejected row's stream, key and reason. The forwarder advances past them (a row the
  hub can't represent would never be accepted, and holding the cursor would block
  every later row) but logs them and counts them in its Settings status, so nothing
  is dropped silently. A malformed request as a whole is still a 400 and is retried
  with backoff, not skipped.
- Retention guard: a collector's retention purge only deletes rows below the
  forwarder's shipped cursors.
- Token only ever in the `Authorization` header; never logged.
- Collector Settings: status (hub URL, last sync, next sync, last error, rejected
  rows), the interval in effect ("set on the hub"), and a **Sync now** button.
- Hub Settings: a **Collector sync** card with the interval picker, and each machine's
  last sync time.

### 6. Hub's own host

The hub stays `local` and keeps watching its own `~/.claude/projects`, `~/.codex` and
`~/.grok/sessions` (local-watchers + grok-live overlays). Claude Code hooks are installed
on the hub (pointing at its own `:3789`) so its Claude Code activity is live too.

## Rollout

Order matters: the hub must accept sync before collectors forward.

1. **Code** (MacBook repo), on a feature branch with tests. Push the branch and open a PR.
   Machines deploy from that branch; Henry merges the PR when satisfied.
2. **Hub (Henry's Mac mini)** — a Codex agent on that machine via Herdr:
   export a DB snapshot first (`npm run db:export` or equivalent) as a backup; check out
   the branch; add `INGEST_TOKEN` (generated there, `openssl rand -hex 32`),
   `LOCAL_MACHINE_LABEL`, and `TZ` to `.env.local` without disturbing `ENCRYPTION_KEY`;
   rebuild with `docker-compose.yml` + `docker-compose.local-watchers.yml` +
   `docker-compose.grok-live.yml`; install Claude Code hooks to `:3789`; verify `/api/live`,
   sync returns 401 without the token, and `/api/machines`.
3. **Token hand-off**: copied hub → collectors' `.env.local` over hc/SSH without echoing it.
4. **Auriga Mac mini** — a second Codex agent via Herdr: clone the repo at the branch;
   new `.env.local` (fresh `ENCRYPTION_KEY`, token, `HUB_URL`, `MACHINE_ID`,
   `MACHINE_LABEL`, `TZ`); run the Antigravity collector once and set it to run on a
   schedule per `integrations/antigravity/README.md`; bring the tracker up with
   local-watchers + grok-live + antigravity overlays; install hooks to its own `:3789`;
   verify its rows appear on the hub under `auriga-macmini`.
5. **MacBook** (orchestrator, locally): add the collector vars to the existing
   `.env.local`; rebuild with the exact overlays it runs today; watch backfill drain.
6. **Acceptance** from the MacBook browser at `http://henrys-mac-mini:3789`: machine
   filter shows three named machines; All totals ≈ sum of the three; per-machine numbers
   match each collector's own UI for the same range; a Claude Code tool call on Auriga
   followed by **Sync now** there appears in hub Monitor right away; changing the
   interval on the hub is reflected in each collector's Settings after its next sync;
   stopping the hub container for a minute and restarting loses nothing.

## Decided by Henry

- Hub is Henry's Mac mini; collectors are Auriga Mac mini and Henry's MacBook Pro.
- Approach A: the tracker container runs on every machine.
- Ship the detailed analytics telemetry; quota is already synced by account.
- Codex agents (via Herdr) do the per-machine work on the two minis; the hub's Docker
  gets rebuilt with the updated app.
- End state: one tailnet address on Henry's Mac mini.

## My calls (correct any)

- Row replication + hub-side `daily_usage` re-roll, instead of event replay.
- A trigger-maintained `sync_seq` change sequence on sessions, agents, token_usage and
  daily_usage as the change marker. This replaces the earlier `agents.updated_at` plus
  60 s overlap idea, and the plan explains why.
- Snapshots for Grok Build and Antigravity, latest-only per machine.
- Deploy from the feature branch; Henry merges the PR.
- Install Claude Code hooks on the hub and Auriga (they have none today).
- Hub keeps `local` as its own id, with a display label.
- Backfill covers what each collector's DB holds (raw rows + `daily_usage`), not
  files it never ingested.
- The sync interval is set once on the hub and pushed to collectors in the sync
  response, rather than set separately on each machine. Presets are 1/5/10/15/30/60
  minutes.
- A **Sync now** button on each collector.
- Remote Grok/Antigravity live feeds are not forwarded; their analytics are.
- Rows the hub rejects are skipped but logged and counted, never silently dropped;
  retention never purges unshipped rows.

## Left to the builder

Exact module layout, batch/loop tuning within the bounds above, the precise list of
snapshot kinds and their consumers, test structure, and the Settings status wording.
