# Setup and reference

Start with [the illustrated overview](../README.md) for a tour of the tracker.

- [Start the hub](#quick-start)
- [Connect Claude Code](#claude-code-hook-setup), [Codex](#openai--codex-tracking), [Grok](#grok) or [Antigravity](#ide-integration-and-antigravity)
- [Track several machines](#multi-machine-hub)
- [API reference](#api-reference)
- [Manage stored data](#data-management--retention)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Architecture

The design principle: **one canonical database**. The Docker container is the always-on tracker and the only server; every client is a browser pointed at it.

```mermaid
flowchart TB
    subgraph capture [Capture]
        CC["Claude Code<br/>7 hook events"] -->|"hook script<br/>(1 python3 process/event)"| API
        CT["Claude Code transcripts<br/>~/.claude/projects"] -->|"per-call watcher<br/>(2s tail of active files, 60s discovery)"| API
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

**Database schema** (18 tables). Monitor data: `sessions`, `agents` (main agents + subagents, parent-linked), `agent_events` (every tool call/result/lifecycle event), `token_usage` (per-session per-model tokens + cost), `daily_usage` (rolled-up daily summaries that survive purges), `app_settings`. Watcher cursors: `codex_ingest` (Codex) and `file_ingest` (Claude byte cursors). Per-call telemetry: `model_calls`, `tool_steps`, `turns`, `quota_samples`, `model_prices`, `launch_pending`. Multi-machine sync: `machine_sync`, `machine_snapshots`, `sync_counter`, `sync_deletions`.

## Quick start

### 1. The always-on tracker (Docker) — recommended first step

```bash
git clone https://github.com/ninedter/llm-usage-tracker.git
cd llm-usage-tracker

# Provide an encryption key for stored credentials (once)
test -f .env.local || (umask 077 && echo "ENCRYPTION_KEY=$(openssl rand -hex 32)" > .env.local)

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

**Remote hub**: run the [edge shipper](../edge/README.md) on this machine and use `hooks/edge-hook.sh` instead — same payload, but it posts to the local edge, which spools to disk and forwards to the hub.

**Remote/cloud sessions**: set `MONITOR_URL=https://your-tunnel.example.com` in the hook command instead — see `hooks/claude-hooks-config.json` for all three variants. A smoke test lives at `hooks/test-hook.sh` (`MONITOR_URL=http://127.0.0.1:3799 bash hooks/test-hook.sh` aims it at the edge).

## Claude token usage (transcripts)

Hook events don't carry token counts, so Claude's token analytics come from a second source: the transcripts Claude Code writes under `~/.claude/projects` (in Docker, the read-only `CLAUDE_PROJECTS_DIR` mount from the local-watchers overlay). A built-in watcher (`src/lib/providers/claude-watcher.ts`, with `src/lib/telemetry/claude-ingest.ts` and `claude-calls.ts`) records every model call; no hook setup is involved:

- **Byte cursors** — each transcript has a cursor in `file_ingest`, so a byte is read once and a restart resumes where it stopped.
- **Live first, then history** — every 2 s the watcher tails the files that changed in the last 5 min, then spends what is left of a 16 MiB budget for that tick on older files. Discovery of new files runs every 60 s. A hook event that names its `transcript_path` makes that file active at once.
- **Per-call records** — one `model_calls` row per `message.id` (streaming repeats a message's `usage` on every content-block line; the last line wins), plus `tool_steps`, `turns` and subagent links.
- **Session groups** — one session is `<uuid>.jsonl` plus everything under `<uuid>/subagents/**` (Task agents, workflow journals), so subagent calls roll up into their session. The ids match the ones the hooks report, so calls attach to the sessions you already see in the monitor.
- **Session totals come from the calls** — once a session's files are fully read, its `token_usage` rows (provider `anthropic`) are derived from its calls. Until then any totals it already had are kept.
- **Resumed and forked sessions** — a `--resume`d or forked session copies earlier history into its new transcript. Copied rows that name another session in `requestSessionId` stay with the session that made the call, so that usage is not counted twice.
- **History included** — everything still on disk is read, with no age cutoff. With auto-retention on, a purged session is not brought back when its transcript is read again. Sessions that predate the tracker get a synthetic completed `sessions` row so their usage still shows up in analytics.
- **Cost stays $0** — Claude Code runs on a flat subscription, so a dollar figure would be fiction (same policy as Codex). Analytics rank and chart by token volume instead.

## OpenAI / Codex tracking

Quota, credits and rollout activity need no extra setup if you use the Codex CLI:

- **Quota** — the dashboard reads your ChatGPT/Codex rate-limit windows using the OAuth credentials in `~/.codex/auth.json`.
- **Credits** — the same usage response carries your Codex credit balance, shown on the OpenAI card (see [dashboard](../README.md)).
- **Activity** — the server tails `~/.codex/sessions/**/rollout-*.jsonl` (4-second tail of today's directory, full rescan once a minute, byte-offset cursors so nothing is re-read), converting Codex turns into the same sessions/agents/events model. In Docker, `~/.codex` is mounted read-only; tokens never leave the machine.
- In analytics, Codex `exec` shell commands are classified by verb into explore vs. modify so the ratio stays honest across both providers.
- **Parent links** — quota and rollout activity need nothing else. Linking a `codex exec` child to the session that launched it needs the hook below. See [Parent links for child processes](#parent-links-for-child-processes).

### Parent links for child processes

A child process is linked to the session that started it. The link has a method and a quality. The quality rates the evidence for the **parent session**. Which agent inside that session ran the launching call is a separate placement. A placement never raises or lowers the quality, and when no single call fits, the child stays on the session with the agent unknown.

| Method | What it means | Quality |
| --- | --- | --- |
| `agent_tool` | A Claude subagent started by the Agent tool in the same session. | `exact` |
| `native_subagent` | A Codex thread whose rollout names a parent thread, or an Antigravity conversation started by `invoke_subagent`. | `exact` |
| `exec_child` | A process started from an orchestrator: `codex exec`, `claude -p`, `grok -p`, or `agy -p`. | `exact` when the child's hook reports the inherited session id, or when `claude -p` matches the parent process; otherwise `strong` or `guess` from the Bash-window fallback |
| `herdr_child` | A terminal started with `hc run`. | `exact` when both the child terminal and the parent terminal were reported; `strong` when only one side was |
| `unknown` | No parent was established. | — |

`exact` means the parent session itself is identified. An inherited `CLAUDE_CODE_SESSION_ID` reported by the child's own hook is `exact` for every provider. `strong` and `guess` are the ratings of the fallback that does not have that hook report: `strong` when one Bash call's time window contains the child's start, `guess` when the match is weaker (for example the working directory is unknown). Those are the ratings used for `grok -p` and `agy -p` when no hook reported the session id. They are not a second label on top of an inherited session id.

Checked against the launchers this tracker runs:

- Codex runs the SessionStart hook only after the hook is trusted. Until then Codex skips it silently and still writes the rollout. Trust is given in the Codex terminal, either from the startup dialog **Hooks need review** → **Review hooks**, or with `/hooks`, once per machine. The payload key that matches the rollout session id is `session_id`. A trusted `codex exec` therefore links at `exact` through the inherited session id. The Bash-window fallback is only for a child whose hook did not run.
- `claude -p` replaces `CLAUDE_CODE_SESSION_ID` with its own id, so that child does not link through an inherited session id. It links from the parent `claude` process in its process chain: `exact` when that process matches a session, and the Bash-window fallback otherwise.
- `grok -p` does run SessionStart. The session id it reports is the new session directory's name, and it inherits the launching session id, so that child links at `exact` when the hook ran.
- A Herdr child started with `hc run` inherits none of the caller's environment. It links only through the parent terminal id (`hc get`'s `parent`), never through an inherited session id.

Install the Codex hook from the checkout. It appends one SessionStart command, `python3 -I -S "<checkout>/hooks/codex-telemetry-hook.py"`, with a timeout of 5 seconds, and leaves every existing hook group unchanged. A second run changes nothing. The first change saves the previous file once, beside it, as `hooks.json.bak-llm-tracker`.

```sh
python3 scripts/install-codex-hook.py
python3 scripts/install-codex-hook.py --dry-run
python3 scripts/install-codex-hook.py --codex-home "$CODEX_HOME"
```

The default home is `~/.codex`, or `CODEX_HOME` when that is set. Then open `codex`, run `/hooks`, and approve the new SessionStart hook once per machine. Codex only runs hooks you have trusted.

Running that installer and approving the hook on each machine is the deployment step: the hub and every collector, and only after you have agreed to change that machine. The container does not edit `~/.codex` for you.

Known gap: the hook posts the launch to the tracker listening on this machine (`DOCKER_MONITOR_PORT`, default port 3789, then port 3000). It ignores `MONITOR_URL`, so a tunnel URL set on the Claude hook is not used for Codex launches. The edge shipper drops a `launch` field instead of forwarding it. A child on a machine that can only reach the tracker through the edge, or through `MONITOR_URL`, does not record a launch.

## Grok

The Grok card reads the most recently modified blob whose decoded key ends in `.weekly-usage.cache` from Grok Bot's local `sand-client-persistence` directory. It shows included weekly usage and on-demand spend when available. The reading is saved only when Grok Bot fetches usage, so the card shows its actual age; reopen Grok Bot to refresh an old reading. Once the saved weekly reset passes, the card hides that outdated percentage.

For Docker on the same Mac as Grok Bot, use the opt-in `docker-compose.local-watchers.yml` overlay. It mounts Grok Bot's cache read-only at `/grok-cache`; Grok Bot must be installed on the host. The directory also contains chat transcripts, but the tracker opens only blobs whose decoded key ends in `.weekly-usage.cache`.

Grok Build records session activity separately from the Grok Bot quota cache. Once Grok Build has created `~/.grok/sessions`, add `-f docker-compose.grok-live.yml` to your usual Compose command to include its turns, tool calls and token counts in Monitor and Analytics.

## IDE integration and Antigravity

Install the tracker VSIX in **VS Code** or **Antigravity IDE** using **Extensions → Install from VSIX…**. Set `llmUsageTracker.hubUrl` in user settings if your hub runs somewhere other than `http://127.0.0.1:3789`. Open **LLM Usage** in the Activity Bar for provider windows, credits and tracked activity. Choose **LLM Usage Tracker: Open Antigravity Analytics** to open the charts in an editor tab. [Extension build and setup](../integrations/vscode/README.md)

For Antigravity history, run the collector on the machine that owns the conversations. From the repository root:

```sh
python3 integrations/antigravity/collector.py watch --interval 30
```

For a Docker hub on that machine, add `-f docker-compose.antigravity.yml` to your usual Compose invocation after the collector has written its first snapshot. Keep any existing Compose overlays. The additional mount exposes the exported metrics directory read-only. For a native hub, the collector and server use the same default directory.

The dashboard shows one usage card each for Claude, OpenAI, Grok, and Antigravity. **Analytics → All** compares the four providers side by side. Each provider uses the same rows for quota used and remaining, reset time, sessions, input and output tokens, recorded USD cost, session duration, top model and tool activity. The activity period applies to recorded metrics. Account quotas use their own reset windows. **Not reported** means that the source does not supply a comparable value. In **Session analysis**, Antigravity’s recorded history, model token usage and timed calls appear in Insights, Models and Sessions. The **Frontier provider** selector applies to either section. The Antigravity dashboard card shows used and remaining quota for each model pool, its reset time and the reading time. On a macOS or Linux host with the Google Antigravity CLI (`agy`) signed in, start the quota reader alongside the history collector:

```sh
python3 integrations/antigravity-live/quota_watch.py --interval 120
```

Omit `--interval` for a single reading. The reader calls the official headless quota command (`agy -p "/quota"`). This account lookup uses zero model turns. The same Docker mount serves these readings. Session analysis includes conversation activity, token trends and model attribution as their respective collectors supply data. [Collector setup and field definitions](../integrations/antigravity/README.md)

Optional IDE invocation hooks record elapsed time for recent model calls and show median and 95th-percentile duration. Enable them in the Antigravity profile whose calls you want to observe. [Invocation hook setup](../hooks/ANTIGRAVITY.md)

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
| `INGEST_TOKEN` | *(unset)* | Shared bearer token for `/api/ingest/v1` and `/api/ingest/v1/sync`. **Unset means every ingest is refused with 503** — a hub on a tailnet must never accept anonymous writes. |
| `NEXT_PUBLIC_HUB_URL` | `http://henrys-mac-mini:3789` | Hub URL displayed in Settings. Set it in `.env.local` to override the app default at runtime. |
| `TZ` | `Asia/Phnom_Penh` (image default) | Set this in `.env.local` to the collector host’s IANA timezone (for example, `Asia/Taipei`) so Docker groups session activity and Antigravity’s daily snapshots on the same calendar. Compose passes `.env.local` through `env_file`; its values override the image default. |
| `CLAUDE_USAGE_WINDOW` | `auto` | Set `weekly` for a weekly/model-only Claude display. Session metrics remain available in the API. Read from `.env.local` in Docker. |
| `CLAUDE_CODE_USER_AGENT` | `claude-code/2.0.32` | `User-Agent` sent with the Claude Code OAuth usage request. Override if Anthropic starts rejecting the default. |
| `CLAUDE_WEB_USER_AGENT` | recent desktop Chrome UA | `User-Agent` sent with claude.ai session-key requests (usage, prepaid balance). Override if claude.ai starts rejecting it. |

The two `*_USER_AGENT` variables are optional and read at request time. Docker loads them from `.env.local` via `env_file`.

The UI and administrative APIs have no general login or authorization layer. Keep the hub on a controlled local network or behind an authenticated access proxy; the ingest bearer token protects `/api/ingest/v1` and `/api/ingest/v1/sync`. Runtime `.env.local`, encrypted credentials, databases and private deployment overrides are excluded from Git and Docker build context.

Auth v1 is a shared bearer token over plain HTTP on the tailnet — Tailscale provides the transport security. No mTLS, and SQLite stays the single-writer store; a multi-replica VPS deployment would need Postgres instead.

### Collector mode

On each machine that should forward its local telemetry, set `HUB_URL`, `MACHINE_ID` and `INGEST_TOKEN` in `.env.local`, then restart the tracker. `MACHINE_ID` must be a stable, unique id (1–128 characters from `[A-Za-z0-9._:-]`); `local` is reserved for the hub. `MACHINE_LABEL` is an optional display name. `LOCAL_MACHINE_LABEL` labels the hub's own rows. Use the same `INGEST_TOKEN` as the hub. Keep `.env.local` private.

```dotenv
# Collector .env.local (replace every placeholder)
HUB_URL=http://hub-host.example:3789
MACHINE_ID=collector-macbook
MACHINE_LABEL=Collector MacBook
INGEST_TOKEN=replace-with-the-hub-ingest-token

# Hub .env.local (on the hub only)
LOCAL_MACHINE_LABEL=Hub Mac mini
```

The collector sends one sync at startup, then every **10 minutes** by default, and sends an empty batch when there is no new activity so the hub can see it is alive. Change the interval in the hub's **Settings → Collector sync** card; the hub returns that value to each collector, which saves it for subsequent runs. The supported intervals are 1, 5, 10, 15, 30 and 60 minutes. A failed sync retries with bounded backoff; a rejected ingest token halts automatic retries until the token is fixed and **Sync now** is pressed (or the collector restarts). The collector's Settings card shows its state, last and next sync times, interval, errors and rejected-row count. The hub's card lists collectors and their last sync times.

While agents are working, a collector sends Monitor activity within seconds; while idle it sends nothing. The hub's Settings switch **Live Monitor from other machines** turns this on or off for every collector. Analytics still arrive on the scheduled sync.

The hub uses the freshest available Grok usage reading from its own cache or a collector. For Antigravity, quota uses the freshest account reading, while history and analytics come from the machine where Antigravity was used most recently. The CLI session uses its latest recorded status update, and the invocation list combines recent calls from all machines. Remote readings show their machine label.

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
table and troubleshooting: [`edge/README.md`](../edge/README.md).

### Filtering the UI by machine

`GET /api/machines` lists every machine the hub has heard from (`id`, `label`, `last_seen_at`, newest first) and populates a **machine filter** on Monitor and Analytics, next to the provider filter. It appears only once a second machine has reported — on a single-machine hub, All *is* that machine.

- **All** sends no `machine` parameter: the query stays unscoped, exactly like the provider filter's All.
- Picking a machine appends `?machine=<id>` to every request the page makes. Every route that accepts `?provider=` now also accepts `?machine=`, and the two combine.
- `machine` is validated against the same charset ingest enforces (`[A-Za-z0-9._:-]`, 1-128 chars). A malformed value is a **400**, never a silent fall back to unscoped — showing four machines' rows under one machine's heading would be worse than an error.
- **The live SSE stream stays global.** `/api/monitor/stream` has no per-connection subscription filter (it never had one for providers either), so the Monitor filters incoming frames client-side and the REST/poll views do the real scoping server-side. Scoping the stream itself would be a protocol change and is out of scope here.

## Call detail and machine-local full text

`GET /api/monitor/calls/:machine/:provider/:callId` returns one stored call (`machine_id`, `call`, its `steps` in chronological order, its `turn` and `tracker_hook_ms`). Previews are the stored masked values, capped at 2,000 characters, for local and synced calls alike, and expire after 30 days. A missing call is a **404**; a malformed machine, provider or call id is a **400**.

`GET .../full` returns `{ "available": true, "text" }` with the complete masked reply, or `{ "available": false, "machine_label" }` naming the machine that holds the source. It is always sent with `Cache-Control: no-store`. Full text is read only on the machine that wrote the call, from that machine's own source file (Claude transcript, Codex rollout or archive, Grok `updates.jsonl`); the hub never asks a collector for it. Antigravity calls are always unavailable: the mounted export holds only the masked preview.

**Full text is off by default.** The base `docker-compose.yml` publishes the tracker on every interface, so the server cannot tell a browser on the same Mac from one on the network. Without the overlay below, every `/full` request, including one from the same machine and one that sends `X-Tracker-Local-View: 1` itself, gets `{ "available": false, "machine_label" }` and no source file is opened.

To read full text on a machine, start it with the private-ingress overlay:

```bash
docker compose -f docker-compose.yml -f docker-compose.full-text.yml up -d
```

The overlay stops publishing the tracker's own port and puts an nginx proxy (`integrations/local-full-text/nginx.conf`) in front of it:

| Listener | Who | Full text |
|----------|-----|-----------|
| `:3789` | Everyone, as before (UI, API, SSE) | Unavailable. The proxy strips any incoming `X-Tracker-Local-View` header. |
| `127.0.0.1:3790` | This machine only, same origin | Available for this machine's calls. The proxy accepts only a loopback `Host`/`Origin` and sets `X-Tracker-Local-View: 1` itself. |

The tracker trusts that header only when `TELEMETRY_PRIVATE_INGRESS=1`, which the overlay sets and nothing else does. Open `http://127.0.0.1:3790` to see full text for calls made on this machine; calls synced from other machines stay unavailable there too. Other containers attached to this Compose project's network can also reach the local listener (`full-text-proxy:3790`) and the tracker itself (`tracker:3000`), so don't attach untrusted containers to it. Use the same overlay on a collector for its own local viewer. Combine it with the other overlays (local watchers, Antigravity, Grok) as needed. Known gap: until the overlay is deployed on a machine, no full text is available for that machine's calls.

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
| `/api/monitor/calls/:machine/:provider/:callId` | GET | One call with its steps, turn and stored masked preview (404 when missing) |
| `/api/monitor/calls/:machine/:provider/:callId/full` | GET | Complete masked reply on its own machine through the private-ingress overlay, else `{ available: false, machine_label }`; `Cache-Control: no-store` |
| `/api/ingest/v1` | POST | **Multi-machine ingestion** — Bearer-authenticated batch of events from a remote machine (401 without the token, 503 when `INGEST_TOKEN` is unset) |
| `/api/ingest/v1/sync` | POST | Bearer-authenticated collector telemetry and snapshots; returns the hub sync interval |
| `/api/sync/settings` | GET/PUT | Read or set the hub's collector sync interval |
| `/api/sync/run` | POST | Trigger **Sync now** on a collector; 409 outside collector mode |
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
│   │   ├── providers/           # claude-client, openai-client, codex-watcher, codex-ingest,
│   │   │                        # claude-watcher (per-call ingestion loop),
│   │   │                        # usage-cache (shared 30s TTL)
│   │   └── telemetry/           # per-call ingestion: claude-ingest + claude-calls,
│   │                            # codex-calls, grok-*, antigravity-*, linker, prices, full-text
│   └── types/
├── docs/screenshots/            # README images
├── Dockerfile                   # multi-stage; standalone output; HEALTHCHECK /api/live
├── docker-compose.yml           # :3789, named volume, .env.local runtime passthrough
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

For Docker on a machine running Grok Build, add `-f docker-compose.grok-live.yml` to the existing Compose command. This mounts `~/.grok/sessions` read-only. Set `GROK_SESSIONS_DIR` to override the host directory. For Antigravity, enable the invocation hooks and include `-f docker-compose.antigravity.yml` to mount their output. Grok and Antigravity activity comes from the hub machine. Use Analytics for historical comparisons. [Antigravity hook setup](../hooks/ANTIGRAVITY.md)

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

![Settings](screenshots/settings.png)

## Recent updates

### Per-call telemetry — what changes when you upgrade

- **Codex totals now use exact response records when available. Native child-thread totals go down because inherited parent history is excluded. Older rollouts retain their cumulative totals.** A Codex thread that was started on an older CLI and resumed on a newer one counts only its exact records: the usage it recorded before the upgrade drops out of its total.
- **Claude totals change once.** Resumed and forked sessions stop counting the history they copied from another session, so their totals go down. Claude history older than 90 days is now read too, so older periods gain usage. See [Claude token usage](#claude-token-usage-transcripts).
- **The first start takes a while.** The Claude and Codex watchers read all history still on disk, serving live files first. For scale, the per-call plan measured about 2.5 GB of Claude transcripts on one Mac.
- **Gemini 3.6 Flash and 3.8 Flash prices.** The seeded prices for `gemini-3.6-flash` and `gemini-3.8-flash` are the list prices through 2026-12-31. The list price doubles on 2027-01-01, and the seed does not change by itself: update both rows then with `PUT /api/settings/prices`.
- **Full text needs the overlay.** Full reply text stays unavailable on a machine until `docker-compose.full-text.yml` is the overlay in use there. See [Call detail and machine-local full text](#call-detail-and-machine-local-full-text).
- **Codex launch links** are not recorded through a tunnel or the edge shipper. See the known gap under [Parent links for child processes](#parent-links-for-child-processes).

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

## License

MIT
