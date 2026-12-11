# Parent Linking for Child Processes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record where each agent process was launched from (allowlisted env, process ancestry, Herdr parent terminal) and link child processes (`codex exec`, `claude -p`, `grok -p`, `agy -p`, Herdr children) to the orchestrator session as `exec_child` or `herdr_child`, with an honest quality label.
**Architecture:** Hooks (Claude, a new Codex hook, Antigravity) capture one `LaunchInfo` per process start through a shared stdlib module, `hooks/launch_info.py`. The server keeps the first observation whole in `sessions.metadata.launch` and later ones (a resumed session) in `metadata.launch_resumes`. `runLinker(nowMs)`, on its own 60 s timer, makes at most one proposal per child from env, pid chain, Herdr terminal or the launching Bash window, cycle-checks it, and writes it through one transition path that only ever upgrades.
**Tech Stack:** Python 3 stdlib hooks (`python3 -I -S`), Next.js route handlers, better-sqlite3, vitest, `python3 -m unittest`.
**Spec:** docs/superpowers/specs/2026-12-10-per-call-telemetry-design.md
**Contract:** docs/superpowers/plans/2026-12-10-per-call-00-contract.md
**Depends on:** Plan 1 (link columns on `agents`, `tool_steps`, `setAgentLink`, `setAgentFields`, `upsertToolStep`, `DbProvider` widening, `LaunchInfo`/`AgentLink` types). Plan 2 fills `tool_steps` for Claude in production (tests here seed it directly). Plan 3 creates `codex:` sessions and owns Codex native links. Plan 4a creates `grok:` sessions; plan 4b creates `agy:` sessions and owns Antigravity native links. The linker waits for those rows; it never creates sessions.

