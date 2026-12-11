# Antigravity call hook (optional)

`antigravity-invocation.py` records Antigravity model calls: which are in
flight right now, and how long completed ones took. It uses only the
documented `PreInvocation` and `PostInvocation` hooks
(<https://antigravity.google/docs/hooks>) and publishes a current record for
each identified call. It also writes `live.json` for the Agent Monitor and
`invocations.json` for recent durations. It runs locally with the Python
3.9+ standard library.

## Install

Merge the single entry from [`antigravity-hooks.example.json`](antigravity-hooks.example.json)
into one of the hook files Antigravity loads:

- globally: `~/.gemini/config/hooks.json`
- per workspace: `<workspace>/.agents/hooks.json`

The top-level key (`llm-usage-tracker-invocations`) is the hook's name. Add it
next to any hooks you already have; don't replace the file. Then change the
example path to the absolute path of this checkout's
`hooks/antigravity-invocation.py`. Keep the double quotes around it, because
paths with spaces (such as `…/Git Related/…`) break otherwise. The script
needs one argument, `pre` or `post`. The two payloads have the same shape,
so the argument is the only way to tell them apart.

```json
"command": "python3 -I -S \"/Users/you/Code Projects/llm-usage-tracker/hooks/antigravity-invocation.py\" pre"
```

- `-I -S` starts an isolated interpreter without site-packages, which is
  quicker and can't pick up stray modules.
- On macOS, `/usr/bin/python3` is a stub that adds start-up time, and
  start-up is counted in every duration (see below). An interpreter path such
  as `/opt/homebrew/bin/python3` measures a little tighter.
- `timeout: 5` gives headroom over the hook's 2 s lock wait. The host default
  is 30 s.
- To move the output or state, prefix the command with POSIX `sh` syntax,
  for example
  `"command": "ANTIGRAVITY_USAGE_DIR=\"/abs/usage dir\" python3 -I -S \"…/antigravity-invocation.py\" pre"`.
  On Windows, set the variables in the environment instead.

## Output

`$ANTIGRAVITY_USAGE_DIR/invocations.json` (default
`~/.llm-usage-tracker/antigravity/`, next to `collector.py`'s
`history.json` and `session.json`). Each completed call replaces it
atomically with mode `0644`:

```json
{"version":1,"calls":[{"model":"gemini-3.6-flash-medium","completedAt":"2026-11-29T11:42:41.565Z","durationMs":1234}]}
```

- It holds up to 100 completed calls, newest first.
- `model` is `null` when the name is absent or doesn't look like a model
  label. For example, anything starting with `/` or `~`, or longer than
  128 characters, becomes `null`.
- The file appears after the first completed call.

### Per-call records

Each accepted pre writes one newline-terminated JSON object to
`$ANTIGRAVITY_USAGE_DIR/calls/hook/<s16>/<id16>.jsonl` with mode `0644`.
The matching post atomically replaces that file. The session and call IDs
match `live.json`. The start and completion are integer Unix milliseconds,
and the duration comes from the hook's measurement.

```json
{"v":1,"t":"hook","s":"1111111111111111","id":"2222222222222222","model":null,"b":1800000000000,"c":null,"d":null,"origin":"live"}
```

`origin` is `live` for a new event and `backfill` for a call exported from
private state on upgrade. At completion, `c` holds the end time and `d` holds
the elapsed milliseconds. These records survive snapshot eviction, planner
refreshes and preview expiry. On upgrade, the hook exports pending and
completed calls still in private state that have a session ID. Older anonymous
entries stay in the snapshots. Already-evicted legacy timings cannot be
reconstructed.

While the state lock is held, the hook appends `calls/hook.index` (mode
`0644`). The first line is `gen` plus 64 hex characters. Each later line is
the relative record path and the SHA-256 of the exact published bytes. The
journal has no conversation id and no prompt or reply text. Publishing the
same bytes again does not append a second copy of that line.

Context observations are not written by this hook. They live at
`calls/context/<s16>/<observedMs>.jsonl`, with a separate metadata-only
context index `calls/context.index` in the same generation-and-notice style. Those files carry no
prompt or reply text.

### Live view: `live.json`

Every event (pre and post) replaces `$ANTIGRAVITY_USAGE_DIR/live.json`
atomically with mode `0644`. The tracker's Agent Monitor reads it through
`src/lib/monitor/antigravity-live.ts`:

```json
{"version":1,"updatedAt":"2026-11-29T11:42:41.565Z","activeTtlMs":900000,
 "active":[{"id":"3f9c…16 hex","session":"a1b2…16 hex","model":"gemini-3.6-flash-medium",
            "startedAt":"2026-11-29T11:42:40.100Z","expiresAt":"2026-11-29T11:57:40.100Z"}],
 "recent":[{"id":"…","session":"…","model":"…","startedAt":"…","completedAt":"…"}]}
```

- `active` lists calls whose PreInvocation has no PostInvocation yet. Each one
  is shown for at most 15 minutes (`expiresAt`), so a call whose post never
  fires, such as a failed or cancelled one, stops counting as in flight.
- `recent` lists calls completed in the last 10 minutes.
- `id` is the same for a call while in flight and after it completes.
- `session` is the same for every call of one conversation.
- Both are HMAC-SHA256 digests under the per-install salt, cut to 16 hex
  digits. They can't be reversed or matched against a conversation UUID.
- `session` is `null` for a call recorded by an older version of this hook.
- Nothing else is stored: no prompts, paths or conversation ids.

The tracker reports a start or completion only if it happened in the last 5
minutes, and an in-flight call only until its `expiresAt`. With an older hook
that writes only `invocations.json`, it falls back to the completed calls there,
without session attribution.

### Conversation launches

On the first pre event for a conversation, the hook captures launch information
before taking the state lock or timing the call. It publishes
`$ANTIGRAVITY_USAGE_DIR/launches.json` atomically with mode `0644`. Each key
in `sessions` matches the opaque `session` value in `live.json`.

```json
{"version":1,"sessions":{"1111111111111111":{"host":"fixture-host","started_at":1800000000000}}}
```

`started_at` is the capture time in Unix milliseconds. An observation can
include the hostname, Claude session ID, Claude PID, nearest ancestor Claude
PID, owned Herdr terminal and parent terminal, and Claude entrypoint. The
collector reads only `CLAUDE_CODE_SESSION_ID`, `CLAUDE_PID`, `HC_TERMINAL_ID`
and `CLAUDE_CODE_ENTRYPOINT` from the environment for these fields. It omits
the working directory. The hook keeps the first observation for each of the
256 most recent conversations. Either hook event retries a failed publication
after saving its call records.

## What `durationMs` measures

`durationMs` is wall-clock time from the end of the PreInvocation hook (the
host waits for it before calling the model) to the start of the matching
PostInvocation hook. That is the model call plus the host spawning the post
hook and that hook's interpreter start-up. The pre hook's file syncs after
its start stamp are also included.

Measured on macOS, a simulated 100 ms call read as about 130 ms with
Homebrew Python 3.14 and about 143 ms with `/usr/bin/python3`. Treat values
as latency trends, not exact billing figures.

- If the clock steps backwards mid-call, that call is dropped.
- If the machine sleeps mid-call, the sleep is counted.

## Matching rules

Pairs are keyed by `(conversationId, invocationNum)`. `initialNumSteps`
distinguishes invocations that reuse an `invocationNum`. Two events with the
same key count as the same invocation unless both carry `initialNumSteps`
and the values differ.

| Situation | Result |
|---|---|
| Duplicate pre for the same invocation | The first start is kept. |
| Pre replayed after its pair completed | Ignored (remembered for 24 h, up to 1024 pairs). |
| Duplicate or replayed post | Ignored; the call is recorded once. |
| New pre with the same `invocationNum` but different `initialNumSteps` | Treated as a new call, which replaces an orphaned earlier pre. |
| Post whose `initialNumSteps` differs from the pending pre's | Ignored, so a late post for a replaced orphan can't steal the newer pre. |
| Either side omits `initialNumSteps` | The pair still matches, and replays are still suppressed. Without the field, an `invocationNum` that restarts within 24 h can't be told apart from a replay, so that call is skipped. |
| Post with no pending pre | Ignored. |
| Pre older than 1 h | Expires; a later post is unmatched. |

At most 256 pairs can be pending.

Concurrent hook runs, such as several conversations at once, are serialized
with an exclusive lock on `state.lock`. If the lock stays busy for 2 s, the
event is dropped rather than stalling the agent.

## Privacy and safety

- **stdout:** always exactly `{}` (neutral: no injected steps, no
  termination) with exit code 0. That holds for malformed or oversized
  (>16 MiB) input, unwritable directories, and any other failure. Set
  `ANTIGRAVITY_HOOK_DEBUG=1` to see the failing exception's type on stderr.
- **Hook payload fields:** only `conversationId`, `invocationNum`,
  `initialNumSteps` and `modelName`.
- **What is never stored:** `lastUserInput`, `transcriptPath`,
  `workspacePaths` and `artifactDirectoryPath`.
- **Conversation IDs:** never written to disk. Pair keys are HMAC-SHA256
  digests under a random per-install salt, so they can't be matched against
  a known UUID either.
- **Private state:** lives in `$ANTIGRAVITY_STATE_DIR` (default
  `~/.llm-usage-tracker/antigravity-state`). The hook creates that directory
  as `0700` and its `state.json` as `0600`. A temporary `0600` transition
  file records each accepted start or completion under the same lock. The
  next hook finishes an interrupted write before processing its event.
  An I/O error reading state skips the event. Missing state creates a salt,
  and a readable state file with an invalid salt restarts session IDs.
  State holds up to 256 pending pairs, 1024 completed keys and 100 calls.
- **Placement:** the hook refuses to run if the state directory is the usage
  directory, sits inside it, or contains it. It also refuses relative paths.
- **Existing paths:** the hook never chmods them. The only modes it sets are
  on the temp files it creates and then renames into place.
- **Docker:** mount the usage directory read-only for the tracker
  (`docker-compose.antigravity.yml` mounts it at `/antigravity-usage`, and
  all public call records live there). Never mount the state directory.

## Not covered by the docs

The Antigravity docs don't say whether `command` runs through a shell. The
quoting above assumes it does, as "shell command" suggests. They also don't
say whether PostInvocation fires for failed or cancelled calls. If it
doesn't, the pair expires after an hour. Its per-call record keeps the
observed start and a null completion.

## Tests

```sh
python3 -m unittest discover -s hooks/tests -p 'test_*.py'
npx vitest run src/lib/monitor/__tests__/antigravity-live.test.ts
```

The tests run the real script as Antigravity would, against a fixture shaped
like the documented payload, in temporary directories whose names contain
spaces. They cover concurrency, replays, orphans, expiry, size bounds, file
modes, privacy (no IDs, prompts or paths on disk), and executing the example
config through `/bin/sh`.
