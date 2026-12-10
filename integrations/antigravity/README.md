# Antigravity bridge

`collector.py` exports local Antigravity usage for the LLM Usage Tracker. It
needs only the Python 3.9+ standard library, so the macOS system `python3`
works. It reads:

- `conversation_summaries.db` from the App (`~/.gemini/antigravity`), the IDE
  (`antigravity-ide`) and the CLI (`antigravity-cli`). It selects only the
  conversation id, step count and last-modified time. Titles, previews,
  workspaces and the protobuf summary blob are never read.
- CLI planner rows in
  `antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl`.
  Each accepted step is masked and published as one record. Raw conversation
  ids are not written into published names or record bodies.
- The documented CLI `statusLine` JSON payload on stdin.
- Account quota pools from the signed-in CLI’s read-only `/quota` command.

It does not read account credentials. Summary snapshots stay text-free. Planner
records keep a masked reply and tool preview, capped at 2,000 characters and
cleared when the row is older than 30 days.

## Directories and permissions

| Directory | Default | Mode | Contents | Mount it? |
| --- | --- | --- | --- | --- |
| Published (`ANTIGRAVITY_USAGE_DIR`) | `~/.llm-usage-tracker/antigravity` | `0755` when the collector creates it | `history.json`, `session.json`, `analytics.json` and `quota.json`, each `0644`, sanitized aggregates only. Also `calls/planner/<s16>/<step>.jsonl` (`0644`, one masked planner envelope per step), hook records under `calls/hook/`, and metadata-only journals `calls/planner-live.index`, `calls/planner-backfill.index` and `calls/hook.index` (`0644`: a `gen` line, then relative path plus SHA-256). Context observations, when published, are `calls/context/<s16>/<observedMs>.jsonl` plus a separate metadata-only context index `calls/context.index`; neither stores prompt or reply text | Yes, read-only (`docker-compose.antigravity.yml`) |
| Private (`ANTIGRAVITY_STATE_DIR`) | `~/.llm-usage-tracker/antigravity-state` | `0700` | `ledger.db` (`0600`, rollback journal, ids stored only as HMAC-SHA256 with a local random key). Also `calls.db` and `calls.lock` (`0600`). `calls.db` is the planner checkpoint: cutover time, per-file high-water, cursors and generation. It is not the public snapshot writer | **Never** |

- Snapshots are written with `mkstemp`, `fchmod 0644`, `fsync` and then
  `os.replace`. A reader never sees a partial file, and a hub container running
  as another UID (Compose: `node`, UID 1000) can read them.
- The collector only sets modes on directories it creates. It never chmods a
  pre-existing directory you point it at. `doctor` explains when such a
  directory's mode would stop the container from reading it.
- The collector refuses to run when the private dir is inside, equal to, or a
  parent of the published dir.
- The hub only ever reads the JSON files: open with `O_NONBLOCK|O_NOFOLLOW`,
  `fstat` regular-file check, size cap, bounded read. It never reads SQLite
  over the bind mount (see the root `CLAUDE.md` gotcha).

Verify both sides:

```sh
python3 integrations/antigravity/collector.py doctor      # modes, sizes, separation; prints no contents
docker compose -f docker-compose.yml -f docker-compose.antigravity.yml exec tracker \
  sh -c 'id -u; ls -ln /antigravity-usage; wc -c /antigravity-usage/*.json'
```

## History (works for desktop-only users)

```sh
python3 integrations/antigravity/collector.py history            # one scan
python3 integrations/antigravity/collector.py calls              # finite planner sweep
python3 integrations/antigravity/collector.py watch --interval 30
```

`calls` walks every CLI transcript the checkpoint already knows, in bounded
passes (1 MiB and 64 records each). It prints only the counters
`readBytes`, `visited`, `written`, `skipped` and `pending`. `watch` runs two
workers: history keeps `--interval` (default 30 s) and planner export ticks
every 2 s. A slow history pass does not delay the planner worker.

