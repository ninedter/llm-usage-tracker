# LLM Usage Tracker

Track Claude, OpenAI/Codex, Grok and Google Antigravity in one self-hosted Docker hub. Check account limits on the dashboard, follow current calls in Monitor, or compare recorded token and tool usage in Analytics. A VS Code-compatible extension brings the same hub into your editor.

![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=next.js&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![SQLite](https://img.shields.io/badge/SQLite-WAL-003B57?logo=sqlite&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-node22--slim-2496ED?logo=docker&logoColor=white)
[![CI](https://github.com/ninedter/llm-usage-tracker/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ninedter/llm-usage-tracker/actions/workflows/ci.yml)

---

## Table of Contents

- [Recent updates](#recent-updates)
- [What it does](#what-it-does)
- [The four pages](#the-four-pages)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [IDE integration and Antigravity](#ide-integration-and-antigravity)
- [Claude Code hook setup](#claude-code-hook-setup)
- [Claude token usage (transcripts)](#claude-token-usage-transcripts)
- [OpenAI / Codex tracking](#openai--codex-tracking)
- [Multi-machine hub](#multi-machine-hub)
- [Shipping from another machine (the edge)](#shipping-from-another-machine-the-edge)
- [API reference](#api-reference)
- [Data management & retention](#data-management--retention)
- [Performance](#performance)
- [Troubleshooting](#troubleshooting)
- [Project structure](#project-structure)
- [Development](#development)

---

## Recent updates

### 0.3.0 — November 30, 2026

| Where | What's new |
| --- | --- |
| Dashboard | Four product cards show each provider’s reported usage, remaining quota and reset times where available. Antigravity distinguishes the Gemini and third-party model pools. Grok shows its weekly window and any on-demand spend. |
| Monitor | A four-provider usage strip sits above current activity. Filter by provider to see Claude Code and Codex events, Grok Build turns and tools, or Antigravity model-call starts and completions. |
| Analytics | **Usage comparison** puts the four accounts side by side. **Session analysis** combines their records into one trend and shared session, tool and model tables. Each measurement identifies its coverage when a provider reports only part of the data. |
| Editor | Install the VSIX in VS Code or Antigravity IDE for a status bar, a usage sidebar and dashboard shortcuts. The extension reads the same hub as the web interface. |

Existing installations can rebuild the tracker with their usual Compose files. To collect the two additional local data sources, enable the relevant read-only mounts and host collectors. [Grok setup](#grok) · [Antigravity and editor setup](#ide-integration-and-antigravity)

**0.2.0 — November 17, 2026**

- **Grok card.** A third provider card shows Grok Bot's saved weekly usage and on-demand spend, read from Grok Bot's local cache. It shows the reading's age and hides the percentage once the saved weekly window has reset. Grok also appears in the Monitor strip and in Settings provider status. See [Grok](#grok).
- **Claude limit resets.** The Claude card lists available limit-reset tickets with their expiry; hover over a ticket for the provider's description.
- **Desktop shell removed.** The retired Electron app, its `electron:*` scripts and its build dependencies are gone. The tracker is the Docker container opened in a browser; use the browser's "install as app" on `http://localhost:3789` for a dock icon.

**October 31, 2026**

- **Claude Ultra display.** Set `CLAUDE_USAGE_WINDOW=weekly` to show weekly and model limits on the Dashboard and Monitor. Automatic mode hides empty session placeholders and keeps real five-hour windows. Weekly-only mode changes the display; upstream session metrics remain in the API.
- **Cloud session credits.** A separate section shows the promotional grant, amount remaining, percentage used and expiry in your local timezone. Expired and depleted grants are marked. These credits apply to cloud sessions and are separate from prepaid balance and monthly extra usage.
- **Credit fetching.** A saved claude.ai session key fills cloud credits when OAuth usage omits them. Optional credit fetch failures leave the main quota card working. The Monitor prioritizes available cloud credit over a zero prepaid balance.
- **Refresh and errors.** Manual Refresh bypasses the server cache. Failed cards retain their last good data with an error, and keep polling with bounded retries. Settings distinguishes missing credentials from expired sign-in.
- **Validation and dependencies.** CI runs lint, typecheck, both test suites and a production build. The production dependency tree includes the `source-map-js` 1.2.2 security patch; Next.js is on 16.4.6, which fixes the moderate advisory GHSA-mfr8-8qww-v76h; `npm audit --omit=dev` reports zero advisories at the November 17, 2026 check.

To use weekly-only display, add this setting to the existing `.env.local` (keep your encryption key and other settings):

```dotenv
CLAUDE_USAGE_WINDOW=weekly
```

Then rebuild using your existing Compose files. For a hub that also watches its host:

```bash
docker compose -f docker-compose.yml -f docker-compose.local-watchers.yml up -d --build
```

Omit the local-watchers overlay when separate edge agents already collect that machine's logs. Remove the setting or set `auto` to restore automatic window selection.

## What it does

**Quota monitoring.** Reads your real subscription usage straight from the providers: Claude's reported session and 7-day windows (with per-model breakdown, e.g. a scoped Fable/Opus limit) via your claude.ai session or Claude Code's OAuth token, and ChatGPT/Codex rate-limit windows via your Codex CLI login. No API keys are spent to do this — it reads the same usage endpoints the official apps use.

**Add-on credits.** Beyond the quota windows, the dashboard shows the money-like balances that kick in when a window runs out: Claude's prepaid credit balance and this month's extra usage, and Codex's credit balance. Cloud session promotional credits appear separately with their expiry.

**Agent activity tracking.** A tiny hook script forwards every Claude Code lifecycle event (all 7 hook types) to the tracker, and a built-in watcher tails Codex CLI rollout logs. Every session, agent, subagent, tool call, and touched file lands in a local SQLite database and streams live into the UI over SSE.

**Token accounting.** Claude transcript files supply per-model input, output and cache tokens. Codex rollout logs supply cumulative counters, Grok Build supplies session usage, and Antigravity CLI status lines supply observed token deltas. Session analysis combines compatible measurements over the selected period and identifies gaps in source coverage.

**Browser and editor access.** Open the hub URL in a browser, or install the VSIX for a status bar and usage panel in your editor. Both read the same hub.

**Private by construction.** Everything stays on your machine: a local SQLite file in a Docker named volume, AES-256-GCM-encrypted credentials, no telemetry.

## The four pages

### Dashboard — quota at a glance

Provider cards show Claude's applicable session window (hidden in weekly-only mode), 7-day window, and per-model scoped limits; OpenAI's 7-day window, per-feature limits, and available rate-limit resets; Grok Bot's saved weekly usage; and Antigravity's reported quota pools. Cards auto-refresh every 60 s; the Refresh button bypasses the 30 s server cache for upstream providers.

**Add-on credits.** Each card can show what happens beyond the included quota:

- **Claude — "Cloud session credits" section.** Included grant, remaining balance, usage percentage and expiry, read from the live provider response. Amounts are already in dollars; they are not converted from cents. A saved web session can fill missing cloud data when OAuth is used.
- **Claude — limit resets.** Shows available reset tickets and their expiry beside the quota windows; hover over a ticket for its provider description.
- **Claude — "Add-on credits" section.** The *prepaid balance*, plus *this month's extra usage*: spent, monthly cap, remaining and % used. It reads "no monthly cap" when uncapped and "Extra usage is off" when disabled, and an **Out of credits** pill appears when extra usage has hit its monthly spend limit (claude.ai's out-of-credits flag, or 100% of the cap) — it reflects the extra-usage cap, not the prepaid balance. The prepaid balance is only exposed by claude.ai, so it needs a claude.ai session key saved in Settings; extra usage works with Claude Code's OAuth token alone.
- **OpenAI — Codex credits.** Read from the `credits` field of the Codex usage endpoint: "N credits", "Unlimited", or "Credits available", with a **Depleted** pill when the workspace's credits are depleted or its overage limit is reached.
- **Monitor strip.** The same figures appear as a compact credit readout on each provider row (hidden on phones).

If an upstream call fails, the card shows the real error alongside the last good data instead of falling back to "configure credentials". Upstream requests time out after 10 s.

> These figures come from undocumented endpoints — the same ones the official Claude and Codex apps use — so they can change without notice.

### Monitor — live agent activity

A compact strip shows account usage for Claude, OpenAI, Grok and Antigravity. Below it, Agent Monitor shows each provider’s live status. Select a provider to filter Activity, Agents and Sessions together.

- **Activity** — the rolling event feed (tool calls, results, pauses, subagent spawns), color-coded by type
- **Agents** — working and idle agents, their current tool, elapsed time, recent events and files touched
- **Sessions** — active sessions with their agent and event counts

Claude Code and Codex report through the hub’s event stream. Grok Build supplies local turn and tool events from its session files. Antigravity supplies model-call starts and completions through its invocation hooks. The monitor checks file-backed sources every four seconds and keeps recent completions visible after a call ends. A provider waiting for its first event shows that status even when its account quota is available.

For Docker on a machine running Grok Build, add `-f docker-compose.grok-live.yml` to the existing Compose command. This mounts `~/.grok/sessions` read-only. Set `GROK_SESSIONS_DIR` to override the host directory. For Antigravity, enable the invocation hooks and include `-f docker-compose.antigravity.yml` to mount their output. Grok and Antigravity activity comes from the hub machine. Use Analytics for historical comparisons. [Antigravity hook setup](hooks/ANTIGRAVITY.md)

### Analytics — how you actually use AI

**Usage comparison** compares the four providers’ account limits and recorded activity. **Session analysis** combines Claude, OpenAI, Grok Build and Antigravity in one set of totals, one trend, and shared activity and model tables. The provider selector filters the whole view. Each session record carries its provider and record type. Antigravity supplies timed calls and conversation-day observations. Only measured session starts count toward the session total. Where coverage varies, totals identify the reporting providers and table cells show a dash for missing measurements.

The machine filter limits all tabs to the selected host. Grok Build and Antigravity report from the hub. Session analysis includes five tabs:

- **Insights** — combined token usage, reported session starts and tool calls, top model, and a trend coloured by provider. Active days and busiest day use observed tokens. Event-log insights expose the heatmap and projects for sources that record those details.
- **Sessions** — one sortable, paginated history of sessions, timed calls and conversation-day observations, each labelled by provider and record type.
- **Tools** — named calls, successful and failed results, and measured tool duration.
- **Files** — recorded file modifications and directories from Claude and OpenAI event logs.
- **Models** — one ranked table with model tokens, cache reads and writes, and reported call timing. The model selector filters the shared historical chart.

### Settings — credentials, display, data

- **Hub** — the hub URL edge machines post to (`NEXT_PUBLIC_HUB_URL`), read-only: it's read from the running container's environment, not from the browser, so what you see is what the hub is actually configured with.
- **Claude credentials** — Claude quota works with only Claude Code's OAuth token (read from the macOS Keychain, zero setup); the session key is optional. Paste a claude.ai session key and pick your organization to also see the **prepaid credit balance** (claude.ai is the only place that exposes it). Stored encrypted (AES-256-GCM) on disk.
- **Monitor display** — font-size ladder for the monitor panel with a live preview.
- **Data management** — database size and row counts, age-based purge with an exact preview of what would be deleted (daily cost summaries are preserved), optional automatic retention (runs about once a day), and a full wipe.

![Settings](docs/screenshots/settings.png)

## Architecture

The design principle: **one canonical database**. The Docker container is the always-on tracker and the only server; every client is a browser pointed at it.

```mermaid
flowchart TB
    subgraph capture [Capture]
        CC["Claude Code<br/>7 hook events"] -->|"hook script<br/>(1 python3 process/event)"| API
        CT["Claude Code transcripts<br/>~/.claude/projects"] -->|"token watcher<br/>(15s sweep, per-session recompute)"| API
        CX["Codex CLI<br/>~/.codex rollout logs"] -->|"built-in watcher<br/>(4s tail, 60s full scan)"| API
    end

    subgraph docker ["Docker container — canonical, always on (:3789)"]
        API["Next.js API routes"] --> DB[("SQLite (WAL)<br/>named volume llm-tracker-data")]
        API --> SSE["SSE broadcast"]
    end

    subgraph edges [Other machines]
        EDGE["Edge machine<br/>(its own watchers)"] -->|"POST /api/ingest/v1<br/>(bearer, over Tailscale)"| API
    end

    subgraph clients [Clients]
        BROWSER["Any browser<br/>http://henrys-mac-mini:3789"]
    end

    SSE --> BROWSER
    UP["claude.ai + api.anthropic.com<br/>chatgpt.com usage endpoints"] <-->|"30s shared TTL cache"| API
```

- **One server, many browsers.** The container serves the UI and the API on `:3789`; you open it in any browser on the tailnet. There is nothing to install per client, and no second database to reconcile.
- **Other machines are edges, not clients.** A second machine runs its own watchers and posts batches to `POST /api/ingest/v1` with its `machine_id`; it doesn't run its own UI or DB. The Monitor and Analytics pages then scope to All or to a single machine.
- **The SQLite DB lives in a Docker named volume** (`llm-tracker-data`) — never a macOS bind mount (see [Troubleshooting](#troubleshooting) for the WAL/mmap story). Use `npm run db:export` for a host-side snapshot.

**Database schema** (7 tables): `sessions`, `agents` (main agents + subagents, parent-linked), `agent_events` (every tool call/result/lifecycle event), `token_usage` (per-session per-model tokens + cost, both providers), `daily_usage` (rolled-up daily summaries that survive purges), `codex_ingest` (per-file cursors shared by the Codex and Claude-transcript watchers), `app_settings`.

## Quick start

### 1. The always-on tracker (Docker) — recommended first step

```bash
git clone https://github.com/ninedter/llm-usage-tracker.git
cd llm-usage-tracker

# Provide an encryption key for stored credentials (once)
echo "ENCRYPTION_KEY=$(openssl rand -hex 32)" > .env.local

docker compose up -d --build
open http://localhost:3789
```

That's the whole tracker: dashboard, monitor, analytics, settings, healthcheck (`docker ps` shows `(healthy)`), automatic restarts, and a stable `:3789` target for Claude Code hooks — capturing 24/7. Open it in a browser; there is nothing else to install.

Codex log ingestion and Claude transcript token ingestion read the *host's* `~/.codex` and `~/.claude/projects`, which the base compose file no longer mounts — in a multi-machine setup each machine watches its own logs and posts to the hub. To have this container also watch its own host (the single-machine setup), add the overlay:

```bash
docker compose -f docker-compose.yml -f docker-compose.local-watchers.yml up -d
```

### 2. Development

```bash
npm install
npm run dev            # Next.js dev server (UI + API) on :3000
npm test               # hub tests with Vitest
```

> `better-sqlite3` is deliberately built for system Node everywhere (tests, dev, Docker). If it ever complains about `NODE_MODULE_VERSION`, run `npm rebuild better-sqlite3`.

## Claude Code hook setup

The tracker captures Claude Code activity through its hooks system. One script handles all seven event types — it reads the hook payload from stdin, discovers every listening tracker instance (`:3789` hub → `:3000` dev server, plus a legacy port file if one is left over), and POSTs the normalized event. It runs as a **single `python3` process per event** (~80-100 ms), never blocks Claude Code (every failure path exits 0 fast, with hard wall-clock bounds even on DNS stalls), and needs no configuration.

Register it in `~/.claude/settings.json` (adjust the path to your checkout):

```json
{
  "hooks": {
    "PreToolUse":   [{ "matcher": "", "hooks": [{ "type": "command", "command": "CLAUDE_HOOK_TYPE=PreToolUse '/path/to/llm-usage-tracker/hooks/agent-monitor-hook.sh'" }] }],
    "PostToolUse":  [{ "matcher": "", "hooks": [{ "type": "command", "command": "CLAUDE_HOOK_TYPE=PostToolUse '/path/to/llm-usage-tracker/hooks/agent-monitor-hook.sh'" }] }],
    "Stop":         [{ "matcher": "", "hooks": [{ "type": "command", "command": "CLAUDE_HOOK_TYPE=Stop '/path/to/llm-usage-tracker/hooks/agent-monitor-hook.sh'" }] }],
    "SubagentStop": [{ "matcher": "", "hooks": [{ "type": "command", "command": "CLAUDE_HOOK_TYPE=SubagentStop '/path/to/llm-usage-tracker/hooks/agent-monitor-hook.sh'" }] }],
    "SessionStart": [{ "matcher": "", "hooks": [{ "type": "command", "command": "CLAUDE_HOOK_TYPE=SessionStart '/path/to/llm-usage-tracker/hooks/agent-monitor-hook.sh'" }] }],
    "SessionEnd":   [{ "matcher": "", "hooks": [{ "type": "command", "command": "CLAUDE_HOOK_TYPE=SessionEnd '/path/to/llm-usage-tracker/hooks/agent-monitor-hook.sh'" }] }],
    "Notification": [{ "matcher": "", "hooks": [{ "type": "command", "command": "CLAUDE_HOOK_TYPE=Notification '/path/to/llm-usage-tracker/hooks/agent-monitor-hook.sh'" }] }]
  }
}
```

What each event becomes: `PreToolUse` → a `tool_call` (or `subagent_start` when the Agent tool spawns a subagent, with its type and description), `PostToolUse` → `tool_result`, `Stop` → the agent going idle, `SubagentStop` → subagent completion, `SessionStart`/`SessionEnd` → session lifecycle, `Notification` → notifications with context-compaction detection. File paths are extracted from tool inputs to power the Files analytics.

**Remote hub**: run the [edge shipper](edge/README.md) on this machine and use `hooks/edge-hook.sh` instead — same payload, but it posts to the local edge, which spools to disk and forwards to the hub.

**Remote/cloud sessions**: set `MONITOR_URL=https://your-tunnel.example.com` in the hook command instead — see `hooks/claude-hooks-config.json` for all three variants. A smoke test lives at `hooks/test-hook.sh` (`MONITOR_URL=http://127.0.0.1:3799 bash hooks/test-hook.sh` aims it at the edge).

## Claude token usage (transcripts)

Hook events don't carry token counts, so Claude's token analytics come from a second source: the transcripts Claude Code writes under `~/.claude/projects`. A built-in watcher (15 s sweep, cursors persisted in the DB) recomputes a session's per-model totals whenever its transcript bytes change — no hook setup involved:

- **Session groups** — one session is `<uuid>.jsonl` plus everything under `<uuid>/subagents/**` (Task agents, workflow journals). Every line in those files carries the parent session id, so subagent usage rolls up into its session — and the ids match the ones the hooks report, so tokens attach to the sessions you already see in the monitor.
- **Exact accounting** — streaming repeats a message's `usage` on every content-block line, so usage is deduped per `message.id` (last line wins); each recompute REPLACE-upserts absolute totals, making ingestion idempotent and self-healing by construction.
- **History included** — first boot backfills the last 90 days (a few seconds for ~500 MB of transcripts; later boots only touch changed sessions). Sessions that predate the tracker get a synthetic completed `sessions` row so their usage still shows up in analytics.
- **Cost stays $0** — Claude Code runs on a flat subscription, so a dollar figure would be fiction (same policy as Codex). Analytics rank and chart by token volume instead.

One caveat: a `--resume`d session copies its inherited history into a new transcript, so that usage counts again under the new session — transcripts don't carry enough identity to dedupe across sessions.

## OpenAI / Codex tracking

Zero setup if you use the Codex CLI:

- **Quota** — the dashboard reads your ChatGPT/Codex rate-limit windows using the OAuth credentials in `~/.codex/auth.json`.
- **Credits** — the same usage response carries your Codex credit balance, shown on the OpenAI card (see [Dashboard](#dashboard--quota-at-a-glance)).
- **Activity** — the server tails `~/.codex/sessions/**/rollout-*.jsonl` (4-second tail of today's directory, full rescan once a minute, byte-offset cursors so nothing is re-read), converting Codex turns into the same sessions/agents/events model. In Docker, `~/.codex` is mounted read-only; tokens never leave the machine.
- In analytics, Codex `exec` shell commands are classified by verb into explore vs. modify so the ratio stays honest across both providers.

## Grok

The Grok card reads the most recently modified blob whose decoded key ends in `.weekly-usage.cache` from Grok Bot's local `sand-client-persistence` directory. It shows included weekly usage and on-demand spend when available. The reading is saved only when Grok Bot fetches usage, so the card shows its actual age; reopen Grok Bot to refresh an old reading. Once the saved weekly reset passes, the card hides that outdated percentage.

For Docker on the same Mac as Grok Bot, use the opt-in `docker-compose.local-watchers.yml` overlay. It mounts Grok Bot's cache read-only at `/grok-cache`; Grok Bot must be installed on the host. The directory also contains chat transcripts, but the tracker opens only blobs whose decoded key ends in `.weekly-usage.cache`.

Grok Build records session activity separately from the Grok Bot quota cache. Once Grok Build has created `~/.grok/sessions`, add `-f docker-compose.grok-live.yml` to your usual Compose command to include its turns, tool calls and token counts in Monitor and Analytics.

## IDE integration and Antigravity

Install the tracker VSIX in **VS Code** or **Antigravity IDE** using **Extensions → Install from VSIX…**. Set `llmUsageTracker.hubUrl` in user settings if your hub runs somewhere other than `http://127.0.0.1:3789`. Open **LLM Usage** in the Activity Bar for provider windows, credits and tracked activity. Choose **LLM Usage Tracker: Open Antigravity Analytics** to open the charts in an editor tab. [Extension build and setup](integrations/vscode/README.md)

For Antigravity history, run the collector on the machine that owns the conversations. From the repository root:

```sh
python3 integrations/antigravity/collector.py watch --interval 30
```

For a Docker hub on that machine, add `-f docker-compose.antigravity.yml` to your usual Compose invocation after the collector has written its first snapshot. Keep any existing Compose overlays. The additional mount exposes the exported metrics directory read-only. For a native hub, the collector and server use the same default directory.

The dashboard shows one usage card each for Claude, OpenAI, Grok, and Antigravity. **Analytics → All** compares the four providers side by side. Each provider uses the same rows for quota used and remaining, reset time, sessions, input and output tokens, recorded USD cost, session duration, top model and tool activity. The activity period applies to recorded metrics. Account quotas use their own reset windows. **Not reported** means that the source does not supply a comparable value. In **Session analysis**, Antigravity’s recorded history, model token usage and timed calls appear in Insights, Models and Sessions. The **Frontier provider** selector applies to either section. The Antigravity dashboard card shows used and remaining quota for each model pool, its reset time and the reading time. On a macOS or Linux host with the Google Antigravity CLI (`agy`) signed in, start the quota reader alongside the history collector:

```sh
python3 integrations/antigravity-live/quota_watch.py --interval 120
```

Omit `--interval` for a single reading. The reader calls the official headless quota command (`agy -p "/quota"`). This account lookup uses zero model turns. The same Docker mount serves these readings. Session analysis includes conversation activity, token trends and model attribution as their respective collectors supply data. [Collector setup and field definitions](integrations/antigravity/README.md)

Optional IDE invocation hooks record elapsed time for recent model calls and show median and 95th-percentile duration. Enable them in the Antigravity profile whose calls you want to observe. [Invocation hook setup](hooks/ANTIGRAVITY.md)

The Antigravity views draw on the quota and model-activity breakdowns in [Antigravity Usage Monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor).

## Multi-machine hub

Several machines can report into one always-on tracker. Every usage row carries a `machine_id`:

- **`local`** — written by the in-process watchers and by the unauthenticated `POST /api/monitor/events` path that Claude Code hooks use. A single-machine install only ever sees this, and behaves exactly as before.
- **anything else** — a stable id (a UUID is ideal) that a remote machine sends with each batch to `POST /api/ingest/v1`.

Session and agent ids come from the provider and are only unique *per machine*, so `machine_id` is part of the primary key of `sessions`, `agents`, `token_usage` and `daily_usage`, and the `source_id` idempotency index on `agent_events` is scoped to `(machine_id, source_id)`. Two machines can report the same session id without colliding. Existing databases are migrated in place on first open, with every pre-existing row backfilled to `local`.

### Running one machine as the hub

```bash
# On the hub (e.g. henrys-mac-mini, reachable over Tailscale)
echo "INGEST_TOKEN=$(openssl rand -hex 32)" >> .env.local
docker compose up -d --build
```

| Env var | Default | Purpose |
|---------|---------|---------|
| `INGEST_TOKEN` | *(unset)* | Shared bearer token for `/api/ingest/v1`. **Unset means every ingest is refused with 503** — a hub on a tailnet must never accept anonymous writes. |
| `NEXT_PUBLIC_HUB_URL` | `http://henrys-mac-mini:3789` | Where edge machines post. Env-only: no hostname is hardcoded in the app. |
| `TZ` | `Asia/Phnom_Penh` | Set this in `.env.local` to the collector host’s IANA timezone (for example, `Asia/Taipei`) so Docker groups session activity and Antigravity’s daily snapshots on the same calendar. |
| `CLAUDE_USAGE_WINDOW` | `auto` | Set `weekly` for a weekly/model-only Claude display. Session metrics remain available in the API. Read from `.env.local` in Docker. |
| `CLAUDE_CODE_USER_AGENT` | `claude-code/2.0.32` | `User-Agent` sent with the Claude Code OAuth usage request. Override if Anthropic starts rejecting the default. |
| `CLAUDE_WEB_USER_AGENT` | recent desktop Chrome UA | `User-Agent` sent with claude.ai session-key requests (usage, prepaid balance). Override if claude.ai starts rejecting it. |

The two `*_USER_AGENT` variables are optional and read at request time. Docker loads them from `.env.local` via `env_file`.

The UI and administrative APIs have no general login or authorization layer. Keep the hub on a controlled local network or behind an authenticated access proxy; the ingest bearer token protects only `/api/ingest/v1`. Runtime `.env.local`, encrypted credentials, databases and private deployment overrides are excluded from Git and Docker build context.

Auth v1 is a shared bearer token over plain HTTP on the tailnet — Tailscale provides the transport security. No mTLS, and SQLite stays the single-writer store; a multi-replica VPS deployment would need Postgres instead.

### Posting a batch

```bash
curl -X POST http://henrys-mac-mini:3789/api/ingest/v1 \
  -H "Authorization: Bearer $INGEST_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "machine_id": "b6b3f0f4-6f1a-4a1e-9a9f-2f2a6e0f1c34",
    "label": "MacBook Pro",
    "events": [
      { "source_id": "hook:1730000000:1", "agent_id": "agent-1", "session_id": "sess-1",
        "event_type": "session_start", "agent_project": "my-app", "agent_entrypoint": "cli",
        "provider": "anthropic", "timestamp": 1730000000000 }
    ]
  }'
# → { "success": true, "data": { "machine_id": "…", "accepted": 1, "duplicates": 0 } }
```

- `source_id` is a required, stable idempotency key. Replaying a batch is safe: duplicates are counted, never re-inserted, and lifecycle side effects aren't re-run.
- Batches are capped at 500 events (400 past the cap); a batch is validated in full before anything is written.
- Events go through the same lifecycle handling as the local hook path — session start/end, agent auto-registration, subagent routing, daily rollup.

### Shipping from another machine (the edge)

Machines that aren't the hub run the **edge shipper** in `edge/` — a
zero-dependency Node agent. Claude Code hooks post to a loopback intake, events
land in a durable on-disk spool, and a flusher forwards them to
`/api/ingest/v1` in batches with the bearer token:

```
Claude Code hook ──POST 127.0.0.1:3799──▶ edge ──spool──▶ hub /api/ingest/v1
```

```bash
# On grok-bot-box (Linux) or henrymacbook-pro (macOS)
mkdir -p ~/.config/llm-usage-tracker-edge
cat > ~/.config/llm-usage-tracker-edge/.env <<'EOF'
TRACKER_URL=http://henrys-mac-mini:3789
MACHINE_ID=grok-bot-box
MACHINE_LABEL=Grok Bot box
EOF
read -rs -p "INGEST_TOKEN: " T && printf 'INGEST_TOKEN=%s\n' "$T" >> ~/.config/llm-usage-tracker-edge/.env && unset T
chmod 600 ~/.config/llm-usage-tracker-edge/.env

node edge/bin/llm-edge.js start          # foreground; launchd/systemd units in edge/README.md
node edge/bin/llm-edge.js status         # queue depth + effective config (token redacted)
```

Then point the hooks at `hooks/edge-hook.sh` (the `hooks_edge` block in
`hooks/claude-hooks-config.json`). This is what removes the need to mount a
remote machine's `~/.claude` / `~/.codex` on the hub: hook events travel over
the tailnet, buffered on disk when it's down. Events keep their idempotency key,
so a retried batch is deduped rather than duplicated.

**macOS and Linux in v1**; Windows is roadmap (the code is path-portable, but no
service installer is provided yet). Full install, service units, CLI, config
table and troubleshooting: [`edge/README.md`](edge/README.md).

### Filtering the UI by machine

`GET /api/machines` lists every machine the hub has heard from (`id`, `label`, `last_seen_at`, newest first) and populates a **machine filter** on Monitor and Analytics, next to the provider filter. It appears only once a second machine has reported — on a single-machine hub, All *is* that machine.

- **All** sends no `machine` parameter: the query stays unscoped, exactly like the provider filter's All.
- Picking a machine appends `?machine=<id>` to every request the page makes. Every route that accepts `?provider=` now also accepts `?machine=`, and the two combine.
- `machine` is validated against the same charset ingest enforces (`[A-Za-z0-9._:-]`, 1-128 chars). A malformed value is a **400**, never a silent fall back to unscoped — showing four machines' rows under one machine's heading would be worse than an error.
- **The live SSE stream stays global.** `/api/monitor/stream` has no per-connection subscription filter (it never had one for providers either), so the Monitor filters incoming frames client-side and the REST/poll views do the real scoping server-side. Scoping the stream itself would be a protocol change and is out of scope here.

## API reference

All routes return `{ "success": true, "data": ... }` or `{ "success": false, "error": { "code", "message" } }`.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/live` | GET | Zero-I/O liveness probe (used by the container HEALTHCHECK) |
| `/api/health` | GET | Provider connectivity — verifies Claude + OpenAI upstream access and local Grok and Antigravity readings. Each provider entry is `{ configured, connected, error?, code? }` |
| `/api/usage/claude` | GET | Claude quota windows + per-model breakdown + cloud/prepaid/extra credits (30 s server-side cache; `?fresh=1` bypasses it) |
| `/api/usage/openai` | GET | ChatGPT/Codex quota windows + credit balance (30 s server-side cache; `?fresh=1` bypasses it) |
| `/api/ide/v1/summary` | GET | Versioned editor summary of provider readings and tracked activity, with availability per section |
| `/api/usage/antigravity` | GET | Saved conversation counts, timestamped account quota pools, and latest CLI token and context readings |
| `/api/usage/antigravity/analytics` | GET | Per-source activity, daily observed step and token deltas, model breakdown, and latest reported model response |
| `/api/usage/antigravity/invocations` | GET | Up to 100 completed model invocations with measured hook-to-hook duration |
| `/api/usage/grok` | GET | Grok Bot's last locally saved weekly usage and on-demand spend |
| `/api/organizations/claude` | POST | List organizations for a session key |
| `/api/credentials` | GET/POST/DELETE | Encrypted credential storage (mutations invalidate the usage caches) |
| `/api/monitor/current` | GET | Current activity for the four providers, filterable by provider and machine |
| `/api/monitor/stats` | GET | Header stats (`?provider`, `?machine`) |
| `/api/monitor/agents` | GET/POST | List (`?limit`, `?status`, `?provider`, `?machine`) / register agents |
| `/api/monitor/agents/:id` | GET/PUT | Get / update one agent |
| `/api/monitor/events` | GET/POST | Recent events across agents (`?limit`, `?provider`, `?machine`) / **hook ingestion endpoint** |
| `/api/monitor/events/:agentId` | GET | One agent's events (`?limit`, `?order=asc\|desc`) |
| `/api/monitor/sessions` | GET | Sessions with aggregates (`?provider`, `?machine`) |
| `/api/monitor/sessions/:id` | GET | One session + its agents |
| `/api/monitor/stream` | GET | **SSE** — `agent_created/updated`, `event_created`, `session_*`, `stats_updated` |
| `/api/monitor/storage` | GET | DB file size, WAL size, row counts, data date range |
| `/api/monitor/purge` | GET/POST | Preview / run age-based purge (`?days`), keeps daily summaries |
| `/api/monitor/retention` | GET/POST | Auto-retention setting (daily purge while the tracker runs) |
| `/api/monitor/clear` | DELETE | Wipe all monitor data |
| `/api/ingest/v1` | POST | **Multi-machine ingestion** — Bearer-authenticated batch of events from a remote machine (401 without the token, 503 when `INGEST_TOKEN` is unset) |
| `/api/machines` | GET | Machines the hub has heard from — `id`, `label`, `last_seen_at`; populates the machine filter |
| `/api/hub-info` | GET | The hub's configured public URL (`NEXT_PUBLIC_HUB_URL`), read at request time for Settings |
| `/api/analytics/provider-activity` | GET | Hub-wide comparison of reported activity by date and provider |
| `/api/analytics/session-analysis` | GET | Shared session metrics, daily usage, provider-labelled records, models and tools scoped by provider, machine and date |
| `/api/analytics/overview` | GET | Cost, sessions, tokens, top model, success rate (`?from&to&provider&machine`) |
| `/api/analytics/trends` | GET | Bucketed activity/cost series (`?granularity=hourly\|daily`) |
| `/api/analytics/sessions` | GET | Session table (`?sort&order&limit&offset`) |
| `/api/analytics/tools` | GET | Per-tool counts, success rates, avg duration + timeline |
| `/api/analytics/files` | GET | Most-modified files and directories |
| `/api/analytics/models` | GET | Per-model cost/token series |
| `/api/analytics/insights` | GET | Heatmap, projects, streaks, explore-vs-modify |

Claude usage includes nullable `session`, `weekly`, `modelBreakdown`, `cloudCredits`, `prepaidBalance` and `extraUsage`. Cloud credits expose `total`, `used`, `remaining`, `currency`, `percentage`, `expiresAt`, `expired` and `level`; a missing or malformed grant returns `null`. Weekly-only mode also returns `hideSessionWindow: true` without deleting reported session metrics.

The usage routes report failures with a typed `error.code`: `MISSING_CREDENTIALS` (401, nothing configured), `AUTH_EXPIRED` (401, credentials rejected) or `FETCH_ERROR` (502, upstream failed or timed out after 10 s).

Use `provider` and `machine` to narrow session analysis and current monitoring. The provider-activity comparison is hub-wide and accepts `provider`, `from` and `to`.

## Data management & retention

- **Storage** — a single SQLite file (WAL mode) in the `llm-tracker-data` named volume; typical size ~60 MB for a few months of heavy use.
- **Purge with preview** — Settings shows exactly how many sessions/agents/events a purge would remove before you run it. Purged periods keep their `daily_usage` rollups, so long-term cost charts survive.
- **Auto-retention** — opt-in; runs at most once per 24 h while the tracker is up.
- **Snapshot** — `npm run db:export` copies a consistent backup out of the named volume to `./.docker-data/agent-monitor.export.db` (the live DB is intentionally not reachable from the host).

## Performance

This codebase went through a measured optimization pass (2026-07-14/15) with every change verified against the production dataset (~64 K events). Same hardware, same data:

| Hot path | Before | After |
|---|---|---|
| `/api/analytics/tools` | 7.88 s | **0.14 s** (57×) — two per-tool N+1 loops (one a self-join over all events) became two single-pass window-function queries |
| `/api/analytics/sessions` | 2.10 s | **0.03 s** (84×) — correlated subqueries → grouped `LEFT JOIN`s |
| `/api/health` | 1.62 s | **0.03 s** warm — serial upstream calls → `Promise.allSettled` + a 30 s cache shared with the usage routes |
| Keychain token lookup | 2 subprocesses per request | cached 5 min (60 s retry floor after auth failures) |
| Analytics page network | 7 endpoints + 3 duplicate rollups every 60 s | 3 on load; tabs fetch on demand; rollups deduped per range/minute |
| Monitor idle CPU | every card re-parsed its events JSON every second | memoized derivations, `React.memo` cards, shared tick pauses when the tab is hidden |
| Hook cost per Claude Code event | ~6 processes (cat, nc×3, python3, curl×N) | **1 python3 process**, 78-99 ms |
| Codex watcher | full `~/.codex` tree walk every 4 s | today's dir per tick, full walk per minute; 90-day backfill in 46 ms |
| SQLite | defaults | `synchronous=NORMAL`, `busy_timeout=5000`, composite hot-path indexes, cached prepared statements |

Infrastructure: the container now has a real `HEALTHCHECK` (against `/api/live`), SSE frames are encoded once per event instead of once per client, and event feeds are capped (200/agent rolling window) so week-long sessions don't grow memory without bound.

## Troubleshooting

**Every query suddenly fails with `SQLITE_NOTADB` / "database disk image is malformed" (Docker).**
You bind-mounted the DB directory on macOS. WAL keeps its wal-index in an mmap'd `-shm` file, and Docker Desktop's VirtioFS doesn't give mmap the coherence SQLite needs — the container reads garbage while the file on disk is perfectly fine. Keep the DB on the **named volume** (the compose file already does); use `npm run db:export` for host access.

**`better-sqlite3` errors with `NODE_MODULE_VERSION` mismatch.**
Something rebuilt it for the wrong runtime. `npm rebuild better-sqlite3` restores the one true state (system-Node ABI), which is what tests, dev and the container all use.

**Hooks feel slow / events missing.**
Verify the hub is up first: `curl http://127.0.0.1:3789/api/live`. If an old desktop build ever ran on this machine, delete its leftover port file — `rm "~/Library/Application Support/llm-usage-tracker/server-port"` — so the hook stops probing a port nothing listens on. The hook can be tested any time with `bash hooks/test-hook.sh`.

**Claude card shows an error but keeps old numbers.**
By design: a failed refresh shows the real error (`AUTH_EXPIRED`, `FETCH_ERROR`, …) over the last good data instead of resetting to "configure credentials". Hit Refresh to bypass the 30 s cache. If the upstream rejects the request outright, try overriding `CLAUDE_CODE_USER_AGENT` / `CLAUDE_WEB_USER_AGENT`.

**Claude Ultra shows no five-hour bar.**
Verified Ultra accounts have no five-hour limit. The tracker omits a session bucket with zero usage and no reset timestamp (including the placeholder still returned for Ultra), and the Monitor uses the weekly window instead. An unstarted session on other plans is also omitted until usage or a reset appears. Nonzero session usage or a reset timestamp keeps the five-hour bar visible in automatic mode. If your Ultra account still receives session metrics, set `CLAUDE_USAGE_WINDOW=weekly` in `.env.local` and recreate the container to show only weekly/model windows on the Dashboard and Monitor. The API retains session metrics and sets `hideSessionWindow: true`; this display preference does not change provider-enforced limits.

**Cloud session credits.**
The Claude card shows the included promotional cloud-session balance, total grant, usage and expiry separately from prepaid/extra usage. The Monitor summarizes available cloud credits first. These credits apply only to cloud sessions; once used or expired, regular plan usage applies. A saved claude.ai session key fills this balance when the OAuth endpoint omits it.

**Claude card has no prepaid balance.**
The balance is only available through claude.ai, so it needs a session key saved in Settings; the Claude Code OAuth token alone covers quota windows and extra usage but not the prepaid balance.

**Claude card says "Claude Code sign-in expired".**
The Keychain OAuth token has lapsed and there's no session key to fall back on. Run `claude` in a terminal to refresh the sign-in; the card picks it up within a minute or two, keeping the last numbers until then.

**Claude card says "Session key expired".**
Grab a fresh `sessionKey` cookie from claude.ai (DevTools → Application → Cookies) and paste it in Settings. If Claude Code is installed and logged in, the Keychain OAuth path usually makes this unnecessary.

**UI changes don't appear after rebuilding.**
Delete `.next/cache` and rebuild (`docker compose up -d --build` for the container), then hard-reload the browser tab.

## Project structure

```
llm-usage-tracker/
├── hooks/
│   ├── agent-monitor-hook.sh    # thin wrapper (keeps ~/.claude/settings.json stable)
│   ├── agent-monitor-hook.py    # the actual hook: parse → discover ports → POST (one process)
│   ├── edge-hook.sh             # same hook, aimed at the local edge shipper (remote hub)
│   ├── claude-hooks-config.json # copy-paste hook config (local + edge + tunnel variants)
│   └── test-hook.sh             # smoke test for all 7 event types
├── edge/                        # edge shipper: standalone, zero-dependency Node package
│   ├── bin/llm-edge.js          #   CLI: start | status | drain | send | config
│   ├── src/                     #   config, intake (loopback HTTP), queue (JSONL spool),
│   │                            #   shipper (batch + backoff), agent (wiring), log (redaction)
│   ├── test/                    #   node --test suite (no install required)
│   └── README.md                #   macOS + Linux install, launchd/systemd units
├── src/
│   ├── app/                     # Next.js App Router: / (dashboard), /monitor, /analytics, /settings
│   │   └── api/                 # all routes listed in the API reference
│   ├── components/              # dashboard/, monitor/, analytics/, settings/, ui/
│   ├── hooks/                   # use-agent-monitor (SSE + SWR), use-analytics (lazy tabs),
│   │                            # use-machines (machine-filter options), use-usage-data,
│   │                            # use-now (visibility-aware shared tick), ...
│   ├── lib/
│   │   ├── db.ts                # schema, migrations, prepared-statement cache, all queries
│   │   ├── machine.ts           # machine_id normalisation shared by ingest and the UI filter
│   │   ├── machine-param.ts     # ?machine= parsing (validate → 400, never silently unscoped)
│   │   ├── provider-param.ts    # ?provider= parsing
│   │   ├── ws.ts                # SSE broadcast (one encoded frame per event)
│   │   ├── ttl-cache.ts         # promise-aware TTL memo (usage + health share it)
│   │   ├── activity-merge.ts    # merge server history with live SSE events
│   │   ├── exec-classify.ts     # Codex exec verb classification (explore vs modify)
│   │   ├── credentials.ts       # AES-256-GCM storage
│   │   └── providers/           # claude-client, openai-client, codex-watcher, codex-ingest,
│   │                            # claude-watcher + claude-transcript (token ingestion),
│   │                            # usage-cache (shared 30s TTL)
│   └── types/
├── docs/screenshots/            # README images
├── Dockerfile                   # multi-stage; standalone output; HEALTHCHECK /api/live
├── docker-compose.yml           # :3789, named volume, TZ/INGEST_TOKEN/NEXT_PUBLIC_HUB_URL passthrough
├── docker-compose.local-watchers.yml # overlay: also watch this host's ~/.codex + ~/.claude/projects
└── package.json                 # scripts + deps
```

## Development

| Command | Description |
|---------|-------------|
| `npm run dev` | Next.js dev server (UI + API + Codex watcher) |
| `npm test` | Hub tests for providers, analytics, dashboard, monitor, APIs and ingestion |
| `npm run test:edge` | edge shipper suite (`node --test`, no dependencies to install) |
| `npm --prefix integrations/vscode test` | Editor extension tests |
| `python3 -m unittest discover -s integrations/antigravity` | Antigravity collector tests |
| `python3 -m unittest discover -s hooks/tests` | Antigravity invocation-hook tests |
| `npm run typecheck` | Generate Next.js route types and typecheck the hub |
| `npm run build` | Production build (standalone output + static assets) |
| `npm run db:export` | Consistent DB snapshot out of the Docker volume |
| `docker compose up -d --build` | Rebuild + restart the canonical tracker |
| `bash hooks/test-hook.sh` | Fire one synthetic event of each hook type |

Style: TypeScript strict throughout; Tailwind (dark zinc theme); raw SQL with prepared statements (no ORM); DB functions synchronous by design (`better-sqlite3`); API responses always `{ success, data | error }`.

## License

MIT
