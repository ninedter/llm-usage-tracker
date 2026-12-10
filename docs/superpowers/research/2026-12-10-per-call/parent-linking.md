# C4: Linking child agents to the orchestrator session

## Findings (empirical, read-only)

### 1. Environment inheritance (inside Claude Code's Bash tool)
Names present: CLAUDECODE, CLAUDE_CODE_ENTRYPOINT (=cli), CLAUDE_CODE_SESSION_ID, CLAUDE_CODE_CHILD_SESSION, CLAUDE_CODE_SESSION_ATTENDED, CLAUDE_CODE_ENABLE_TELEMETRY, CLAUDE_CODE_MESSAGING_SOCKET, CLAUDE_CODE_MESSAGING_TOKEN (secret, never record), CLAUDE_CODE_EXECPATH, CLAUDE_CODE_CHILD_NOTES_DIR, CLAUDE_PID, CLAUDE_EFFORT, HC_TERMINAL_ID (=t2t), HC_SCOPE, HC_TERMINAL_SOCKET, SECURITYSESSIONID (macOS login, irrelevant). No ANTHROPIC*, CODEX*, OTEL_*, HERDR* variables here.

Key result: CLAUDE_CODE_SESSION_ID equals the orchestrator's transcript session id (verified: ~/.claude/projects/<proj>/<that-id>.jsonl exists). CLAUDE_PID is the claude process pid (63851, the Bash tool's parent). Every process launched from the Bash tool (`codex exec`, `agy -p`, `grok -p`) inherits these, so the child side can read the parent session id directly. HC_TERMINAL_ID is inherited too, but it names the orchestrator's terminal, not the child's.

### 2. Hook today
agent-monitor-hook.py sends only: agent_id/session_id (from the hook payload), event_type, tool_name, summary, content, files_affected, project, entrypoint, cwd. It reads CLAUDE_HOOK_TYPE and CLAUDE_CODE_ENTRYPOINT from env and nothing else. Cheap additions: HC_TERMINAL_ID, HC_SCOPE, CLAUDE_CODE_SESSION_ID (parent link when the hook itself runs in a child Claude), CLAUDE_CODE_CHILD_SESSION, CLAUDE_PID/os.getppid(), and hostname. CLAUDE_CODE_MESSAGING_TOKEN must stay excluded.

### 3. Herdr (hc)
`hc get <addr>` keys: address, argv, cwd, pid, created_ms, finished_ms, exit_code, name, parent, labels (herdr.space, herdr.tab, where), foreground {argv, name (program version), pid}, status {app, state, msg}, records (see below), title, turn. `hc ls --json` lists terminals with agent (claude-code/claude/zsh), cwd, name, parent, status, where.
- `parent` is the address of the spawning terminal, set only for children started via hc (e.g. t19x..t1bz have parent t1v, named fix-*). Interactive terminals have parent null. This is an exact, authoritative link at terminal level.
- `records` on the orchestrator terminal is keyed by Claude Agent-tool subagent ids (ids like a21d04f9..., each with app, state, title). So Herdr itself tracks in-transcript subagents; ids match Claude subagent agentIds (to be confirmed against C1).
- Model is not exposed; `status.app` and `foreground.argv` give the program only (claude, codex, ...). Model comes from the child's own transcript/rollout.
- A child's own env contains its own HC_TERMINAL_ID, which maps to hc get -> parent -> parent's foreground.pid. The terminal's session id is not in hc; join via cwd + time, or via the Claude hook payload carrying HC_TERMINAL_ID (see scheme).
- Caveat: parent is a terminal, not a session. An orchestrator terminal may host several sessions over time (/clear, resume); resolve to the session active at child created_ms.

### 4. Codex
session_meta fields: id, session_id, timestamp, cwd, originator, cli_version, source, thread_source, model_provider, runtime_workspace_roots, git, context_window, account ids. No env, no pid, no terminal info.
Distribution over the latest 300 rollouts: source "cli"/originator codex-tui (26); "vscode"/Codex Desktop (12); `{"subagent":{"other":"guardian"}}` (38); `{"subagent":{"thread_spawn":{parent_thread_id, depth, agent_path,...}}}` (9, Codex-internal subagents: exact parent link inside Codex); "exec"/codex_exec (1). So `codex exec` is identifiable (source=exec) but records NO parent. ~/.codex/hooks.json already runs third-party hooks (gk ai hook, an orca-agent hook script); the tracker can add a Codex hook that reads env (CLAUDE_CODE_SESSION_ID, HC_TERMINAL_ID, CLAUDE_PID) from the inherited environment.