Restart continues from the private checkpoint. A crash after a planner file
is replaced and before the cursor is saved republishes that same step; the
bytes are compared first, so the file is not rewritten when it already
matches. The notice is appended after that replacement and before the
checkpoint. A later scan adds the notice if it is missing, and does not grow
the journal when that line is already there. Preview expiry replaces the file
without a notice and without a new `rev`. If a transcript disappears,
accepted planner files stay on disk.
`doctor` adds two count-only lines, `calls checkpoint: mode=… bytes=…` and
`calls published: files=…`. It does not print record contents or conversation
ids.

How it reads a live database without disturbing Antigravity:

1. With no WAL, or an empty one, it opens with `immutable=1`. That creates no
   `-shm`/`-wal` files. The file fingerprint must be unchanged after the read,
   otherwise it retries.
2. With a non-empty WAL and the app's live `-shm`, it uses `mode=ro`, and
   SQLite replays the WAL under its own locking.
3. Otherwise it reads a copy of the db + WAL in a private `0700` temp dir,
   accepted only if the fingerprint was stable, and deletes the copy at once.
   Plain `mode=ro` fails with "unable to open database file" in this case, and
   `immutable=1` would silently drop the WAL's rows.

A database with no schema yet (a fresh IDE install leaves a 4 KiB file) counts
as `empty`, not as an error, and never masks other surfaces. Conversations are
de-duplicated across surfaces by id. If no summary database exists at all, no
`history.json` is written. History is then *missing*, not zero.

Step accounting is kept per HMAC'd conversation key in the ledger and is
idempotent: rescans with no changes add nothing.

- **baselineSteps**: steps that existed before tracking began. Each
  conversation's baseline goes on its last-activity day (an estimate).
- **observedSteps**: increases seen by later scans, dated by the conversation's
  last-modified time. A decrease moves the baseline without a negative delta.
- `daily` holds at most 90 host-local days, ending at the latest recorded day
  (not today), so months-old history stays visible. Totals always cover
  everything.

## CLI tokens, model attribution, last call

Set the documented `statusLine` command in
`~/.gemini/antigravity-cli/settings.json`. The command runs through a shell, so
single-quote the absolute path to `collector.py`. That matters whenever the
path has spaces (this repo's checkout path, for example, contains
`Git Related`):

```json
{
  "statusLine": {
    "type": "command",
    "command": "python3 '/Users/you/Documents/Git Related/llm-usage-tracker/integrations/antigravity/collector.py' statusline",
    "stack_with_default": true
  }
}
```

If you override directories, quote them as well, and keep both values the
same wherever the collector runs (shell, `watch`, statusLine):

```sh
export ANTIGRAVITY_USAGE_DIR="$HOME/My Exports/antigravity"
export ANTIGRAVITY_STATE_DIR="$HOME/.llm-usage-tracker/antigravity-state"
python3 "$PWD/integrations/antigravity/collector.py" doctor
```

To pass them to the statusLine command, put them inline, e.g.
`"command": "ANTIGRAVITY_USAGE_DIR='/Users/you/My Exports/antigravity' python3 '/Users/you/…/collector.py' statusline"`.
The hub's mount source (`ANTIGRAVITY_USAGE_DIR` in
`docker-compose.antigravity.yml`) must point at the same published directory.

Each payload is classified under the ledger lock (`BEGIN IMMEDIATE`). Only
then are `session.json` and `analytics.json` published, in the same step.

- The cumulative `context_window.total_input_tokens` and
  `context_window.total_output_tokens` are turned into deltas per HMAC'd
  `session_id`.
- **duplicate**: the same totals as the last observation. Nothing is added.
- **replay**: totals seen earlier in this session (a late process). Ignored,
  and neither snapshot is rewritten.
- **reset**: any counter went down. The counter restarted, so the new value
  counts in full.
- **Model attribution**: a delta goes to a model only when the observations
  at both ends of the interval report that same model. Anything else (a
  switch mid-interval, or the first sight of a session that already has
  tokens) is `unattributed`.
