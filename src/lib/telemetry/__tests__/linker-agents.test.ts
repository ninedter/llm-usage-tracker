import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AgentLink, DbProvider, LaunchInfo, SessionRecord, ToolStepRow } from "@/types";

const T0 = 1_800_000_000_000;
const NOW = T0 + 60_000;
let db: typeof import("@/lib/db");
let linker: typeof import("@/lib/telemetry/linker");
let store: typeof import("@/lib/telemetry/store");
let stepSeq = 0;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "linker-agents-"));
  vi.stubEnv("LLM_DATA_DIR", dir);
  mkdirSync(join(dir, "grok"));
  mkdirSync(join(dir, "agy"));
  vi.stubEnv("GROK_SESSIONS_DIR", join(dir, "grok"));
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", join(dir, "agy"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  db = await import("@/lib/db");
  linker = await import("@/lib/telemetry/linker");
  store = await import("@/lib/telemetry/store");
});

beforeEach(() => {
  vi.setSystemTime(NOW);
  db.getDb().exec("SAVEPOINT fixture");
});
afterEach(() => { db.getDb().exec("ROLLBACK TO fixture; RELEASE fixture"); });
afterAll(() => {
  db.getDb().close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

type Parent = {
  provider?: DbProvider; pid?: number; terminal?: string; startedAt?: number;
  updatedAt?: number; cwd?: string; entrypoint?: string;
  status?: SessionRecord["status"]; endedAt?: number | null; machine?: string;
};

function seedSession(id: string, provider: DbProvider, startedAt: number, opts: Parent = {}) {
  const machine = opts.machine ?? "local";
  db.createSession({
    id, started_at: startedAt, project: "fixture", cwd: opts.cwd ?? "/fixture",
    entrypoint: opts.entrypoint ?? "cli", status: opts.status ?? "active",
    ended_at: opts.endedAt ?? null, metadata: null,
  }, provider, { id: machine, label: null });
  db.createAgent({
    id, session_id: id, type: "main", parent_agent_id: null, subagent_type: null,
    description: "", status: "idle", current_tool: null, started_at: startedAt, ended_at: null, metadata: null,
  }, machine);
}

function seedParent(id: string, opts: Parent = {}) {
  const started = opts.startedAt ?? T0;
  const machine = opts.machine ?? "local";
  const provider = opts.provider ?? "anthropic";
  seedSession(id, provider, started, opts);
  const launch: LaunchInfo = { started_at: started, claude_pid: opts.pid, hc_terminal_id: opts.terminal };
  if (machine === "local") linker.recordLaunch(provider, id, launch, machine);
  else db.updateSession(id, { metadata: JSON.stringify({ launch }) }, machine);
  db.getDb().prepare("UPDATE sessions SET updated_at = ? WHERE machine_id = ? AND id = ?")
    .run(opts.updatedAt ?? NOW, machine, id);
}

function seedChild(
  provider: DbProvider, id: string, launch: Partial<LaunchInfo> | null, startedAt = T0 + 2_500,
  opts: Parent = {},
) {
  seedSession(id, provider, startedAt, opts);
  if (launch) linker.recordLaunch(provider, id, { started_at: startedAt, ...launch }, "local");
}

function tick(at = NOW) {
  vi.setSystemTime(at);
  return linker.runLinker(at);
}

function edge(parent: string, quality: AgentLink["link_quality"] = "exact",
  method: AgentLink["launch_method"] = "exec_child", placement: string | null = null): AgentLink {
  return { link_parent_session_id: parent, link_parent_agent_id: placement, launch_method: method, link_quality: quality };
}

const empty = { link_parent_session_id: null, link_parent_agent_id: null, launch_method: null, link_quality: null };
function agent(id: string) { return db.getAgent(id, "local"); }

type BashOpts = {
  startedAt: number; endedAt?: number | null; outcome?: ToolStepRow["outcome"]; result?: string | null;
  tool?: string; provider?: DbProvider; sourceRef?: string | null;
};

function bash(sessionId: string, agentId: string, command: string, opts: BashOpts) {
  const started = opts.startedAt;
  const ended = opts.endedAt ?? null;
  store.upsertToolStep({
    provider: opts.provider ?? "anthropic",
    step_id: `bash-${++stepSeq}`,
    session_id: sessionId,
    agent_id: agentId,
    call_id: null,
    turn_id: null,
    tool_name: opts.tool ?? "Bash",
    mcp_server: null,
    skill: null,
    child_agent_id: null,
    started_at: started,
    ended_at: ended,
    duration_ms: null,
    duration_source: null,
    outcome: opts.outcome ?? (ended == null ? "running" : "ok"),
    exit_code: null,
    input_preview: JSON.stringify({ command, description: "d" }),
    result_preview: opts.result ?? null,
    input_bytes: null,
    result_bytes: null,
    files_affected: null,
    source_ref: "sourceRef" in opts ? opts.sourceRef ?? null : "{\"synthetic\":1}",
    origin: "live",
    updated_at: started,
  });
}

function inherited(id: string, startedAt = T0 + 2_500) {
  seedParent("P");
  seedChild("openai", id, { claude_code_session_id: "P" }, startedAt);
  return startedAt;
}

it("one agent's Bash window containing the child start places the child; the session quality stays exact", () => {
  const t = inherited("codex:c");
  bash("P", "A", "ls", { startedAt: t - 1_000, endedAt: t + 1_000 });
  tick();
  expect(agent("codex:c")?.link_parent_session_id).toBe("P");
  expect(agent("codex:c")).toMatchObject(edge("P", "exact", "exec_child", "A"));
});

it("two different agents' windows both fit: agent stays NULL, session link stays exact", () => {
  const t = inherited("codex:c");
  bash("P", "X", "ls", { startedAt: t - 2_000, endedAt: t + 2_000 });
  bash("P", "Y", "pwd", { startedAt: t - 1_000, endedAt: t + 1_000 });
  tick();
  expect(agent("codex:c")).toMatchObject(edge("P", "exact", "exec_child", null));
});

it("two overlapping Bash calls by the same agent still place that agent", () => {
  const t = inherited("codex:c");
  bash("P", "A", "ls", { startedAt: t - 2_000, endedAt: t + 2_000 });
  bash("P", "A", "pwd", { startedAt: t - 500, endedAt: t + 500 });
  tick();
  expect(agent("codex:c")?.link_parent_agent_id).toBe("A");
  expect(agent("codex:c")?.link_quality).toBe("exact");
});

it("running Bash step contains the child start", () => {
  const t = inherited("codex:c");
  bash("P", "A", "ls", { startedAt: t - 5 * 60_000, endedAt: null, outcome: "running" });
  tick();
  expect(agent("codex:c")?.link_parent_agent_id).toBe("A");
});

it("an open step older than OPEN_STEP_MAX_MS does not count", () => {
  const t = inherited("codex:c");
  bash("P", "A", "ls", { startedAt: t - linker.OPEN_STEP_MAX_MS - 1, endedAt: null, outcome: "running" });
  tick();
  expect(agent("codex:c")).toMatchObject(edge("P", "exact", "exec_child", null));
});

it("a step that ended 3 s before the child start does not fit", () => {
  const t = inherited("codex:c");
  bash("P", "A", "ls", { startedAt: t - 30_000, endedAt: t - 3_000, outcome: "ok" });
  tick();
  expect(agent("codex:c")).toMatchObject(edge("P", "exact", "exec_child", null));
});

it("a later tick places the agent once the step appears; the row is then final and the next run returns 0", () => {
  const t = inherited("codex:c");
  expect(tick()).toBe(1);
  expect(agent("codex:c")).toMatchObject(edge("P"));
  bash("P", "A", "ls", { startedAt: t - 1_000, endedAt: t + 1_000 });
  expect(tick()).toBe(1);
  expect(agent("codex:c")).toMatchObject(edge("P", "exact", "exec_child", "A"));
  expect(tick()).toBe(0);
  expect(agent("codex:c")?.link_parent_agent_id).toBe("A");
});

it("a hook-only Bash step still selects the parent session and does not place an agent", () => {
  seedParent("P", { cwd: "/work" });
  const t = T0 + 2_500;
  seedSession("codex:hook", "openai", t, { cwd: "/work", entrypoint: "codex-exec" });
  bash("P", "X", "codex exec -m x -", { startedAt: t - 500, endedAt: t + 500, sourceRef: null });
  tick();
  expect(agent("codex:hook")?.link_parent_session_id).toBe("P");
  expect(agent("codex:hook")?.link_quality).toBe("strong");
  expect(agent("codex:hook")?.launch_method).toBe("exec_child");
  expect(agent("codex:hook")?.link_parent_agent_id).toBeNull();
});

it("a hook-only step names agent X and the reconciled step names Y: no placement on the first tick, Y on the next", () => {
  const t = inherited("codex:c");
  bash("P", "X", "ls", { startedAt: t - 1_000, endedAt: t + 1_000, sourceRef: null });
  tick();
  expect(agent("codex:c")?.link_parent_agent_id).toBeNull();
  expect(agent("codex:c")?.link_quality).toBe("exact");
  bash("P", "Y", "pwd", { startedAt: t - 500, endedAt: t + 500 });
  tick();
  expect(agent("codex:c")?.link_parent_agent_id).toBe("Y");
  expect(agent("codex:c")?.link_parent_session_id).toBe("P");
});

it("stepCommand reads the command out of a whole or a capped Bash preview", () => {
  expect(linker.stepCommand('{"command":"codex exec \\"a b\\"","description":"d"}')).toBe('codex exec "a b"');
  expect(linker.stepCommand('{"command":"cd /w && codex exec ' + "x".repeat(1970))!.startsWith("cd /w && codex exec x")).toBe(true);
  expect(linker.stepCommand('{"command": "cd /w && codex exec ' + "x".repeat(1967))).toBe("cd /w && codex exec " + "x".repeat(1967));
  for (const none of [null, "", '{"description":"d"}', "codex exec"]) expect(linker.stepCommand(none)).toBeNull();
});

it("invokesCli", () => {
  for (const yes of ["codex exec -m x -", "cd /w && FOO=1 codex exec", "env A=1 nohup codex exec", "/opt/bin/codex exec", "ls; codex --search exec", 'bash -lc "codex exec -"'])
    expect(linker.invokesCli(yes, ["codex"])).toBe(true);
  for (const no of ["echo codex", "cat codex.md", 'git commit -m "run codex"', 'echo "a; codex exec"', "# codex", "xcodex exec", null])
    expect(linker.invokesCli(no, ["codex"])).toBe(false);
});

it("headless grok child with no launch: one Bash call invoking grok in the same cwd → exec_child strong, placed", () => {
  seedParent("P", { cwd: "/work" });
  const t = T0 + 2_500;
  seedSession("grok:c", "xai", t, { cwd: "/work", entrypoint: "headless" });
  bash("P", "agent-g", "grok -p synthetic", { startedAt: t - 1_000, endedAt: t + 1_000 });
  expect(tick()).toBe(1);
  expect(agent("grok:c")?.link_parent_session_id).toBe("P");
  expect(agent("grok:c")).toMatchObject(edge("P", "strong", "exec_child", "agent-g"));
});

it("an interactive session is never fallback-linked", () => {
  seedParent("P", { cwd: "/work" });
  const t = T0 + 2_500;
  seedSession("codex:ui", "openai", t, { cwd: "/work", entrypoint: "cli" });
  bash("P", "A", "codex exec -m x -", { startedAt: t - 500, endedAt: t + 500 });
  seedSession("grok:ui", "xai", t, { cwd: "/work", entrypoint: "cli" });
  bash("P", "B", "grok -p synthetic", { startedAt: t - 500, endedAt: t + 500 });
  tick();
  expect(agent("codex:ui")).toMatchObject(empty);
  expect(agent("grok:ui")).toMatchObject(empty);
});

it("a native child is never fallback-linked", () => {
  const id = "agy:0123456789abcdef";
  const parent = "agy:aaaaaaaaaaaaaaaa";
  seedParent("P", { cwd: "/work" });
  const t = T0 + 2_500;
  seedChild("google", id, { claude_code_session_id: "P", cwd: "/work" }, t, { cwd: "/work", entrypoint: "cli" });
  bash("P", "A", "agy -p synthetic", { startedAt: t - 500, endedAt: t + 500 });
  const kept = edge(parent, "exact", "native_subagent", parent);
  store.setAgentLink(id, kept, "local");
  expect(tick()).toBe(0);
  expect(agent(id)?.launch_method).toBe("native_subagent");
  expect(agent(id)?.link_quality).toBe("exact");
  expect(agent(id)?.link_parent_session_id).toBe(parent);
  expect(agent(id)?.link_parent_agent_id).toBe(parent);
});

it("a single candidate in another cwd is not linked", () => {
  seedParent("P", { cwd: "/other" });
  const t = T0 + 2_500;
  seedSession("codex:c", "openai", t, { cwd: "/work", entrypoint: "codex-exec" });
  bash("P", "A", "codex exec -m x -", { startedAt: t - 500, endedAt: t + 500 });
  expect(tick()).toBe(0);
  expect(agent("codex:c")?.link_parent_session_id).toBeNull();
  expect(agent("codex:c")).toMatchObject(empty);
});

it("two sessions fit and one shares the cwd → strong", () => {
  seedParent("P", { cwd: "/work" });
  seedParent("Q", { cwd: "/other" });
  const t = T0 + 2_500;
  seedSession("codex:c", "openai", t, { cwd: "/work", entrypoint: "codex-exec" });
  bash("P", "A", "codex exec -m x -", { startedAt: t - 800, endedAt: t + 800 });
  bash("Q", "B", "codex exec -m x -", { startedAt: t - 100, endedAt: t + 100 });
  tick();
  expect(agent("codex:c")?.link_parent_session_id).toBe("P");
  expect(agent("codex:c")).toMatchObject(edge("P", "strong", "exec_child", "A"));
});

it("two sessions share the cwd → the later step, guess; never the cwd-mismatched session whose step started last", () => {
  seedParent("P1", { cwd: "/work" });
  seedParent("P2", { cwd: "/work" });
  seedParent("P3", { cwd: "/other" });
  const t = T0 + 10_000;
  seedSession("codex:c", "openai", t, { cwd: "/work", entrypoint: "codex-exec" });
  bash("P1", "early", "codex exec -m x -", { startedAt: t - 5_000, endedAt: t + 1_000 });
  bash("P2", "later", "codex exec -m x -", { startedAt: t - 1_000, endedAt: t + 1_000 });
  bash("P3", "newest", "codex exec -m x -", { startedAt: t - 100, endedAt: t + 1_000 });
  tick();
  expect(agent("codex:c")?.link_parent_session_id).toBe("P2");
  expect(agent("codex:c")?.link_quality).toBe("guess");
  expect(agent("codex:c")?.link_parent_agent_id).toBe("later");
  expect(agent("codex:c")?.launch_method).toBe("exec_child");
});

it("an unknown cwd caps the link at guess, even for a single candidate", () => {
  seedParent("P", { cwd: "/work" });
  const id = "agy:abcdefabcdefabcd";
  const t = T0 + 2_500;
  seedSession(id, "google", t, { cwd: "", entrypoint: "cli" });
  bash("P", "A", "agy -p synthetic", { startedAt: t - 500, endedAt: t + 500 });
  tick();
  expect(agent(id)?.link_quality).toBe("guess");
  expect(agent(id)?.link_parent_session_id).toBe("P");
  expect(agent(id)?.launch_method).toBe("exec_child");
  expect(agent(id)?.link_parent_agent_id).toBe("A");
});

it("a cwd that becomes known upgrades an unknown-cwd guess to strong", () => {
  seedParent("P", { cwd: "/work" });
  const t = T0 + 2_500;
  seedSession("codex:c", "openai", t, { cwd: "", entrypoint: "codex-exec" });
  bash("P", "A", "codex exec -m x -", { startedAt: t - 500, endedAt: t + 500 });
  tick();
  expect(agent("codex:c")?.link_quality).toBe("guess");
  expect(agent("codex:c")?.link_parent_agent_id).toBe("A");
  db.getDb().prepare("UPDATE sessions SET cwd = ? WHERE machine_id = 'local' AND id = ?").run("/work", "codex:c");
  expect(tick()).toBe(1);
  expect(agent("codex:c")).toMatchObject(edge("P", "strong", "exec_child", "A"));
});

it("a guess is replaced when a stronger signal arrives", () => {
  const T1 = T0 + 20_000;
  const T2 = T0 + 40_000;
  seedParent("P1", { cwd: "/work" });
  seedParent("P2");
  seedSession("codex:c1", "openai", T0, { cwd: "", entrypoint: "codex-exec" });
  bash("P1", "P1a", "codex exec -m x -", { startedAt: T0 - 1_000, endedAt: T0 + 5_000 });
  const link = () => agent("codex:c1");
  vi.setSystemTime(T1);
  linker.runLinker(T1);
  expect(link()).toMatchObject({ link_quality: "guess", link_parent_session_id: "P1", link_parent_agent_id: "P1a" });
  vi.setSystemTime(T2);
  linker.recordLaunch("openai", "codex:c1", { started_at: T0, claude_code_session_id: "P2" });
  linker.runLinker(T2);
  expect(link()).toMatchObject({
    launch_method: "exec_child", link_quality: "exact",
    link_parent_session_id: "P2", link_parent_agent_id: null,
  });
});

it("a weaker fallback facing an exact session link changes nothing", () => {
  seedParent("P_other", { cwd: "/work" });
  const t = T0 + 2_500;
  seedSession("codex:c", "openai", t, { cwd: "/work", entrypoint: "codex-exec" });
  bash("P_other", "A", "codex exec -m x -", { startedAt: t - 500, endedAt: t + 500 });
  const kept = edge("P_exact", "exact", "exec_child", null);
  store.setAgentLink("codex:c", kept, "local");
  expect(tick()).toBe(0);
  expect(agent("codex:c")).toMatchObject(kept);
  expect(agent("codex:c")?.link_parent_session_id).toBe("P_exact");
});

it("a fallback pick that would close a cycle is refused", () => {
  seedParent("P", { cwd: "/work" });
  const t = T0 + 2_500;
  seedSession("C", "openai", t, { cwd: "/work", entrypoint: "codex-exec" });
  bash("P", "A", "codex exec -m x -", { startedAt: t - 500, endedAt: t + 500 });
  store.setAgentLink("P", edge("C"), "local");
  expect(tick()).toBe(0);
  expect(agent("C")).toMatchObject(empty);
  expect(agent("C")?.link_parent_session_id).toBeNull();
});

it("one-sided Herdr: an `hc run` step that names the child's terminal → herdr_child strong under that agent", () => {
  const t = T0 + 2_500;
  seedParent("P");
  seedChild("openai", "codex:h", { hc_terminal_id: "termC" }, t, { entrypoint: "cli" });
  bash("P", "HA", "hc run --bg --name kid termC", { startedAt: t - 1_000, endedAt: t + 1_000 });

  seedSession("xai-parent", "xai", T0, { cwd: "/work", entrypoint: "cli" });
  seedChild("xai", "grok:h2", { hc_terminal_id: "termD" }, t, { entrypoint: "cli" });
  bash("xai-parent", "XA", "herdr-app attach", {
    startedAt: t - 1_000, endedAt: t + 1_000, provider: "xai", tool: "exec", result: "started termD",
  });
  tick();
  expect(agent("codex:h")?.link_parent_session_id).toBe("P");
  expect(agent("codex:h")).toMatchObject(edge("P", "strong", "herdr_child", "HA"));
  expect(agent("grok:h2")?.link_parent_session_id).toBe("xai-parent");
  expect(agent("grok:h2")).toMatchObject(edge("xai-parent", "strong", "herdr_child", "XA"));
});

it("Herdr placement: the parent's `hc run` step that ended 30 s before the child start places its agent; one that ended 2 min before does not", () => {
  const t = T0 + 180_000;
  seedParent("Pnear", { terminal: "tn" });
  seedParent("Pfar", { terminal: "tf" });
  seedChild("xai", "grok:near", { hc_parent_terminal: "tn" }, t);
  seedChild("xai", "grok:far", { hc_parent_terminal: "tf" }, t);
  bash("Pnear", "nearAgent", "hc run --bg near", { startedAt: t - 90_000, endedAt: t - 30_000 });
  bash("Pfar", "farAgent", "hc run --bg far", { startedAt: t - 180_000, endedAt: t - 120_000 });
  tick();
  expect(agent("grok:near")).toMatchObject(edge("Pnear", "exact", "herdr_child", "nearAgent"));
  expect(agent("grok:far")).toMatchObject(edge("Pfar", "exact", "herdr_child", null));
});

it("one-sided Herdr: no step names the terminal, or two sessions do → no link", () => {
  const t = T0 + 2_500;
  seedParent("P");
  seedChild("openai", "codex:solo", { hc_terminal_id: "termSolo" }, t, { entrypoint: "cli" });
  bash("P", "A", "hc run --bg --name kid", { startedAt: t - 500, endedAt: t + 500, result: "started" });

  seedParent("Q1");
  seedParent("Q2");
  seedChild("openai", "codex:two", { hc_terminal_id: "termTwo" }, t, { entrypoint: "cli" });
  bash("Q1", "B", "hc run --bg termTwo", { startedAt: t - 500, endedAt: t + 500 });
  bash("Q2", "C", "hc run --bg termTwo", { startedAt: t - 400, endedAt: t + 500 });
  tick();
  expect(agent("codex:solo")).toMatchObject(empty);
  expect(agent("codex:two")).toMatchObject(empty);
  expect(agent("codex:solo")?.link_parent_session_id).toBeNull();
  expect(agent("codex:two")?.link_parent_session_id).toBeNull();
});