### 5. agy and grok
- agy: ~/.gemini/antigravity-cli/{conversations/<uuid>.db, conversation_summaries.db, history.jsonl, cli.log, daemon}. conversation_summaries has parent_conversation_id, nesting_depth, group_id, workspace_uris, agent_name, source (all empty/0 in all 64 rows here), so no parent info for `agy -p`; history.jsonl has display, timestamp, type, workspace. Link by cwd/workspace + time only.
- grok: ~/.grok/process-records/<host>/<pid>.json has pid, start_stamp, started_at, entrypoint ("headless" for -p), version, process_role. sessions/ is keyed by URL-encoded cwd (+ session_search.sqlite); active_sessions.json empty. No parent pid, no env. Link via pid/started_at (match to process tree) + cwd.

### 6. Process ancestry
This shell: zsh(90430) -> claude(63851) -> zsh(1230, Herdr terminal shell, pid in hc get) -> Herdr. Walking ppid from a `codex exec`/`grok -p`/`agy -p` launched from the Bash tool reaches the claude pid reliably while the child is alive, and CLAUDE_PID gives the same without walking. Limits: only works live (reparented to launchd 1 after parent exit or when detached with nohup/setsid), pid reuse, collector must run on the same host, and the tracker runs in Docker, so it can only do this inside the hook/wrapper on the host. For Herdr-spawned agents the child's ancestry goes to the Herdr daemon, never the orchestrator: ancestry is useless there.

## Ranked linking scheme

(a) Claude Agent tool (in-transcript subagents): exact. Signal: transcript structure (<session>/subagents/**, agent ids, sidechain parent uuid) and PreToolUse/SubagentStop hook on tool_name=Agent/Task. Fallback: Herdr records ids on the orchestrator terminal. Label "exact".

(b) `codex exec` / `agy -p` / `grok -p` from the Bash tool:
 1. Best: inherited env. A host-side wrapper/hook (Codex hook; shell function or the orchestrator's Bash PreToolUse hook rewriting nothing but logging) records {child pid, CLAUDE_CODE_SESSION_ID, CLAUDE_PID, cwd, start time}. Even simpler and passive: the Claude PostToolUse hook for Bash already knows session_id and cwd/time; add a pid-to-session map by scanning `ps` descendants of CLAUDE_PID at hook time. Codex: Codex hooks inherit env so session id is exact. Label "exact" when env/pid proves it (Codex), "strong" for grok (process-record pid matched to descendant of CLAUDE_PID).
 2. Fallback: same cwd + child start within a Bash tool call window (PreToolUse to PostToolUse) of one orchestrator session, and command text names the CLI. Label "strong" if a single candidate session, else "guess".
 agy has no pid/parent field: use fallback window matching only -> "strong" if unique, "guess" otherwise.

(c) Herdr-started agents (`hc run`, herdr-app do tab.new/pane.split):
 1. Best: hc get <child terminal> `parent` = orchestrator terminal address, then resolve to the session by orchestrator hook payloads that carry HC_TERMINAL_ID (add it to the hook) and the child's created_ms. Child session found via its own env HC_TERMINAL_ID (hook/Codex hook) or foreground.pid/cwd. Label "exact" for terminal link when parent is set and the terminal has one orchestrator session; "strong" if the session is chosen by time among several.
 2. Fallback: same cwd/`where` label (herdr.space/tab) + start time right after the orchestrator's Bash call that ran `hc run`/`herdr-app`. Label "guess" (but "strong" when the orchestrator's command text contains the child's terminal address or name).
 Process ancestry: do not use.
 Interactively opened terminals (parent null) are standalone sessions, not children.

## Implementation notes
- Add to the hook body: terminal_id (HC_TERMINAL_ID), claude_session_id (CLAUDE_CODE_SESSION_ID), claude_pid, host. Add same fields in a Codex hook. Persist `parent_session_id`, `link_method`, `link_confidence` per session.
- Poll `hc ls --json` on the host (not from Docker) for the terminal parent map; sync it to the hub with the other collector snapshots.
- Verify before shipping: Herdr records ids vs Claude agent ids; whether `hc run` sets a parent env var in the child (not observable without starting a terminal).