- **lastCall** (input, output, cache read, cache write) comes only from
  `context_window.current_usage`, when the payload includes it.
- **estimatedCostUsd** is the CLI's own `cost.total_usd` for the latest
  session, when reported. It is shown as an estimate, never as billing.
- A payload with nothing usable (common at startup) never overwrites
  `session.json`. Every other payload replaces it with exactly what that
  payload reported at its `observedAt`. Quotas the payload did not report are
  omitted (`quotas: []`) and never carried over under a newer timestamp.

## Account quota (`quota.json`)

Account quota is separate from any CLI session and keeps its own true
observation time:

```json
{"observedAt": "…Z", "source": "cli-quota-command", "quotas": [
  {"name": "gemini-weekly", "remainingPercent": 96.6403, "remainingAmount": null, "resetTime": "2026-12-06T12:01:33.000Z", "disabled": false}
]}
```

There are two first-party sources (`source`):

| `source` | Where it comes from |
| --- | --- |
| `cli-quota-command` | The official read-only `agy --output-format json -p "/quota"`: `command.data.groups[].buckets[]` with exact `remaining_fraction` and stable bucket ids (`gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly`). The TSV form of `agy -p "/quota"` is also accepted on stdin. |
| `cli-statusline` | The `quota` object of a documented statusLine payload. The `statusline` route publishes it automatically, next to session.json and analytics.json. |

```sh
# Run the official CLI itself: no shell, stdin closed, killed after --timeout seconds
python3 integrations/antigravity/collector.py quota --run-agy --timeout 60
# Or pipe a feed in
agy --output-format json -p "/quota" | python3 integrations/antigravity/collector.py quota
```

- Exit codes: `0` when quota.json was written, `3` when no pool was reported
  (also for sign-ins without account quota: agy exit 2), `2` on any error
  (agy missing, failed, timed out, or unreadable input).
- Only one sanitized status line is printed. Raw agy stdout and stderr are
  never printed or stored.
- The no-reset sentinel (`reset_time` at the Unix epoch, as the `3p-*` pools
  report with `reset_in_seconds: 0`) becomes `resetTime: null`. The true
  balance (`remainingPercent: 100`) and real zeros are kept.
- Only `name`, `remainingPercent`, `remainingAmount`, `resetTime` and
  `disabled` are stored per pool.
- When a source reports no pools, nothing is written. `history`, `watch` and
  statusline payloads without `quota` never touch quota.json, and a recognised
  replay does not either, so an old reading is never re-dated.
- Writers serialize on a private lock (`ANTIGRAVITY_STATE_DIR/quota.lock`),
  and an older observation never replaces a newer one.
- `agy` runs with the private state dir as its working directory. The
  collector never reads agy's sign-in, settings or process arguments.
- The fixture `fixtures/quota.v1.json` shows the published shape.

## Limitations (also returned by the hub as `limitations[]`)

- Desktop and IDE conversations expose step counts only: no tokens, models or
  timing.
- Token totals cover only CLI sessions seen by this bridge since
  `trackingSince`. They are dated by when the status update arrived, not per
  request.
- Cache read/write tokens exist only for the most recent call.
- No throughput, latency, TTFT or billing is computed. Antigravity does not
  expose these locally, and the bridge does not infer them.
- If two status updates of one session race, the stale one can be miscounted
  as a reset. A replay of an already-seen value is recognised and ignored.
- The statusLine field mapping follows the public Antigravity statusLine
  documentation. It has not been verified against a live CLI process on every
  machine.

Tests: `python3 integrations/antigravity/test_collector.py` (stdlib
`unittest`, Python 3.9+). The fixture `fixtures/analytics.v1.json` is shared
with `src/lib/providers/__tests__/antigravity-analytics.test.ts`.

The status-line input is described in the official Antigravity documentation:
https://antigravity.google/docs/cli/statusline/