## Global Constraints
- Hook environment allowlist is exactly `CLAUDE_CODE_SESSION_ID`, `CLAUDE_PID`, `HC_TERMINAL_ID`, `CLAUDE_CODE_ENTRYPOINT`, plus hostname and cwd. Never anything else; `CLAUDE_CODE_MESSAGING_TOKEN` is named in tests proving it never leaves a hook and never reaches the DB.
- Hook budget (CLAUDE.md "A wedged listener stalls every hook event"): one capture per process start. Claude and Codex capture on `SessionStart` with `source` `startup`, `resume` or `clear`, never `compact`; Antigravity on the first `pre` of a conversation. The process walk is bounded to 0.3 s in total (each `ps` gets only the time left), `hc get` runs at most once per capture with a 0.2 s timeout, and there is no other new network call. Every failure path still exits 0.
- **Link ownership (contract, one writer per edge):** plan 2 writes `agent_tool`, plan 3 Codex `native_subagent`, plan 4b Antigravity `native_subagent`. This plan writes only `exec_child` and `herdr_child`. The linker skips every agent whose `launch_method` is `agent_tool` or `native_subagent` and never writes those values.
- `LaunchInfo`, `AgentLink`, `launch_method` and `link_quality` come from the contract unchanged. For `exec_child`/`herdr_child` rows `link_quality` rates the evidence for the parent **session**. An inherited `CLAUDE_CODE_SESSION_ID` reported by the child's own hook is `exact` for every provider (spec §3: "that link is what exact means"); the `strong`/`guess` in the spec's `grok -p`/`agy -p` row are the ratings of the no-hook window fallback. A non-NULL `link_parent_agent_id` on these rows is an inferred placement and never changes `link_quality`.
- Imports: `setAgentLink`, `setAgentFields`, `upsertToolStep` from `@/lib/telemetry/store`; `getDb`, `getSession`, `updateSession`, `getAgent`, `createSession`, `createAgent` from `@/lib/db`; `LOCAL_MACHINE_ID` from `@/lib/machine`.
- Machine scope: the linker and `recordLaunch` work on `LOCAL_MACHINE_ID` rows only and pass that id to every db call (the id-only forms of `getSession`/`updateSession` read or write another machine's row). Link columns reach the hub through the existing `agents` stream. A parent on another machine never matches (pids and terminal ids collide across Macs).
- A launch observation is atomic: stored whole, never merged field by field. Timestamps are safe-integer epoch milliseconds.
- Child start `t` = the child's `metadata.launch.started_at`, else `sessions.started_at`. `LINK_SKEW_MS = 2_000`.
- API envelope `{ success: true, data } | { success: false, error: { code, message } }`. TypeScript strict, raw SQL, synchronous db calls. Tests set `process.env.LLM_DATA_DIR = mkdtempSync(...)` before `await import("@/lib/db")`; fixture times start at `T0 = 1_800_000_000_000`.
- Previews and full prompts never enter this plan's fixtures: synthetic strings only.

## Review Focus
1. One Claude process or Herdr terminal hosts several sessions (`/clear`, a missed `SessionEnd`), and a resumed session runs in a new process. Pinned by Task 6 "several sessions share one claude pid", "a session that started after the child, inside the skew, loses" and "a child spawned by a resumed parent".
2. `HC_TERMINAL_ID` is inherited by `codex exec`/`grok -p` started from a Bash tool, so `hc get` would return the orchestrator's own parent (a grandparent labelled exact). Pinned by Task 2 "an inherited terminal is neither reported nor asked about" and "an incomplete walk reports no terminal".
3. The launching Bash call is still running when the linker ticks, and the 5-minute stale sweep has already marked the blocked orchestrator `abandoned`. Pinned by Task 7 "running Bash step contains the child start" and Task 6 "a parent abandoned by the stale sweep still matches".
4. The launch arrives before its session row exists (Codex), or lands on Grok's Claude-compatible hook copy instead of the `grok:` session. Pinned by Task 4 "two posts before the row exists" and Task 6 "a Grok launch posted before events.jsonl exists reaches grok:<id>".
5. A guess made before the real evidence arrived stays forever, or the fallback claims an unrelated session. Pinned by Task 7 "a guess is replaced when a stronger signal arrives", "invokesCli" and "an interactive session is never fallback-linked".

---

## File Structure
- Create `hooks/launch_info.py` — shared stdlib helper: env allowlist, bounded process walk, terminal ownership, `hc get`, `post_launch`.
- Modify `hooks/agent-monitor-hook.py` (SessionStart block, ~124-133, and `build_body` return, ~159-170) — attach `launch`.
- Create `hooks/codex-telemetry-hook.py` — Codex SessionStart hook posting to `/api/monitor/launch`.
- Create `scripts/install-codex-hook.py` — idempotent `~/.codex/hooks.json` installer.
- Modify `hooks/antigravity-invocation.py` (`fresh_state` 241, `load_state` 249-284, `handle` 406-431) — per-conversation launch info into `launches.json`.
- Create `src/lib/telemetry/linker.ts` — `sanitizeLaunch`, `recordLaunch`, `drainPendingLaunches`, `launchObservations`, `readAntigravityLaunches`, `invokesCli`, `runLinker`, `startLinker`.
- Create `src/app/api/monitor/launch/route.ts` — POST route.
- Modify `src/app/api/monitor/events/route.ts` (POST, lines 37-62) — forward `launch` on `session_start`.
- Modify `src/instrumentation.ts` (lines 8-19) — start the linker.
- Tests: `hooks/tests/test_launch_info.py`, `test_agent_monitor_hook.py`, `test_codex_telemetry_hook.py`, `test_install_codex_hook.py`, extend `test_antigravity_invocation.py`; `src/lib/telemetry/__tests__/linker-launch.test.ts`, `linker-sessions.test.ts`, `linker-agents.test.ts`, `linker-tick.test.ts`, `linker-agy.test.ts`, `launch-route.test.ts`.
- Docs: `CLAUDE.md`, `README.md`, `docs/guide.md`, `hooks/ANTIGRAVITY.md`.
- Shared with other plans (line numbers are today's; apply on top of what is there): plan 2 adds `tool_use_id`/`transcript_path` to the same `build_body` return dict and edits the same events-route POST; plan 4b Task 2 rewrites `handle` in `hooks/antigravity-invocation.py` and adds `calls/hook/` to the usage directory. Neither changes what this plan adds.
- Not touched: `src/lib/providers/codex-ingest.ts` and `codex-rollout.ts` (plan 3 owns them; the hook builds `codex:<id>` itself and Task 13's smoke proves the join) and every native-link writer.

---

### Task 1: Verify what the launchers really do (no product code)
**Files:** Modify `docs/superpowers/plans/2026-12-10-per-call-05-linking.md` (the "Verified facts" section at the end). Scratch files only under the session scratchpad; delete them at the end.
**Interfaces:** Consumes: nothing. Produces: recorded booleans, key names and counts, plus the outcome of the "If no" column below. Values (session ids, pids, paths) never leave the scratchpad.
- [ ] **Step 1: Write a probe and a verifier** in the scratchpad. Every launch in Steps 2-5 is prefixed with `PROBE_SID="$CLAUDE_CODE_SESSION_ID" PROBE_PID="$CLAUDE_PID" PROBE_TERM="$HC_TERMINAL_ID"` so the probe can compare inside the child. `probe.py` (registered as a hook) appends one JSON line to `probe.jsonl`: the event name, `sorted(payload.keys())`, which allowlisted env names are set (names only), the ancestor `comm` basenames (first 6 hops of `ps -o ppid=,comm=`), and these booleans: `sid_env_is_payload` (env `CLAUDE_CODE_SESSION_ID` == payload session id), `sid_env_is_launcher` (== `PROBE_SID`), `claude_pid_is_launcher` (`CLAUDE_PID` == `PROBE_PID`), `launcher_pid_in_chain`, `term_is_launcher` (`HC_TERMINAL_ID` == `PROBE_TERM`). It also writes `sid_hash` = first 12 hex of sha256(payload session id). `verify.py <probe.jsonl> <dir>` prints only: the number of new session files under `<dir>` and `hook_sid_is_file_id` (the hash of the new rollout's first `session_meta` `payload.id`, or of the new Grok session directory name, equals `sid_hash`).
- [ ] **Step 2: Codex, three runs with persistent disposable storage.** Create a temp `CODEX_HOME` with an empty `sessions/`, a symlink to the real `auth.json`, a `config.toml` holding `[features]\nhooks = true`, and a `hooks.json` registering the probe under `SessionStart` in the installer's form (`python3 -I -S "<abs>/probe.py"`, `"timeout": 5`). No `--ephemeral` (it suppresses the rollout the verifier needs). From a Claude Bash tool run `CODEX_HOME=<tmp> codex exec --skip-git-repo-check -s read-only "reply with the single word ok"`: (A) with `--dangerously-bypass-hook-trust`; (B) without it, hook still untrusted; (C) after approving the hook once in that home (`CODEX_HOME=<tmp> codex`, `/hooks`, approve; trust lands under `[hooks.state]` in that `config.toml`; ask the owner if this session cannot drive the TUI), again without the bypass. Run `verify.py` after each.
- [ ] **Step 3: `claude -p`.** From a Claude Bash tool, in a scratch dir, run `claude -p "reply ok"` with a `SessionStart` probe in a temp `--settings` file.
- [ ] **Step 4: Grok.** Grok Build loads global hooks from `~/.grok/hooks/*.json` and, for Claude compatibility, from `~/.claude/settings.json`, both only after folder trust; `SessionStart` does not fire for a subagent's own session (`~/.grok/docs/user-guide/10-hooks.md`, "Hook Locations" and "Hook Events"). Write the probe as `~/.grok/hooks/llm-tracker-probe.json` (`{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"python3 -I -S \"<abs>/probe.py\""}]}]}}`), run `grok --trust -p "reply ok"` in an empty scratch dir (so the saved trust covers nothing real), then delete the probe file. Run `verify.py` against the session root.
- [ ] **Step 5: Herdr (only when `HC_TERMINAL_ID` is set).** Run `hc get --json "$HC_TERMINAL_ID"` and record: output parses as JSON, its key names, `parent` is a string or null. If this session may start a child terminal, start the probe with `hc run --bg --json` and record: the output names the new terminal's address, `hc get` of that address has `parent` equal to this terminal, and the child's `CLAUDE_CODE_SESSION_ID` equals the launcher's.
- [ ] **Step 6: Record, decide and commit.** Fill "Verified facts" (yes/no, key names, counts), apply the table, then `git add docs/superpowers/plans/2026-12-10-per-call-05-linking.md && git commit -m "docs(plan): record launcher verification for parent linking"`.

| Fact | If no |
|---|---|
| Codex SessionStart fires in run C (trusted, no bypass) | Build Tasks 9-10 anyway (an unrun hook is harmless), state in `docs/guide.md` that Codex children link through the Bash window at `strong`, expect `strong` in Task 13's smoke, and tell the owner before Task 14. |
| It fires in run A only | Stop and report. The bypass flag is never written into docs or the installer. |
| `hook_sid_is_file_id` for Codex | Use the payload key whose hash does match in Task 9's `build_post`; if none does, Codex launches cannot be joined: skip Task 10's install step and say so in the docs. |
| Codex hook env has `CLAUDE_CODE_SESSION_ID` | The env arm is dead for Codex; `launcher_pid_in_chain` true keeps the pid arm (`exact`). Both no: window fallback only. |
| `claude -p` replaces `CLAUDE_CODE_SESSION_ID` with its own id | Then it inherits the parent's id and the env arm links it directly; the pid tests stay as the second path. |
| Ancestor `comm` of Claude Code is `claude` | Put the observed basenames into `CLAUDE_COMMS` (Task 2). |
| Grok SessionStart reaches the hook with a session id equal to the session directory | Grok children link through the window fallback only; Task 6's adoption stays (inert). Record whether the key is `session_id` or `sessionId`. |
| `hc get --json` prints JSON with `parent` | Change the argv/parsing in Task 2's `hc_parent_terminal` to the observed shape. |
| `hc run` output names the child's address | Task 7's one-sided Herdr rule never fires; note it in the docs. |
- Done when: every "Verified facts" line is answered or marked "not run" with the reason.

---

### Task 2: `hooks/launch_info.py`
**Files:** Create `hooks/launch_info.py`; Test `hooks/tests/test_launch_info.py`
**Interfaces:** Consumes: stdlib only. Produces:
```python
ENV_ALLOWLIST = ("CLAUDE_CODE_SESSION_ID", "CLAUDE_PID", "HC_TERMINAL_ID", "CLAUDE_CODE_ENTRYPOINT")
CLAUDE_COMMS = {"claude"}                                   # Task 1 may add observed names
AGENT_HOST_COMMS = {"grok", "codex", "agy", "antigravity"}
WALK_BUDGET_S = 0.3; HC_TIMEOUT_S = 0.2
def run_cmd(argv: list[str], timeout: float) -> str | None      # stdout, or None on any failure/timeout
def process_chain(start_pid: int, run=None, deadline_s: float = WALK_BUDGET_S, max_hops: int = 12, clock=time.monotonic) -> tuple[list[tuple[int, str]], bool]
    # (ancestors nearest first as (pid, comm basename), complete); complete only when the walk reached pid <= 1
def find_claude_ancestor(chain, self_pid: int | None) -> int | None
def owns_terminal(chain, complete: bool) -> bool                # complete walk and no agent host above the hook's own host
def hc_parent_terminal(terminal: str, run=None, timeout_s: float = HC_TIMEOUT_S) -> str | None
def collect_launch(env, *, now_ms: int, cwd: str | None, host: str | None, include_cwd: bool = True, run=None, clock=time.monotonic) -> dict   # LaunchInfo keys only
def post_launch(provider: str, session_id: str, launch: dict) -> None
```
`run=None` means "look up `run_cmd` at call time" so tests patch one name. `hc_terminal_id` means "the terminal this agent owns": it is reported, and `hc get` asked, only when `owns_terminal` is true. An inherited or unproven terminal id is omitted.
- [ ] **Step 1: Write the failing tests** in `hooks/tests/test_launch_info.py` (same loader pattern as `test_antigravity_invocation.py`, `sys.dont_write_bytecode = True`). A fake `run(argv, timeout)` answers `["ps","-o","ppid=,comm=","-p",pid]` from a `{pid: (ppid, comm)}` table (`"<ppid> /usr/bin/<comm>\n"`) and `["hc","get","--json",t]` from a dict, recording argv and timeout:
```python
def test_claude_p_child_finds_orchestrator(self):
    table = {800: (700, "sh"), 700: (650, "claude"), 650: (500, "zsh"), 500: (1, "claude")}
    chain, complete = li.process_chain(800, run=fake(table))
    self.assertEqual(chain, [(800,"sh"),(700,"claude"),(650,"zsh"),(500,"claude")]); self.assertTrue(complete)
    self.assertEqual(li.find_claude_ancestor(chain, self_pid=700), 500)        # skip itself
    self.assertFalse(li.owns_terminal(chain, complete))                         # a claude sits above its own host
def test_codex_host_has_no_self_to_skip(self):
    self.assertEqual(li.find_claude_ancestor([(800,"codex"),(700,"zsh"),(500,"claude")], self_pid=None), 500)
def test_grok_host_does_not_mistake_orchestrator_for_itself(self):
    self.assertEqual(li.find_claude_ancestor([(800,"sh"),(700,"grok"),(650,"zsh"),(500,"claude")], self_pid=500), 500)   # CLAUDE_PID inherited
def test_interactive_claude_owns_its_terminal(self):
    chain = [(800,"claude"),(700,"zsh")]
    self.assertIsNone(li.find_claude_ancestor(chain, self_pid=800)); self.assertTrue(li.owns_terminal(chain, True))
def test_allowlist_only_and_token_never_captured(self):
    env = {"CLAUDE_CODE_SESSION_ID":"s1","CLAUDE_PID":"700","HC_TERMINAL_ID":"t9","CLAUDE_CODE_ENTRYPOINT":"cli",
           "CLAUDE_CODE_MESSAGING_TOKEN":"SEKRET-VALUE","ANTHROPIC_API_KEY":"SEKRET-KEY","PATH":"/x"}
    out = li.collect_launch(env, now_ms=T0, cwd="/w", host="h1", run=fake(OWNED, hc={}))
    blob = json.dumps(out)
    self.assertNotIn("SEKRET", blob); self.assertNotIn("MESSAGING", blob); self.assertNotIn("ANTHROPIC", blob)
    self.assertEqual((out["claude_code_session_id"], out["claude_pid"], out["entrypoint"], out["started_at"]), ("s1", 700, "cli", T0))
    self.assertLessEqual(set(out), {"claude_code_session_id","claude_pid","claude_ancestor_pid","hc_terminal_id","hc_parent_terminal","entrypoint","host","cwd","started_at"})
def test_hc_parent_read_once_from_a_real_shaped_reply(self):
    # reply is a whole record shaped as `hc get --json` printed it here on 2026-12-10: 28 keys, among them address, argv, cwd, pid, created_ms, name, parent (a string), labels, state, status, title, turn; values synthetic
    ...owned terminal t9, reply parent "t1v"...
    self.assertEqual(out["hc_parent_terminal"], "t1v"); hc_calls == 1; hc timeout <= 0.2; argv == ["hc","get","--json","t9"]
def test_parent_null_non_json_or_timeout_gives_no_parent_terminal(self): ...   # "parent": null, "oops", None → key absent, hc_terminal_id still "t9"
def test_an_inherited_terminal_is_neither_reported_nor_asked_about(self):       # Review Focus 2
    for table in (CLAUDE_ABOVE, CODEX_ABOVE_GROK):                              # a claude, or any agent host, above the hook's own host
        out = li.collect_launch(env_with_terminal, now_ms=T0, cwd=None, host=None, run=fake(table, hc={"t9": REPLY}))
        self.assertEqual(hc_calls, 0); self.assertNotIn("hc_terminal_id", out); self.assertNotIn("hc_parent_terminal", out)
    self.assertEqual(out_claude_above["claude_ancestor_pid"], 500)
def test_an_incomplete_walk_reports_no_terminal(self):                           # ps missing, timeout or hop cap
    out = li.collect_launch(env_with_terminal, now_ms=T0, cwd=None, host=None, run=lambda a, t: None)
    self.assertEqual(out["claude_code_session_id"], "s1"); self.assertEqual(hc_calls, 0)
    for key in ("hc_terminal_id", "hc_parent_terminal", "claude_ancestor_pid", "cwd"): self.assertNotIn(key, out)
def test_include_cwd_false_omits_cwd(self): ...
def test_walk_gives_each_ps_only_the_time_left(self):
    # fake clock advances 0.11 s per ps call: at most 3 calls, recorded timeouts are each <= 0.3 - elapsed and > 0, complete is False
def test_walk_stops_at_the_hop_cap(self):       # 40 distinct ancestors → exactly 12 entries, complete False
def test_walk_stops_on_a_pid_cycle(self):       # 5 -> 6 -> 5 → [(5,..),(6,..)], complete False
def test_post_launch_posts_json_to_both_ports_and_swallows_errors(self): patch http.client.HTTPConnection; refusals do not raise; body == {"provider","session_id","launch"}
```
- [ ] **Step 2: Run it and see it fail** — `python3 -m unittest discover -s hooks/tests -p 'test_launch_info.py'` → `ModuleNotFoundError`/`FileNotFoundError` for `launch_info.py`.
- [ ] **Step 3: Implement the module.** `run_cmd` wraps `subprocess.run(argv, capture_output=True, text=True, timeout=timeout)` and returns `stdout` only for exit 0 (any exception → `None`). `process_chain` runs one `ps -o ppid=,comm= -p <pid>` per hop with `timeout = deadline - elapsed`, and stops at pid ≤ 1 (complete), a repeated pid, `max_hops`, a failed `ps`, or no time left (all incomplete); `comm` is `os.path.basename`. `find_claude_ancestor` algorithm:
```python
def find_claude_ancestor(chain, self_pid):
    saw_agent_host = False
    skipped_self = False
    for pid, comm in chain:
        if comm in AGENT_HOST_COMMS: saw_agent_host = True
        if comm not in CLAUDE_COMMS: continue
        if self_pid is not None and pid == self_pid and not saw_agent_host and not skipped_self:
            skipped_self = True; continue          # the claude process hosting this hook
        return pid
    return None
```
`owns_terminal` is true when the walk is complete and at most one entry's `comm` is in `CLAUDE_COMMS | AGENT_HOST_COMMS`. `collect_launch` reads `ENV_ALLOWLIST` (ints for pids, skip non-numeric), walks from `os.getppid()`, passes `self_pid=None` when `claude_pid` is unset, reports `hc_terminal_id` and calls `hc_parent_terminal` (`hc get --json <terminal>`, key `parent`) only when `owns_terminal`, adds `host`, `cwd` (when `include_cwd`) and `started_at=now_ms`, and drops keys whose value is `None`. `post_launch` tries ports `int(os.environ.get("DOCKER_MONITOR_PORT", "3789"))` then `3000`, 0.75 s per connect, each in a daemon thread joined for ≤ 1.5 s, ignoring all errors.
- [ ] **Step 4: Run it and see it pass** — same command; `OK`.
- [ ] **Step 5: Commit** — `git add hooks/launch_info.py hooks/tests/test_launch_info.py && git commit -m "feat(hooks): shared launch-info capture with env allowlist and bounded process walk"`

---

### Task 3: Claude hook attaches `launch` on SessionStart
**Files:** Modify `hooks/agent-monitor-hook.py` (top imports; SessionStart branch 124-133; return dict 159-170); Test `hooks/tests/test_agent_monitor_hook.py`
**Interfaces:** Consumes: `launch_info.collect_launch`. Produces: `build_body(d)` returns an extra key `launch` (dict) only for `SessionStart` whose payload `source` is not `"compact"`. `startup` and `clear` describe a new session id and `resume` a new process for an old one, so each is one capture.
- [ ] **Step 1: Write the failing tests** (load the hook with `importlib.util.spec_from_file_location("agent_monitor_hook", HOOKS/"agent-monitor-hook.py")`; patch `launch_info.run_cmd` with a recorder and `os.environ` with `CLAUDE_HOOK_TYPE`):
```python
def test_session_start_carries_launch_and_no_secret(self):
    env = {"CLAUDE_HOOK_TYPE":"SessionStart","CLAUDE_CODE_SESSION_ID":"orch-1","CLAUDE_PID":"700","HC_TERMINAL_ID":"t9",
           "CLAUDE_CODE_ENTRYPOINT":"cli","CLAUDE_CODE_MESSAGING_TOKEN":"SEKRET-VALUE"}
    body = self.build(env, {"session_id":"s1","cwd":"/w/app","source":"startup"})
    self.assertEqual(body["launch"]["claude_code_session_id"], "orch-1"); self.assertEqual(body["launch"]["cwd"], "/w/app")
    self.assertNotIn("SEKRET", json.dumps(body)); self.assertNotIn("MESSAGING", json.dumps(body))
def test_resume_and_clear_capture_once_each(self):     # one collect_launch call per SessionStart; launch.started_at is that event's time
def test_compact_restart_and_other_events_skip_capture(self):
    for env_type, payload in [("SessionStart", {"session_id":"s1","source":"compact"}), ("PreToolUse", {"session_id":"s1","tool_name":"Bash","tool_input":{}})]:
        self.assertNotIn("launch", self.build({"CLAUDE_HOOK_TYPE": env_type}, payload))
    self.assertEqual(self.run_cmd_calls, [])           # no subprocess at all
def test_existing_body_fields_unchanged(self):         # session_id, event_type "session_start", agent_cwd, agent_entrypoint
def test_main_posts_body_with_launch_to_every_port(self):   # patch post_json + read_candidate_ports; body JSON has launch.started_at int
```
- [ ] **Step 2: Run it and see it fail** — `python3 -m unittest discover -s hooks/tests -p 'test_agent_monitor_hook.py'` → `KeyError: 'launch'`.
- [ ] **Step 3: Implement** in `build_body`: in the `SessionStart` branch, when `d.get("source") != "compact"`, lazily `sys.path.insert(0, dirname(abspath(__file__)))`, `import launch_info`, and set `launch = launch_info.collect_launch(os.environ, now_ms=int(time.time()*1000), cwd=cwd or None, host=socket.gethostname())` inside `try/except Exception` (capture failure must never lose the event); add `"launch": launch` to the returned dict only when present. Import `time` and `socket` at top (stdlib, cheap).
- [ ] **Step 4: Run it and see it pass** — same command; `OK`. Also `python3 -m unittest discover -s hooks/tests -p 'test_*.py'` still green.
- [ ] **Step 5: Commit** — `git add hooks/agent-monitor-hook.py hooks/tests/test_agent_monitor_hook.py && git commit -m "feat(hooks): Claude SessionStart reports launch info"`

---

### Task 4: `sanitizeLaunch`, `recordLaunch`, pending launches
**Files:** Create `src/lib/telemetry/linker.ts` (this task: the exports below); Test `src/lib/telemetry/__tests__/linker-launch.test.ts`
**Interfaces:** Consumes: `getDb`, `getSession`, `updateSession` (`@/lib/db`), `LOCAL_MACHINE_ID` (`@/lib/machine`), `LaunchInfo`, `DbProvider`. Produces:
```ts
export const LINK_SKEW_MS = 2_000;
export const MAX_RESUMES = 8;
export type LaunchResult = "stored" | "unchanged" | "parked" | "conflict";
export function sanitizeLaunch(raw: unknown): LaunchInfo | null;
export function recordLaunch(provider: DbProvider, sessionId: string, launch: LaunchInfo, machineId: string = LOCAL_MACHINE_ID): LaunchResult;
export function drainPendingLaunches(nowMs: number, machineId: string = LOCAL_MACHINE_ID): number;   // sessions that received an observation
export function launchObservations(metadata: string | null): LaunchInfo[];                            // [launch, ...launch_resumes], oldest first
```
Observation rule, shared by the session row and the pending table: observations are kept ordered by `started_at`; one whose `started_at` is already stored is ignored (the first write for that instant wins, whole); `metadata.launch` is the earliest and `metadata.launch_resumes` the rest (newest `MAX_RESUMES`). Private table, created lazily by `ensureLaunchPending()` and never synced: `launch_pending(machine_id TEXT NOT NULL, session_id TEXT NOT NULL, provider TEXT NOT NULL, launches TEXT NOT NULL /* JSON LaunchInfo[] */, received_at INTEGER NOT NULL, PRIMARY KEY (machine_id, session_id))`.
- [ ] **Step 1: Write the failing tests**
```ts
it("sanitizeLaunch keeps only LaunchInfo keys, bounded strings and integer epoch ms", () => {
  const out = sanitizeLaunch({ started_at: T0, claude_pid: 700, hc_terminal_id: "t9", host: "h".repeat(400),
    CLAUDE_CODE_MESSAGING_TOKEN: "SEKRET", claude_ancestor_pid: -3, extra: 1 })!;
  expect(JSON.stringify(out)).not.toContain("SEKRET");
  expect(Object.keys(out).sort()).toEqual(["claude_pid", "hc_terminal_id", "host", "started_at"]);
  expect(out.host!.length).toBe(256);
  for (const bad of [{ claude_pid: 1 }, { started_at: T0 + 0.5 }, { started_at: 1_800_000_000 }, { started_at: -1 }, { started_at: "1" }, "x"])
    expect(sanitizeLaunch(bad)).toBeNull();                       // missing, fractional, seconds-shaped, negative, non-number
});
it("the first observation is stored whole; a later one is a resume, never a field merge", () => {
  createSession({ id: "s1", ..., metadata: JSON.stringify({ subagent: true }) }, "anthropic");
  expect(recordLaunch("anthropic", "s1", { started_at: T0, claude_pid: 500, hc_terminal_id: "t1" })).toBe("stored");
  expect(recordLaunch("anthropic", "s1", { started_at: T0 + 50_000, claude_pid: 900 })).toBe("stored");   // resumed in another process
  const meta = JSON.parse(getSession("s1", "local")!.metadata!);
  expect(meta.subagent).toBe(true);
  expect(meta.launch).toEqual({ started_at: T0, claude_pid: 500, hc_terminal_id: "t1" });
  expect(meta.launch_resumes).toEqual([{ started_at: T0 + 50_000, claude_pid: 900 }]);                     // no t1 carried over
  expect(recordLaunch("anthropic", "s1", { started_at: T0, claude_pid: 777 })).toBe("unchanged");         // same instant: first wins
});
it("an unchanged repeat writes nothing", () => {       // updated_at and sync_seq of the session are the same before and after
  expect(recordLaunch("anthropic", "s1", { started_at: T0 + 50_000, claude_pid: 900 })).toBe("unchanged");
});
it("two posts before the row exists keep the first as the original", () => {          // Review Focus 4
  expect(recordLaunch("openai", "codex:late", A)).toBe("parked");
  expect(recordLaunch("openai", "codex:late", B)).toBe("parked");                      // B.started_at > A.started_at
  expect(drainPendingLaunches(NOW)).toBe(0);                                           // still no session
  createSession({ id: "codex:late", ... }, "openai");
  expect(drainPendingLaunches(NOW)).toBe(1);
  expect(launchObservations(getSession("codex:late", "local")!.metadata)).toEqual([A, B]);
  expect(drainPendingLaunches(NOW)).toBe(0);
});
it("a provider mismatch is a conflict, on the row and for a parked launch", () => {
  createSession({ id: "s2", ... }, "anthropic");
  expect(recordLaunch("openai", "s2", A)).toBe("conflict"); expect(getSession("s2", "local")!.metadata).toBeNull();
  recordLaunch("openai", "x1", A); expect(recordLaunch("xai", "x1", B)).toBe("conflict");
  createSession({ id: "x1", ... }, "xai"); expect(drainPendingLaunches(NOW)).toBe(0);  // parked openai launch dropped, not applied
  expect(pendingCount()).toBe(0);
});
it("only the local row is written when another machine reports the same session id", () => {
  createSession({ id: "dup", ... }, "anthropic"); createSession({ id: "dup", ... }, "anthropic", { id: "macbook", label: null });
  recordLaunch("anthropic", "dup", A);
  expect(getSession("dup", "local")!.metadata).toContain("launch"); expect(getSession("dup", "macbook")!.metadata).toBeNull();
});
it("pending launches older than 24 h are dropped", () => { ... drain at +25 h returns 0, then the session appears, drain still 0 ... });
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/linker-launch.test.ts` → cannot resolve `@/lib/telemetry/linker`.
- [ ] **Step 3: Implement.** `sanitizeLaunch`: object check; allowed keys from `LaunchInfo`; strings trimmed and sliced to 256; pid keys positive safe integers else dropped; `started_at` a safe integer in `[1e12, 1e14)` else `null`. `recordLaunch`: sanitize again (an invalid launch stores nothing and returns `"unchanged"`); read `getSession(sessionId, machineId)`; row with another provider → `"conflict"`; row present → apply the observation rule to its parsed metadata (non-object → `{}`), and call `updateSession(sessionId, { metadata }, machineId)` only when the serialized metadata differs (`"stored"`, else `"unchanged"`); no row → apply the same rule to the `launch_pending` row (another provider there → `"conflict"`), return `"parked"`. `drainPendingLaunches`: delete rows with `received_at < nowMs - 24 h`; for each remaining row whose session now exists, replay its observations through `recordLaunch` and delete the row (a provider mismatch deletes it without applying).
- [ ] **Step 4: Run it and see it pass** — same command; 7 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/linker.ts src/lib/telemetry/__tests__/linker-launch.test.ts && git commit -m "feat(linker): record launch observations on sessions, park launches that arrive early"`

---

### Task 5: `POST /api/monitor/launch` and the events route
**Files:** Create `src/app/api/monitor/launch/route.ts`; Modify `src/app/api/monitor/events/route.ts` (POST, lines 37-62: after `processMonitorEvent`, before the response); Test `src/lib/telemetry/__tests__/launch-route.test.ts`
**Interfaces:** Consumes: `sanitizeLaunch`, `recordLaunch`, `getSession`. Produces: `POST /api/monitor/launch` → `201 { success: true, data: { result: "stored" | "unchanged" | "parked" } }`; `400 { code: "INVALID_INPUT" }`; `409 { code: "PROVIDER_MISMATCH" }`. The events route records a `session_start` launch on the session that event created, under that row's provider. It does not consult the Grok roster: a Grok hook copy keeps its launch on the raw-id row and Task 6 moves it (the roster needs `events.jsonl`, which may not exist yet, and caches for 2 s).
- [ ] **Step 1: Write the failing tests** (pattern of `src/app/api/__tests__/machine-scope-routes.test.ts`; temp `GROK_SESSIONS_DIR`):
```ts
it("stores launch info and drops unknown keys", async () => {
  const res = await launchPost(req({ provider: "openai", session_id: "codex:c1", launch: { started_at: T0, hc_terminal_id: "t1", CLAUDE_CODE_MESSAGING_TOKEN: "SEKRET" } }));
  expect(res.status).toBe(201); expect((await res.json()).data.result).toBe("parked");
  expect(JSON.stringify(rawPendingRows())).not.toContain("SEKRET");
});
it("rejects unknown provider, empty or oversized session id, missing launch, fractional started_at", ...)   // 400 each
it("answers 409 PROVIDER_MISMATCH when the session exists under another provider", ...)
it("session_start with launch records it on the session the event created", async () => {
  await eventsPost(req({ agent_id: "s1", session_id: "s1", event_type: "session_start", launch: { started_at: T0, claude_pid: 700 } }));
  expect(JSON.parse(db.getSession("s1", "local")!.metadata!).launch.claude_pid).toBe(700);
});
it("a Grok hook copy's launch stays on the raw-id session whatever the roster says", async () => {
  // once with an empty GROK_SESSIONS_DIR, once with <root>/proj/g1/events.jsonl present
  await eventsPost(req({ agent_id: "g1", session_id: "g1", event_type: "session_start", launch: { started_at: T0 } }));
  expect(JSON.parse(db.getSession("g1", "local")!.metadata!).launch.started_at).toBe(T0);
  expect(db.getSession("grok:g1", "local")).toBeFalsy(); expect(rawPendingRows()).toEqual([]);
});
it("a malformed launch never fails the event", ...)   // 201 and event stored
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/launch-route.test.ts` → route module not found / metadata `null`.
- [ ] **Step 3: Implement.** Launch route validates `provider ∈ {"anthropic","openai","xai","google"}`, `session_id` string 1–200 chars and `launch` via `sanitizeLaunch`, then maps the `recordLaunch` result to the statuses above. Events route: after `processMonitorEvent`, `if (body.event_type === "session_start" && body.launch)` inside its own `try/catch` (swallow): sanitize, `sid = body.session_id || body.agent_id`, `recordLaunch(getSession(sid, LOCAL_MACHINE_ID)?.provider ?? "anthropic", sid, launch)`.
- [ ] **Step 4: Run it and see it pass** — same command; 6 passed. Also `npx vitest run src/app/api/__tests__/machine-scope-routes.test.ts`.
- [ ] **Step 5: Commit** — `git add src/app/api/monitor/launch/route.ts src/app/api/monitor/events/route.ts src/lib/telemetry/__tests__/launch-route.test.ts && git commit -m "feat(api): POST /api/monitor/launch and launch forwarding from session_start events"`

---

### Task 6: Linker, session level (`runLinker` part 1)
**Files:** Modify `src/lib/telemetry/linker.ts`; Test `src/lib/telemetry/__tests__/linker-sessions.test.ts`
**Interfaces:** Consumes: `setAgentLink`, `setAgentFields` (`@/lib/telemetry/store`); `getDb`, `getAgent` (`@/lib/db`); `LOCAL_MACHINE_ID`; `grokHookSessionIds` (`@/lib/monitor/grok-live`); `recordLaunch`, `drainPendingLaunches`, `launchObservations`. Produces:
```ts
export function runLinker(nowMs: number): number;   // agent link rows written this run
export const LINK_LOOKBACK_MS = 7 * 86_400_000;
export const PARENT_QUIET_MS = 5 * 60_000;
export const SETTLE_MS = 15_000;
```
Rules (non-obvious parts only). Everything is local-machine rows; one `SELECT` per table, joined in memory.
- **Order of a run:** `drainPendingLaunches`, adopt Grok launches, collect children and parents, propose, apply.
- **Grok hook copies.** A local `anthropic` session is a hook copy when a local `xai` session `grok:<id>` exists or `grokHookSessionIds()` lists its id. A copy is never a child and never a parent. Adoption: for each local `xai` session `grok:<raw>` without `metadata.launch`, replay the observations of the copy `<raw>` through `recordLaunch("xai", "grok:<raw>", …)`. Plan 4a's `ensureTelemetrySession` keeps metadata keys it does not own (its Task 1 test preserves `launch`), so the two writers do not collide. A local `anthropic` child younger than `SETTLE_MS` waits one tick, so a copy is recognised before it can be linked. A copy recognised only after that keeps the link it was given; it carries no calls.
- **Children:** main agents (`type = 'main'`) of sessions with `started_at >= nowMs - LINK_LOOKBACK_MS`, filtered with `COALESCE(launch_method, 'unknown') NOT IN ('agent_tool', 'native_subagent')` (the new columns default to NULL), excluding hook copies, `google` ids not shaped `agy:<hex16>`, and final rows (`link_quality = 'exact' AND link_parent_agent_id IS NOT NULL`). Everything else is re-evaluated every tick. A child's evidence is its original observation, `metadata.launch`.
- **Parents:** sessions with `updated_at >= (earliest child start) - PARENT_QUIET_MS`, whatever their own start date, minus hook copies. `obsAt(P, t)` = P's latest observation with `started_at <= t`; if there is none, its earliest with `started_at <= t + LINK_SKEW_MS`, marked skew-only. `aliveAt(P, t)` = P started by `t + LINK_SKEW_MS` (`sessions.started_at` or its first observation), `P.updated_at >= t - PARENT_QUIET_MS`, and not (`status = 'completed'` and `ended_at < t - PARENT_QUIET_MS`). A parent silent for longer than `PARENT_QUIET_MS` before `t` (a script that starts a child late in a long Bash call) links on the tick after its next event. `updated_at` moves on every hook event, watcher write and `SessionEnd` but not on the stale sweep; `abandonStaleSessions` marks an orchestrator blocked in a long Bash call `abandoned`, and reactivation keeps that `ended_at` (`ensureSession`, `src/lib/db.ts:400-401`), so `abandoned` and the `ended_at` of a non-completed row are ignored.
- **One proposal per child**, from the first arm that finds a parent:
  1. **env** — `launch.claude_code_session_id` is the id of another `anthropic` session that is alive at `t` and not contradicted. Contradicted means both sides reported and differ: the child's `claude_ancestor_pid` vs `obsAt.claude_pid`, or the child's `hc_parent_terminal` vs `obsAt.hc_terminal_id`. Quality `exact`.
  2. **pid** — `anthropic` sessions alive at `t` whose `obsAt.claude_pid === launch.claude_ancestor_pid`.
  3. **herdr** — the child reported `hc_parent_terminal`: sessions of **any provider** alive at `t` whose `obsAt.hc_terminal_id` equals it.
  For 2 and 3 order candidates by (started by `t` before skew-only, later observation first, smaller session id). `exact` only for a single candidate that is not skew-only; otherwise the first candidate, `strong`. `launch_method` is `herdr_child` when the parent's terminal equals the child's `hc_parent_terminal`, else `exec_child`.
- **Transition (the only write path, shared with Task 7).** With rank `exact > strong > guess`: no stored link → write. Same parent session → write only to raise the rank or to add a `link_parent_agent_id` where it is NULL; a placed agent is never cleared and the rank never lowered. Different parent session → write only when the new rank is strictly higher (the agent then comes from the new placement or is NULL). Equal rank keeps the stored session.
- **Cycle check on every proposal:** walk up from the proposed parent session through each session's main agent `link_parent_session_id` with a visited set (no hop cap); reject when the walk reaches the child's session or parent equals child.
- `setAgentFields(agentId, { herdr_terminal: launch.hc_terminal_id }, LOCAL_MACHINE_ID)` for every child that reported one (not counted in the return).
- [ ] **Step 1: Write the failing tests.** Helpers: `seedParent(id, { provider?, pid, terminal, startedAt, updatedAt?, status?, endedAt?, machine? })` (session + main agent + `recordLaunch`), `seedChild(provider, id, launch, startedAt)`, `resume(id, launch)`. Each test asserts `getAgent(childAgentId, "local")` link columns:
```ts
it.each(["openai", "xai", "google"])("exec child via inherited CLAUDE_CODE_SESSION_ID is exact at session level (%s)")   // exec_child, exact, parent_agent null
it("NULL launch_method rows are candidates")                              // assert the seeded agent's four link columns are NULL before the run
it("own session id in env is not a parent; claude -p falls back to the pid chain")        // C.launch.claude_code_session_id === "C", ancestor pid 500 → P exact; never C→C
it("several sessions share one claude pid: the latest observation at or before the child wins, strong")   // P1 at T0, P2 at T0+1000, child T0+1500 → P2
it("a session that started after the child, inside the skew, loses to one that started before")          // P1 at T0, P2 at T0+3500, child T0+2500 → P1, strong
it("Herdr: one session on the parent terminal is exact herdr_child; two are strong")
it("a Codex session that reported the terminal is an eligible Herdr parent")                // seedParent provider "openai", child anthropic
it("stale env loses to valid pid evidence")                // env names live P_old (pid 500); child ancestor pid 900; P2 has pid 900 → P2 exact, exec_child
it("env naming a session that ended before the child start is ignored")                     // completed, ended 1 h earlier → no link
it("a parent abandoned by the stale sweep still matches; so does a reactivated one with a stale ended_at")   // Review Focus 3
it("a never-ended session last heard from days ago does not match a reused pid")
it("a child spawned by a resumed parent matches the resume observation, not the old process")   // resume(P, { pid 900, started T0+50_000 }); ancestor 900 → P exact; ancestor 500 at that time → no link
it("a month-old orchestrator that is still active is an eligible parent")
it("a parent on another machine never matches")
it("a cycle is refused at any depth")                      // 20 sessions linked upward from C; C's env names the top one → not written
it("agent_tool and native_subagent agents are untouched")  // incl. a plan 4b shaped agy:cccccccccccccccc (native_subagent, exact, both parent fields agy:aaaaaaaaaaaaaaaa) whose launch names a live Claude session: all four fields unchanged, return 0
it("an equal-rank pick for another parent keeps the stored session; a higher-rank one replaces it")
it("returns 0 and writes nothing on the second run")
it("sets herdr_terminal from launch.hc_terminal_id")
it("a Grok launch posted before events.jsonl exists reaches grok:<id>; the copy is neither child nor parent", async () => {   // Review Focus 4
  await eventsPost(req({ agent_id: "g1", session_id: "g1", event_type: "session_start", launch: { started_at: T0, claude_code_session_id: "P", claude_pid: 500 } }));   // empty GROK_SESSIONS_DIR, roster cached empty
  expect(runLinker(T0 + 5_000)).toBe(0);                                        // settling: the copy is not linked
  mkdirp(join(root, "proj", "g1")); writeFileSync(join(root, "proj", "g1", "events.jsonl"), "");
  db.createSession({ id: "grok:g1", ... }, "xai"); createMainAgent("grok:g1");  // what plan 4a's ingest does; clock moved past the 2 s roster cache
  runLinker(T0 + 60_000);
  expect(getAgent("grok:g1", "local")).toMatchObject({ launch_method: "exec_child", link_quality: "exact", link_parent_session_id: "P" });
  expect(getAgent("g1", "local")!.link_parent_session_id).toBeNull();
  expect(getAgent("codex:other", "local")!.link_parent_session_id).not.toBe("g1");   // child with ancestor pid 500 never picks the copy
});
it("a google session whose id is not agy:<hex16> is never a child")
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/linker-sessions.test.ts` → `runLinker is not a function`.
- [ ] **Step 3: Implement `runLinker(nowMs): number`** in `linker.ts` per the rules above, with private helpers `obsAt`, `aliveAt`, `propose`, `applyProposal` and `wouldCycle` (no per-child queries beyond `getAgent`).
- [ ] **Step 4: Run it and see it pass** — same command; all passed. Also re-run `linker-launch.test.ts` and `launch-route.test.ts`.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/linker.ts src/lib/telemetry/__tests__/linker-sessions.test.ts && git commit -m "feat(linker): resolve parent sessions from env, pid chain and Herdr terminal"`

---

### Task 7: Linker, agent placement, window fallback and one-sided Herdr
**Files:** Modify `src/lib/telemetry/linker.ts`; Test `src/lib/telemetry/__tests__/linker-agents.test.ts`
**Interfaces:** Consumes: `tool_steps` rows via `upsertToolStep` (`@/lib/telemetry/store`, tests) and one `SELECT` on `tool_steps` per run (code). Produces: `runLinker` also sets `link_parent_agent_id` and proposes fallback links through Task 6's transition and cycle check. New exports:
```ts
export const OPEN_STEP_MAX_MS = 2 * 3_600_000;
export const HERDR_BOOT_MS = 60_000;
export function stepCommand(inputPreview: string | null): string | null;
export function invokesCli(command: string | null, names: readonly string[]): boolean;
```
Rules:
- **Window.** `containsStart(step, t, graceMs)`: `started_at <= t + LINK_SKEW_MS` and either `ended_at >= t - graceMs`, or `ended_at IS NULL` with `outcome IN ('running','unknown')` and `t - started_at <= OPEN_STEP_MAX_MS`. `graceMs` is `LINK_SKEW_MS` for an exec child and `HERDR_BOOT_MS` for a Herdr child (`hc run --bg` returns before the child's hook fires; without `--bg` the step is still open).
- **`stepCommand` / `invokesCli`.** Plan 2 stores a Bash step's `input_preview` as the masked JSON of the tool input (`{"command": …, "description": …}`, capped at 2,000 characters). `stepCommand` returns its `command` string; for a capped preview that no longer parses, the text after `/"command"\s*:\s*"/` (Python `json.dumps` writes a space after `:`) with JSON escapes undone; `null` when there is no command. `invokesCli` splits the command into shell segments at unquoted `;`, `&&`, `||`, `|` and newlines, and at `$(` and backticks. A segment matches when, after leading `NAME=value` words and the wrappers `env`, `nohup`, `time`, `command`, `exec`, its first word's basename is one of `names`; the string given to `bash|sh|zsh -c` (or `-lc`) is parsed the same way. `null` never matches. A private `mentions(text, words)` is a whole-word test on raw preview text, used only for Herdr, where the tool name and input shape depend on the parent's provider.
- **Placement** (parent session known). `exec_child` with an `anthropic` parent: among that session's `Bash` steps containing `t`, exactly one distinct `agent_id` → `link_parent_agent_id`; none or several → NULL. `herdr_child` with a parent of any provider: the same over that session's steps of any tool whose `input_preview` mentions `hc` or `herdr-app`, with the Herdr grace. Placement never changes `link_quality`.
- **Window fallback** (no proposal from Task 6). Eligible children are plausible headless starts only: `openai` with `sessions.entrypoint = 'codex-exec'`, `xai` with `entrypoint = 'headless'`, `google` sessions `agy:<hex16>` (plan 4b stores no headless marker). Candidate steps: `anthropic` `Bash` steps, not from a hook copy, containing `t`, with `invokesCli(stepCommand(input_preview), [cli])` for `codex`, `grok` or `agy`. Compare the child cwd (`launch.cwd ?? sessions.cwd`) with the step's session cwd: *match*, *unknown* (either side empty) or *mismatch*. Any match → keep only matches: one session → `exec_child`, `strong`, then placement; several → the session of the latest-starting matching step, `guess`, agent = that step's agent. No match but some unknown → the latest-starting unknown step, `guess`, even when it is the only one (the cap for an unavailable cwd, which is every Antigravity child). Only mismatches → no link.
- **One-sided Herdr** (the child reported its own `hc_terminal_id` `C`, no proposal yet). Candidate steps: steps of any other local session and any tool, not from a hook copy, containing `t` with the Herdr grace, whose `input_preview` mentions `hc` or `herdr-app` and whose `input_preview` or `result_preview` mentions `C`. Exactly one distinct session → `herdr_child`, `strong`, agent = the step's agent. Anything else → no link: an interactively opened terminal is a standalone session.
- [ ] **Step 1: Write the failing tests** (helper `bash(sessionId, agentId, command, { startedAt, endedAt?, outcome?, result? })` seeds a `Bash` step whose `input_preview` is `JSON.stringify({ command, description: "d" })`; commands are synthetic, e.g. `"codex exec -m x -"`, `"ls"`):
```ts
it("one agent's Bash window containing the child start places the child; the session quality stays exact")
it("two different agents' windows both fit: agent stays NULL, session link stays exact")
it("two overlapping Bash calls by the same agent still place that agent")
it("running Bash step contains the child start")               // Review Focus 3: ended_at null, outcome 'running', started 5 min before
it("an open step older than OPEN_STEP_MAX_MS does not count"); it("a step that ended 3 s before the child start does not fit")
it("a later tick places the agent once the step appears; the row is then final and the next run returns 0")
it("stepCommand reads the command out of a whole or a capped Bash preview", () => {
  expect(stepCommand('{"command":"codex exec \\"a b\\"","description":"d"}')).toBe('codex exec "a b"');
  expect(stepCommand('{"command":"cd /w && codex exec ' + "x".repeat(1970))!.startsWith("cd /w && codex exec x")).toBe(true);   // cut mid-string by the cap
  expect(stepCommand('{"command": "cd /w && codex exec ' + "x".repeat(1967))).toBe("cd /w && codex exec " + "x".repeat(1967));  // capped Python json.dumps preview
  for (const none of [null, "", '{"description":"d"}', "codex exec"]) expect(stepCommand(none)).toBeNull();
});
it("invokesCli", () => {
  for (const yes of ["codex exec -m x -", "cd /w && FOO=1 codex exec", "env A=1 nohup codex exec", "/opt/bin/codex exec", "ls; codex --search exec", 'bash -lc "codex exec -"'])
    expect(invokesCli(yes, ["codex"])).toBe(true);
  for (const no of ["echo codex", "cat codex.md", 'git commit -m "run codex"', 'echo "a; codex exec"', "# codex", "xcodex exec", null])
    expect(invokesCli(no, ["codex"])).toBe(false);
});
it("headless grok child with no launch: one Bash call invoking grok in the same cwd → exec_child strong, placed")
it("an interactive session is never fallback-linked")          // a Codex session whose entrypoint is not "codex-exec"; a Grok session whose entrypoint is not "headless"
it("a native child is never fallback-linked")                  // a plan 4b shaped agy native child with competing launch metadata AND an overlapping `agy -p` Bash window keeps all four link fields
it("a single candidate in another cwd is not linked")
it("two sessions fit and one shares the cwd → strong")
it("two sessions share the cwd → the later step, guess; never the cwd-mismatched session whose step started last")
it("an unknown cwd caps the link at guess, even for a single candidate")        // agy child
it("a guess is replaced when a stronger signal arrives", () => {                  // Review Focus 5
  runLinker(T1); expect(link()).toMatchObject({ link_quality: "guess", link_parent_session_id: "P1" });
  recordLaunch("openai", "codex:c1", { started_at: T0, claude_code_session_id: "P2" }); runLinker(T2);
  expect(link()).toMatchObject({ launch_method: "exec_child", link_quality: "exact", link_parent_session_id: "P2", link_parent_agent_id: null });   // P1's agent is gone
});
it("a weaker fallback facing an exact session link changes nothing")
it("a fallback pick that would close a cycle is refused")
it("one-sided Herdr: an `hc run` step that names the child's terminal → herdr_child strong under that agent")   // once a Claude Bash step, once another provider's step with another tool name
it("Herdr placement: the parent's `hc run` step that ended 30 s before the child start places its agent; one that ended 2 min before does not")
it("one-sided Herdr: no step names the terminal, or two sessions do → no link")
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/linker-agents.test.ts` → `invokesCli` is not exported; `link_parent_agent_id` assertions fail (null).
- [ ] **Step 3: Implement** `stepCommand` (matching `/"command"\s*:\s*"/` for capped previews), `invokesCli`, placement, the fallback and the one-sided rule inside `runLinker` (shared helper `containsStart(step, t, graceMs)`); every proposal goes through `applyProposal`.
- [ ] **Step 4: Run it and see it pass** — same command; all passed; plus `linker-sessions.test.ts` still green.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/linker.ts src/lib/telemetry/__tests__/linker-agents.test.ts && git commit -m "feat(linker): place children under the launching agent; window fallback and one-sided Herdr"`

---

### Task 8: Linker tick
**Files:** Modify `src/lib/telemetry/linker.ts`, `src/instrumentation.ts` (lines 8-19); Test `src/lib/telemetry/__tests__/linker-tick.test.ts`
**Interfaces:** Produces: `export function startLinker(opts?: { intervalMs?: number; firstDelayMs?: number; run?: (nowMs: number) => number }): () => void` (returns a stop function). Defaults 60_000 / 15_000 / `runLinker`. One scheduler per process (contract): while one is running, another `startLinker()` call starts nothing and returns the same stop function. The timer is the linker's own, in every runtime, independent of which provider watchers are mounted (contract, "Launch info").
- [ ] **Step 1: Write the failing tests** (`vi.useFakeTimers()`):
```ts
it("first run after firstDelayMs then every intervalMs; a throwing run does not stop the loop; stop() clears", () => {
  const run = vi.fn().mockImplementationOnce(() => { throw new Error("boom"); }).mockReturnValue(0);
  const stop = startLinker({ run, firstDelayMs: 15_000, intervalMs: 60_000 });
  vi.advanceTimersByTime(14_999); expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1); expect(run).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(60_000); expect(run).toHaveBeenCalledTimes(2);
  stop(); vi.advanceTimersByTime(600_000); expect(run).toHaveBeenCalledTimes(2);
});
it("a second start while running adds no timer", () => { const a = startLinker({ run }); const n = vi.getTimerCount(); expect(startLinker({ run })).toBe(a); expect(vi.getTimerCount()).toBe(n); });
it.each([["without ~/.codex/sessions", false], ["with it", true]])("register() starts one linker %s", async (_name, mounted) => {
  // CODEX_HOME → a temp dir with or without sessions/; every other starter instrumentation.ts imports is vi.mock'ed to a no-op; real temp DB
  recordLaunch("openai", "codex:c1", A); db.createSession({ id: "codex:c1", ... }, "openai");     // parked, then the row appears
  await register(); const n = vi.getTimerCount(); await register(); expect(vi.getTimerCount()).toBe(n);
  vi.advanceTimersByTime(15_000);
  expect(launchObservations(db.getSession("codex:c1", "local")!.metadata)).toEqual([A]);          // the tick ran from the real entry point
});
it("register() starts no linker outside the nodejs runtime")
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/linker-tick.test.ts` → `startLinker is not a function`.
- [ ] **Step 3: Implement `startLinker`** with `setTimeout` for the first run then `setInterval`, both `.unref?.()`, each run in `try/catch` logging `[linker]`, and a module-level handle for the single scheduler. In `instrumentation.ts` add `const { startLinker } = await import("@/lib/telemetry/linker"); startLinker();` after the forwarder start.
- [ ] **Step 4: Run it and see it pass** — same command; 5 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/linker.ts src/instrumentation.ts src/lib/telemetry/__tests__/linker-tick.test.ts && git commit -m "feat(linker): run the linker every 60 s from instrumentation"`

---

### Task 9: Codex SessionStart hook
**Files:** Create `hooks/codex-telemetry-hook.py`; Test `hooks/tests/test_codex_telemetry_hook.py`
**Interfaces:** Consumes: `launch_info.collect_launch`, `launch_info.post_launch`. Produces: `hooks/codex-telemetry-hook.py` with `def build_post(payload: dict, env, now_ms: int) -> dict | None` returning `{"provider": "openai", "session_id": "codex:<id>", "launch": {...}}`, and `main()` that always exits 0 with **empty stdout** (Codex may inject SessionStart stdout as model context). Registered under `SessionStart` only. `<id>` is the payload key Task 1 proved equal to the rollout's `session_meta` id (`session_id` unless Task 1 says otherwise); the `codex:` prefix is the one `sessionIdFor` produces (`src/lib/providers/codex-ingest.ts:36` today; plan 3 Task 2 moves it to `codex-rollout.ts`).
- [ ] **Step 1: Write the failing tests**
```python
def test_session_start_builds_openai_post_with_codex_prefix(self):
    post = hook.build_post({"hook_event_name":"SessionStart","session_id":"th-1","cwd":"/w","source":"startup"},
                           {"CLAUDE_CODE_SESSION_ID":"orch-1","HC_TERMINAL_ID":"t9"}, T0)
    self.assertEqual(post["provider"], "openai"); self.assertEqual(post["session_id"], "codex:th-1")
    self.assertEqual(post["launch"]["claude_code_session_id"], "orch-1"); self.assertEqual(post["launch"]["cwd"], "/w")
    self.assertEqual(post["launch"]["started_at"], T0)
def test_other_events_missing_session_id_and_non_dict_payload_post_nothing(self): ...   # None
def test_messaging_token_and_other_env_never_in_post(self): ...                         # SEKRET absent
def test_main_is_silent_and_exits_zero_even_when_posting_explodes(self):                # patch post_launch to raise; stdout == ""; returns 0
def test_resume_posts_too_and_compact_does_not(self): ...
```
- [ ] **Step 2: Run it and see it fail** — `python3 -m unittest discover -s hooks/tests -p 'test_codex_telemetry_hook.py'` → file not found.
- [ ] **Step 3: Implement.** `sys.path.insert(0, dirname(abspath(__file__)))`, `import launch_info`; `main()` reads stdin JSON, `build_post`, `launch_info.post_launch(**post)`, swallowing every exception, printing nothing. `build_post` returns `None` unless `hook_event_name == "SessionStart"`, the id is a non-empty string and `source != "compact"`.
- [ ] **Step 4: Run it and see it pass** — same command; `OK`.
- [ ] **Step 5: Commit** — `git add hooks/codex-telemetry-hook.py hooks/tests/test_codex_telemetry_hook.py && git commit -m "feat(hooks): Codex SessionStart hook reports launch info"`

---

### Task 10: Idempotent Codex hook installer and docs
**Files:** Create `scripts/install-codex-hook.py`; Modify `CLAUDE.md` (Key Files, API Routes, Hook sections), `README.md` (line 22 area), `docs/guide.md` (new "Parent links for child processes" subsection under "OpenAI / Codex tracking", ~line 126); Test `hooks/tests/test_install_codex_hook.py`
**Interfaces:** Produces: `def install(hooks_path: Path, command: str) -> bool` (True = file changed) and CLI `python3 scripts/install-codex-hook.py [--codex-home DIR] [--dry-run]` (default `~/.codex`, or `CODEX_HOME`). The command written is `python3 -I -S "<repo>/hooks/codex-telemetry-hook.py"` with `"timeout": 5`.
- [ ] **Step 1: Write the failing tests** (synthetic `hooks.json` with the real structure `{"hooks": {"SessionStart": [{"matcher": "", "hooks": [{"type":"command","command":"a"}]}, {"hooks":[{"type":"command","command":"b","timeout":10}]}]}}`; temp dir with spaces):
```python
def test_appends_a_new_last_group_and_leaves_existing_groups_byte_identical(self):   # stored trust is tied to existing entries
    ...assert groups[:2] == original_groups and len(groups) == 3 and groups[2]["hooks"][0]["command"] contains "codex-telemetry-hook.py" and '-I -S' ...
def test_second_run_changes_nothing(self): assert install(...) is False and file bytes equal
def test_creates_file_when_missing_and_other_events_are_kept(self): ...
def test_malformed_json_is_refused_and_left_alone(self): exit code 2, file bytes equal
def test_backup_written_once_before_the_first_change(self): hooks.json.bak-llm-tracker exists after first install, unchanged after second
def test_dry_run_prints_and_writes_nothing(self): ...
def test_cli_prints_trust_reminder_and_never_prints_other_commands(self): stdout mentions "/hooks" approval, not the text of groups 0-1
```
- [ ] **Step 2: Run it and see it fail** — `python3 -m unittest discover -s hooks/tests -p 'test_install_codex_hook.py'` → `FileNotFoundError` for the script.
- [ ] **Step 3: Implement** `install` (own entry = any hook whose command contains `codex-telemetry-hook.py`, replaced in place if the path changed, otherwise appended to the end of `SessionStart`), atomic write via temp file + `os.replace`, backup copy on first change. CLI prints what changed and: "Codex only runs hooks you trust. Open `codex`, run `/hooks`, and approve the new SessionStart hook once per machine." Docs: `CLAUDE.md` Key Files gets `src/lib/telemetry/linker.ts`, `hooks/launch_info.py` and `hooks/codex-telemetry-hook.py`, API Routes gets `POST /api/monitor/launch`; `guide.md` documents what each link method and quality means, the install command, the one-time trust approval, the outcome of Task 1's table, and that installing on each machine is the deployment step in Task 14; `README.md` links to it.
- [ ] **Step 4: Run it and see it pass** — same command; 7 passed.
- [ ] **Step 5: Commit** — `git add scripts/install-codex-hook.py hooks/tests/test_install_codex_hook.py CLAUDE.md README.md docs/guide.md && git commit -m "feat(hooks): idempotent Codex hook installer and docs"`

---

### Task 11: Antigravity hook records launch info
**Files:** Modify `hooks/antigravity-invocation.py` (`fresh_state` 241, `load_state` 249-284, `handle` 406-431; `launch_info` is imported lazily on the `pre` path after `sys.path.insert(0, dirname(abspath(__file__)))`, so the post stamp stays ahead of every import), `hooks/ANTIGRAVITY.md`; Test `hooks/tests/test_antigravity_invocation.py` (new class `LaunchInfo`, and the existing `test_documented_fixture_round_trip`). Plan 4b Task 2 rewrites `handle` and adds `calls/hook/` to the usage directory; this task applies before or after it, because it adds only one read before the lock, two state keys, and one publication after everything `handle` already writes
**Interfaces:** Produces: `ANTIGRAVITY_USAGE_DIR/launches.json` = `{"version": 1, "sessions": {"<id16>": {LaunchInfo keys without cwd}}}` (0644, atomic), where `<id16>` is `session_id(salt, conversation)`, the same id as `live.json` `session`. State gains `"launches"` (cap `MAX_LAUNCHES = 256`, oldest dropped) and `"launches_dirty"` (bool). `cwd` is deliberately omitted: the file header promises workspace paths are never stored.
- Collection runs **outside the lock**, on `pre` only: an unlocked read of `state.json` (it is replaced atomically) decides whether this conversation already has an entry; if not, `collect_launch` runs before `locked(...)` is entered, and the entry is stored under the lock only if still absent. The pre stamp is still read under the lock, after collection, so `durationMs` is unaffected.
- Publication runs last, in its own `try/except`, after the state save and the existing `invocations.json`/`live.json` writes: when `launches_dirty` is set or `launches.json` is missing while `launches` is not empty, write the file, clear the flag and save state again. A failed write leaves the flag set, so the next event of either kind republishes.
- [ ] **Step 1: Write the failing tests**
```python
def test_first_pre_of_a_conversation_records_launch_keyed_like_live_json(self):
    env = {**self.env, "CLAUDE_CODE_SESSION_ID":"orch-1","HC_TERMINAL_ID":"t7","CLAUDE_CODE_MESSAGING_TOKEN":"SEKRET-VALUE"}
    self.feed("pre", FIXTURE, T0, env=env)
    launches = json.loads((self.usage_dir/"launches.json").read_text())["sessions"]
    live = json.loads((self.usage_dir/"live.json").read_text())
    self.assertEqual(list(launches), [live["active"][0]["session"]])
    entry = next(iter(launches.values()))
    self.assertEqual(entry["claude_code_session_id"], "orch-1"); self.assertNotIn("cwd", entry); self.assertIn("host", entry)
    self.assertEqual(stat.S_IMODE((self.usage_dir/"launches.json").stat().st_mode), 0o644)
    self.assert_no_private_data(self.usage_dir, self.state_dir)
    for path in self.usage_dir.rglob("*"): self.assertNotIn(b"SEKRET", path.read_bytes())
def test_second_pre_and_every_post_collect_nothing(self): ...            # collect_launch called once; the first started_at is kept
def test_collection_runs_outside_the_lock_and_before_the_pre_stamp(self):
    # the patched collect_launch takes state.lock itself (non-blocking) and records time.time_ns(); the stored pending "t" is later
def test_launches_are_capped_and_survive_state_reload(self): ...          # 300 conversations → 256 entries
def test_a_failed_publication_heals_on_the_next_event(self):
    # atomic_write raises once for launches.json: that event still writes live.json and the pending call; the following post republishes launches.json
def test_subprocess_under_dash_I_dash_S_is_neutral_and_publishes(self):   # run_hook("pre", env with CLAUDE_CODE_SESSION_ID): stdout b"{}\n", stderr b"", launches.json has the entry
def test_launch_capture_failure_does_not_lose_the_call(self):             # collect_launch raises; the pending call is still recorded
```
Update `test_documented_fixture_round_trip`: add `launches.json` to the expected usage-directory listing as it stands (today `["invocations.json", "live.json"]`; with plan 4b applied also `calls`) and assert `launches.json` is `0o644`.
- [ ] **Step 2: Run it and see it fail** — `python3 -m unittest discover -s hooks/tests -p 'test_antigravity_invocation.py'` → `launches.json` missing.
- [ ] **Step 3: Implement** per the two rules above: `collect_launch(os.environ, now_ms=time.time_ns() // 10**6, cwd=None, host=socket.gethostname(), include_cwd=False)` inside `try/except`; `load_state` keeps only well-formed entries (hex16 key, dict) and a boolean flag. Document the file in `hooks/ANTIGRAVITY.md`.
- [ ] **Step 4: Run it and see it pass** — same command; every existing test plus 7 new green.
- [ ] **Step 5: Commit** — `git add hooks/antigravity-invocation.py hooks/ANTIGRAVITY.md hooks/tests/test_antigravity_invocation.py && git commit -m "feat(hooks): Antigravity hook publishes per-conversation launch info"`

---

### Task 12: Linker reads Antigravity launches
**Files:** Modify `src/lib/telemetry/linker.ts`; Test `src/lib/telemetry/__tests__/linker-agy.test.ts`
**Interfaces:** Consumes: `antigravityUsageDirectory`, `readBoundedSnapshot` (`@/lib/providers/antigravity-analytics`), `recordLaunch`. Produces: `export function readAntigravityLaunches(): Record<string, LaunchInfo>` (keys are valid hex16 only). `runLinker` calls it right after the pending drain and records each launch for the existing `google` session `agy:<id16>` that has no `metadata.launch` yet. A missing session is skipped, not parked: the file persists, so a later tick retries.
- [ ] **Step 1: Write the failing tests** (temp `ANTIGRAVITY_USAGE_DIR`):
```ts
it("records launches for agy sessions that exist, skips the rest, ignores bad keys", () => {
  writeFileSync(join(dir, "launches.json"), JSON.stringify({ version: 1, sessions: {
    "0123456789abcdef": { started_at: T0, claude_code_session_id: "orch-1" }, "not-hex": { started_at: T0 }, "fedcba9876543210": { started_at: T0 } } }));
  db.createSession({ id: "agy:0123456789abcdef", ... }, "google");
  runLinker(NOW);
  expect(JSON.parse(db.getSession("agy:0123456789abcdef", "local")!.metadata!).launch.claude_code_session_id).toBe("orch-1");
  expect(db.getSession("agy:fedcba9876543210", "local")).toBeFalsy();     // getSession returns undefined for a missing row
  expect(rawPendingRows()).toEqual([]);
});
it("an unchanged tick leaves the session's sync_seq and updated_at where they were")    // second runLinker with the same file
it("a missing, malformed or oversized launches.json is ignored")
it("the agy child resolves through the inherited session id to exact at session level") // seeded live Claude parent "orch-1"
```
- [ ] **Step 2: Run it and see it fail** — `npx vitest run src/lib/telemetry/__tests__/linker-agy.test.ts` → metadata `null`.
- [ ] **Step 3: Implement** `readAntigravityLaunches` (256 KiB cap, `version === 1`, `sanitizeLaunch` per entry) and the call in `runLinker`.
- [ ] **Step 4: Run it and see it pass** — same command; 4 passed.
- [ ] **Step 5: Commit** — `git add src/lib/telemetry/linker.ts src/lib/telemetry/__tests__/linker-agy.test.ts && git commit -m "feat(linker): ingest Antigravity launch info"`

---

### Task 13: Full verification and a real end-to-end smoke
**Files:** none (fix forward in the owning task's files if anything fails). The smoke uses only temp directories and port 3999; it does not touch the running tracker, `~/.codex/hooks.json` or the named volume.
- [ ] **Step 1:** `python3 -m unittest discover -s hooks/tests -p 'test_*.py'` → all OK.
- [ ] **Step 2:** `npx vitest run src/lib/telemetry src/app/api src/lib/providers` → all green.
- [ ] **Step 3:** `npm test` → all green; `npx tsc --noEmit` → no errors; `npm run lint` → clean.
- [ ] **Step 4: Disposable tracker.** `D=$(mktemp -d); mkdir -p "$D/codex/sessions" "$D/data"; ln -s ~/.codex/auth.json "$D/codex/auth.json"; printf '[features]\nhooks = true\n' > "$D/codex/config.toml"`. Start, in the background and noting its pid: `HUB_URL= LLM_DATA_DIR="$D/data" CODEX_HOME="$D/codex" CLAUDE_PROJECTS_DIR="$D/none" GROK_SESSIONS_DIR="$D/none" ANTIGRAVITY_USAGE_DIR="$D/none" npx next dev -p 3999`. `HUB_URL=` keeps this checkout's collector settings from forwarding smoke rows to the hub. API check: `curl -s -X POST localhost:3999/api/monitor/launch -H 'content-type: application/json' -d '{"provider":"openai","session_id":"codex:smoke","launch":{"started_at":1800000000000}}'` → `{"success":true,"data":{"result":"parked"}}`.
- [ ] **Step 5: Real hook, real rollout.** `python3 scripts/install-codex-hook.py --codex-home "$D/codex"`, then approve the hook once in that home (`CODEX_HOME="$D/codex" codex`, `/hooks`; ask the owner if this session cannot drive the TUI). Seed this Claude session as the parent: `curl -s -X POST localhost:3999/api/monitor/events -H 'content-type: application/json' -d "{\"agent_id\":\"$CLAUDE_CODE_SESSION_ID\",\"session_id\":\"$CLAUDE_CODE_SESSION_ID\",\"event_type\":\"session_start\",\"launch\":{\"started_at\":$(($(date +%s)*1000)),\"claude_pid\":${CLAUDE_PID:-0}}}"`. From this Claude Bash tool run `CODEX_HOME="$D/codex" DOCKER_MONITOR_PORT=3999 codex exec --skip-git-repo-check -s read-only "reply with the single word ok"` (no bypass flag, no `--ephemeral`). Within 90 s (4 s tail, first linker run at 15 s, then every 60 s) `curl -s 'localhost:3999/api/monitor/agents?provider=openai'` must show one `codex:<threadId>` agent with `launch_method: "exec_child"`, `link_quality: "exact"` and `link_parent_session_id` equal to `$CLAUDE_CODE_SESSION_ID` (`strong` through the window only if Task 1 recorded that the trusted hook does not fire). An agent that stays unlinked is a failure: read the parked rows and the hook's payload key before changing code.
- [ ] **Step 6: Clean up.** Stop the dev server by the pid noted in Step 4 and `rm -rf "$D"`. If the approval in Step 5 could not be given, record the smoke as "blocked, not run" in "Verified facts"; it is not a pass.
- [ ] **Step 7: Commit** any fix-forward; otherwise nothing to commit.

---

### Task 14: Deployment acceptance on the three machines (needs the owner's go-ahead)
**Files:** Modify `docs/superpowers/plans/2026-12-10-per-call-05-linking.md` ("Deployment log"). This task changes `~/.codex/hooks.json` and restarts the tracker on the hub (Henry's Mac mini) and both collectors (Auriga, the MacBook). Do not start it until the owner says so for these machines; record the date of that go-ahead in the log. It runs after plans 2, 3, 4a and 4b are deployed (contract order), because the linker links rows they create.
- [ ] **Step 1: Per machine, rebuild.** `docker compose up -d --build` with that machine's own overlay set (its `.env` `COMPOSE_FILE`), then confirm the mounts the linker depends on: the container log has no `[codex-watcher] no ~/.codex/sessions` line, and `[linker]` logs no error in the first two minutes.
- [ ] **Step 2: Per machine, install and trust.** `python3 scripts/install-codex-hook.py`, then `codex` → `/hooks` → approve the new SessionStart hook. Re-run the Claude hook install if `~/.claude/settings.json` points at an old checkout. On Auriga also confirm the Antigravity hook in use is the repo's current `hooks/antigravity-invocation.py`.
- [ ] **Step 3: Per machine, read back locally.** From a Claude Code session on that machine run `codex exec --skip-git-repo-check -s read-only "reply with the single word ok"`; within 90 s `curl -s 'localhost:3789/api/monitor/agents?provider=openai&limit=5'` shows the new `codex:<threadId>` agent as `exec_child` / `exact` under that Claude session.
- [ ] **Step 4: Per collector, read back on the hub.** `curl -s 'http://henrys-mac-mini:3789/api/monitor/agents?machine=<collector id>&session_id=codex:<threadId>'` shows the same four link columns (they travel on the `agents` stream).
- [ ] **Step 5: Log and commit.** One line per machine in "Deployment log": date, installed, trusted, local read-back, hub read-back (yes/no each, no ids). `git add docs/superpowers/plans/2026-12-10-per-call-05-linking.md && git commit -m "docs(plan): record parent-link deployment acceptance"`.
- Done when all three machines have five "yes" entries, or each "no" has an owner-acknowledged reason.

---

## Verified facts (Task 1 fills these in)
Recorded 2026-12-11 on this Mac from a Claude Code Bash tool inside a Herdr terminal (codex-cli 0.175.0, Claude Code 2.1.345, grok 1.0.106). Each launch ran under a `zsh` + `timeout` wrapper, so the launcher pid sat 1-2 hops further up than in a plain Bash tool call (there the chain is `<cli>`, `zsh`, `claude`). Outcome of the "If no" table: every fact holds, so no task changes.
- `codex exec` fires SessionStart with trust bypass (run A): yes (1 probe line, 1 new rollout).
- `codex exec` fires SessionStart untrusted, no bypass (run B): no. The hook is skipped silently (no hook text on stderr); the rollout is still written (1). It does not fire in run A only, so the stop row does not apply.
- `codex exec` fires SessionStart trusted, no bypass (run C): yes (1 probe line, 1 new rollout). Trust came from the TUI's startup dialog "Hooks need review" (`Review hooks`, enter) and landed as one `[hooks.state."…"]` entry with `trusted_hash` in that home's `config.toml`; `/hooks` then showed SessionStart Installed 1, Active 1.
- Codex payload key names; `hook_sid_is_file_id` (run C): `cwd`, `hook_event_name`, `model`, `permission_mode`, `session_id`, `source`, `transcript_path`; `source` = `startup`; `hook_sid_is_file_id` yes for runs A and C, and `session_id` is the only payload key whose hash matches the rollout's `session_meta` `payload.id`. Task 9 keeps `session_id`.
- Codex hook env has `CLAUDE_CODE_SESSION_ID` equal to the launcher's; `launcher_pid_in_chain`; `term_is_launcher`: yes; yes (`CLAUDE_PID` is inherited and equals the launcher, which is in the walk's first 6 hops); yes. All four allowlisted names are set; `CLAUDE_CODE_ENTRYPOINT` is the launcher's `cli`. The hook's own parent `comm` is `codex` (no shell between). The walk from this Bash context reaches pid 1 in 4 hops (`zsh`, `claude`, `herdr-core`, `herdr-core`) in about 30 ms, so a Codex hook's walk is complete well inside 12 hops and 0.3 s.
- `claude -p`: `sid_env_is_payload` / `sid_env_is_launcher`; `claude_pid_is_launcher`; ancestor `comm` names: yes / no (`claude -p` replaces `CLAUDE_CODE_SESSION_ID` with its own id, so the env arm cannot link it); no (`CLAUDE_PID` is the child's own `claude`, which is in the chain); the launcher pid is in the chain (pid arm). Ancestor `comm`s: `claude` (the child), then `zsh`, `claude` (the launcher), `herdr-core`: Claude Code's `comm` is `claude`, so `CLAUDE_COMMS` stays `{"claude"}`. Payload keys `cwd`, `hook_event_name`, `session_id`, `source`, `transcript_path`; child `CLAUDE_CODE_ENTRYPOINT` = `sdk-cli`. Run with `--no-session-persistence` and `--setting-sources ""` plus a temporary `--settings` file.
- `grok -p`: SessionStart reaches the hook; session id key name; `hook_sid_is_file_id`; env booleans; ancestor `comm` names: yes (`source` = `new`); both `session_id` and `sessionId` are sent and both equal the new session directory's name (`hook_sid_is_file_id` yes, 1 new session directory); `sid_env_is_launcher`, `claude_pid_is_launcher`, `term_is_launcher`, `launcher_pid_in_chain` all yes (env inherited; `CLAUDE_CODE_ENTRYPOINT` is the launcher's `cli`); ancestors `grok` (direct parent, no shell), then `zsh`, `claude`, `herdr-core`. Payload keys: `cwd`, `hookEventName`, `hook_event_name`, `permissionMode`, `permission_mode`, `sessionId`, `session_id`, `source`, `timestamp`, `workspaceRoot`. `--trust` is accepted although `grok --help` does not list it.
- `hc get --json`: parses as JSON; key names; `parent` type: yes, one object with 28 keys: `address`, `argv`, `cols`, `created_ms`, `cwd`, `die_with_parent`, `exit_code`, `finished_ms`, `foreground`, `identity`, `keep`, `labels`, `name`, `notify`, `parent`, `pid`, `reason`, `reported`, `rm`, `rows`, `screen`, `signal`, `state`, `status`, `status_ms`, `template`, `title`, `turn`; `parent` is a string. Task 2's argv `["hc","get","--json",<t>]` and key `parent` stand.
- `hc run`: output names the child's address; child `parent` equals the launcher's terminal; child inherits the launcher's `CLAUDE_CODE_SESSION_ID`: yes (`hc run --bg --json` prints `address`, `agent`, `cwd`, `name`, `parent`, `state`, `turn`); yes (in the `hc run` output and in `hc get` of the child); no: an `hc run` child gets none of the caller's environment (no `CLAUDE_CODE_SESSION_ID`, no `CLAUDE_PID`, no caller variables) and its `HC_TERMINAL_ID` is set but is not the launcher's. Herdr children therefore link only through `hc_parent_terminal` (Task 6 arm 3), never through the env arm.
- Task 13 end-to-end smoke (pass / blocked, not run): pass (2026-12-11, codex-cli 0.175.0). Disposable `next dev` on 3999 with temp dirs: the launch API check returned `parked`. The hook was trusted once through the temp home's TUI ("Hooks need review" → Review hooks → `t`; one `trusted_hash`). One real `codex exec … < /dev/null` from a Claude Bash tool printed `ok`, and the hook fired (`hook: SessionStart Completed`). 24 s after the launch, one `codex:<threadId>` agent (the id equals the rollout's `session_meta` id) showed `launch_method` `exec_child`, `link_quality` `exact`, `link_parent_session_id` equal to the launcher's `CLAUDE_CODE_SESSION_ID`, and `link_parent_agent_id` NULL. The messaging token was found in 0 DB files. Ruling F7: one `runLinker` on a copy of the live data (2845 sessions, 3516 agents, 0 tool_steps) took 6.5 ms (then 4.0 and 3.6 ms). Turbopack refuses a worktree whose `node_modules` is a symlink outside the root, so the server ran from a disposable copy (`git archive HEAD` plus an APFS clone of `node_modules`) inside the temp dir.
- Notes for Tasks 13-14: from a Bash tool, `codex exec "<prompt>"` with a prompt argument still waits on stdin ("Reading additional input from stdin...") and never finishes, so give it `< /dev/null`. In a Codex TUI driven through Herdr, `hc send` delivers text as a chat message wrapped in an `<hc from=…>` tag, so type slash commands such as `/hooks` with `hc keys` (one key per character, then `enter`).

## Deployment log (Task 14 fills this in)
- Owner go-ahead (date, machines): 2026-12-11, hub + Auriga + MacBook
- 2026-12-12 MacBook (`henrymacbook-pro`): installed yes, trusted yes, local read-back yes (`exec_child` / `exact`), hub read-back yes (same link columns).
- 2026-12-12 Hub (`henrys-mac-mini`): installed yes, trusted yes, local read-back yes (no Claude ancestor, so `launch_method`, `link_quality` and both parent columns stay null, as the linker writes links only for a found parent), hub read-back n/a (the hub is the local tracker).
- 2026-12-12 Auriga (`auriga-macmini`): installed yes, trusted yes, local read-back yes (all four link columns null, as on the hub; `codex` is not on PATH, so the app-server-daemon release binary ran), hub read-back yes (row present with the same null link columns).

## Self-review
1. **Spec/contract coverage.** Hook allowlist + hostname + cwd on SessionStart (T2, T3); `claude_ancestor_pid` (T2); `hc get` once, 200 ms, skipped when unset/missing (T2); token-never-leaves test (T2, T3, T4, T5, T9, T11); events route → `recordLaunch` (T5); `POST /api/monitor/launch`, `recordLaunch`, `runLinker` on its own 60 s timer (T4-T8); env, pid chain, Herdr two-sided and one-sided, placement, grok/agy fallback, upgrade-only transitions (T1, T6, T7); Codex hook + installer + docs (T9, T10); Antigravity launch info keyed by the HMAC id (T11, T12); Grok as `xai`/`grok:<id>` through adoption of the hook copy's launch (T6); real hook and three-machine acceptance (T13, T14). Native links (`agent_tool`, Codex and Antigravity `native_subagent`) belong to plans 2, 3 and 4b and are only protected here (T6, T7).
2. **Deliberate deviations (flagged).** (a) The ancestor is found by a bounded `ps -o ppid=,comm= -p` walk (~10 ms per hop, measured) instead of one `ps -A` listing (0.17-0.46 s measured on this Mac), the cheaper way to meet the hook budget. (b) An inherited or unproven `HC_TERMINAL_ID` is omitted from the launch instead of reported as the child's own terminal (spec §3 mentions reporting it for `codex exec`): reported as owned, it would make the exec child a second session on the orchestrator's terminal and a grandparent source for `hc get`. (c) Same-agent overlapping Bash calls place that agent. (d) Antigravity launch info omits cwd, to keep that hook's "no workspace paths" promise, so its fallback is capped at `guess`. (e) A fallback candidate whose cwd differs from the child's is dropped, not downgraded: `cd elsewhere && codex exec` without a hook stays unlinked rather than risk claiming an independent session. (f) No Codex ingest file is edited; the `codex:` prefix is pinned by the hook test and the Task 13 smoke. (g) The one-sided Herdr rule and Herdr placement match `hc`/`herdr-app` as whole words in the step preview, not at a command position, because other providers' shell steps have their own input shapes; the child's terminal id in the same step is the corroboration.
3. **Names** match the contract: `LaunchInfo`, `AgentLink`, `recordLaunch`, `runLinker`, `setAgentLink`, `setAgentFields`, `upsertToolStep` (all three from `@/lib/telemetry/store`), link columns.
4. **Review Focus** items each map to a named test (T2, T4, T6, T7).
5. **Proportion.** Code blocks are tests, the one ancestor algorithm, one private DDL (inline) and the Task 1 decision table.

## Contract changes requested
- None to existing names or types. Additions: `src/lib/telemetry/linker.ts` also exports `sanitizeLaunch`, `drainPendingLaunches`, `launchObservations`, `readAntigravityLaunches`, `stepCommand`, `invokesCli`, `startLinker`; `recordLaunch` returns `"stored" | "unchanged" | "parked" | "conflict"` (the contract names no return type); `sessions.metadata.launch_resumes` holds later observations of a resumed session while `metadata.launch` stays the first one, written once; a local-only table `launch_pending` (created lazily, never synced); `hooks/launch_info.py`; `ANTIGRAVITY_USAGE_DIR/launches.json`.
- Please record next to "Link ownership": on `exec_child`/`herdr_child` rows `link_quality` rates the parent-session evidence, and a non-NULL `link_parent_agent_id` is an inferred placement that plan 6 and part 2 label from `launch_method` (spec §3 calls it strong). Raising the placement into `link_quality` would need an exact → strong write, which the contract forbids.
- `setAgentLink` is relied on for: `false` on an identical link and `link_parent_agent_id: null` (both tested in plan 1 Task 5); accepting an equal-quality rewrite that adds an agent id or names the same session; and the contract's "never replaces an exact link with a weaker one". The linker applies its own stricter transition rules first, so the last is a second guard.
- `LaunchInfo.hc_terminal_id` now means "the terminal this agent owns" (omitted when inherited). The type is unchanged.
- Optional, not built: `CODEX_THREAD_ID` is inherited by Codex-in-Codex children but is not in the contract's `ENV_ALLOWLIST`, so exec children of a non-Claude orchestrator link only through a Herdr terminal.

## Review responses
All 13 findings of the Codex review were applied. Where the fix differs from the review's wording:
- **2, 11:** resolved by the contract update of 2026-12-10 (one writer per edge; the linker's own timer). The plan now cites plans 2, 3 and 4b as owners, tests a plan 4b shaped `agy:` native child (T6, T7) and exercises `register()` with and without the Codex mount (T8).
- **4:** fixed by durable reconciliation in the linker, not by a provider flag on the hook: plan 4a and today's Grok live code read hook copies as `anthropic` rows with the raw id, so changing their provider would break them.
- **8:** a cwd mismatch drops the candidate instead of lowering its quality (see deviation e); an unknown cwd is capped at `guess`. Plan 4b creates no shared placeholder session (the `agy:unlinked` of the earlier plan 4 draft is gone), so the exclusion is an id-shape check.
- **9:** the one-sided Herdr link requires the spawning command or its output to name the child's terminal. Time and cwd alone are not used, because an interactively opened terminal looks the same.
- **13:** the three-machine acceptance is a task (T14) but is gated on the owner's go-ahead, since it edits `~/.codex/hooks.json` and restarts deployments on machines this plan's builder may not change unasked.
