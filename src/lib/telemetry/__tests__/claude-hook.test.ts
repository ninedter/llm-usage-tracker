import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentLink } from "@/types";
import { asst, result, SID, T0, toolUse } from "./fixtures/claude-lines";

const TP = `/Users/me/.claude/projects/-Users-me-myproj/${SID}.jsonl`;
const G = "019e0000-aaaa-7bbb-8ccc-dddddddddddd";
const GP = `/Users/me/.grok/sessions/x/${G}.jsonl`;

let root: string;
let dataDir: string;
let db: typeof import("@/lib/db");
let store: typeof import("@/lib/telemetry/store");
let route: typeof import("@/app/api/monitor/events/route");
let processMonitorEvent: typeof import("@/lib/monitor-ingest").processMonitorEvent;
let readOutboxPage: typeof import("@/lib/sync/outbox").readOutboxPage;
let drainNudgedTranscripts: typeof import("@/lib/telemetry/claude-calls").drainNudgedTranscripts;
let ingestClaudeFile: typeof import("@/lib/telemetry/claude-ingest").ingestClaudeFile;
let main: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0 + 60_000);
  root = mkdtempSync(join(tmpdir(), "claude-hook-projects-"));
  dataDir = mkdtempSync(join(tmpdir(), "claude-hook-data-"));
  vi.stubEnv("CLAUDE_PROJECTS_DIR", root);
  vi.stubEnv("LLM_DATA_DIR", dataDir);
  vi.stubEnv("GROK_SESSIONS_DIR", join(dataDir, "missing-grok"));
  vi.resetModules();
  db = await import("@/lib/db");
  store = await import("@/lib/telemetry/store");
  route = await import("@/app/api/monitor/events/route");
  ({ processMonitorEvent } = await import("@/lib/monitor-ingest"));
  ({ readOutboxPage } = await import("@/lib/sync/outbox"));
  ({ drainNudgedTranscripts } = await import("@/lib/telemetry/claude-calls"));
  ({ ingestClaudeFile } = await import("@/lib/telemetry/claude-ingest"));
  drainNudgedTranscripts();
  main = join(root, "-Users-me-myproj", `${SID}.jsonl`);
});

afterEach(() => {
  drainNudgedTranscripts();
  const d = db.getDb();
  if (d.open) d.close();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

/** The real hook's build_body, run once in its own `python3 -S` process. */
function hookBody(hookType: string, payload: unknown): Record<string, unknown> {
  const out = execFileSync("python3", ["-S", "-c",
    'import json,runpy,sys; m=runpy.run_path(sys.argv[1]); print(json.dumps(m["build_body"](json.load(sys.stdin))))',
    join(process.cwd(), "hooks/agent-monitor-hook.py")],
  { input: JSON.stringify(payload), env: { ...process.env, CLAUDE_HOOK_TYPE: hookType } });
  return JSON.parse(out.toString());
}

function start(over: Record<string, unknown>) {
  return processMonitorEvent({ agent_id: SID, session_id: SID, event_type: "subagent_start", tool_name: "Agent", transcript_path: TP,
    content: JSON.stringify({ subagent_type: "Explore", description: "d" }), ...over });
}

function subRow(toolUseId: string): Record<string, string | null> {
  return db.getDb().prepare(`SELECT parent_agent_id, launch_method, link_quality, link_parent_session_id, link_parent_agent_id
    FROM agents WHERE id = ?`).get(`${SID}:sub:${toolUseId}`) as Record<string, string | null>;
}

function subIds(sid: string): string[] {
  return db.getDb().prepare("SELECT id FROM agents WHERE session_id = ? AND type = 'subagent' ORDER BY id").pluck().all(sid) as string[];
}

/** Task 5's harness: write a transcript under the projects dir and read it. */
function write(path: string, ...rows: string[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.join("\n") + "\n");
  utimesSync(path, T0 / 1000, T0 / 1000);
}
const ingest = (path: string) => ingestClaudeFile(path, { projectsDir: root, cutoverAt: 0, now: T0 + 60_000 });
const step = (id: string) => store.listSessionSteps(SID).find((s) => s.step_id === id)!;

/** hookBody returns an open record; the route posts that object plus a timestamp. */
function posted(body: Record<string, unknown>, timestamp: number) {
  return processMonitorEvent({ ...body, timestamp } as Parameters<typeof processMonitorEvent>[0]);
}
function pre(id: string) {
  return posted(hookBody("PreToolUse", { session_id: SID, transcript_path: TP, tool_name: "Bash", tool_use_id: id, tool_input: { command: "x" } }), T0);
}
function post(id: string, at: number, tool_response: unknown) {
  return posted(hookBody("PostToolUse", { session_id: SID, transcript_path: TP, tool_name: "Bash", tool_use_id: id, tool_input: { command: "x" }, tool_response }), at);
}

it("sends the tool use id, the transcript path and the calling subagent, and reads tool_response", () => {
  const p = { session_id: SID, transcript_path: TP, cwd: "/Users/me/myproj", hook_event_name: "PreToolUse", tool_name: "Task", tool_use_id: "toolu_01B",
    agent_id: "a1", agent_type: "Explore", tool_input: { description: "d", subagent_type: "general-purpose", prompt: "p" } };
  expect(hookBody("PreToolUse", p)).toMatchObject({ event_type: "subagent_start", agent_id: SID, session_id: SID, tool_use_id: "toolu_01B",
    transcript_path: TP, caller_agent_id: "a1" });                                   // Task launches a subagent just as Agent does
  const bare = hookBody("PreToolUse", { session_id: SID, tool_name: "Bash", tool_input: { command: "x" }, tool_use_id: 7, transcript_path: "" });
  expect(["tool_use_id", "transcript_path", "caller_agent_id", "tool_outcome"].filter((k) => k in bare)).toEqual([]);
  const post = hookBody("PostToolUse", { session_id: SID, tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: "x" },
    tool_response: { stdout: "synthetic-out", interrupted: true } });
  expect(post).toMatchObject({ event_type: "tool_result", tool_outcome: "cancelled" });
  expect(post.content).toContain("synthetic-out");
  expect(hookBody("PostToolUse", { session_id: SID, tool_name: "Bash", tool_result: "legacy-out" }).content).toBe("legacy-out");
});

it("names a hook subagent after the session and its launching tool use, and claims only the parent it knows", () => {
  start({ tool_use_id: "toolu_A" }); start({ tool_use_id: "toolu_A" });              // replayed hook: same row
  start({ tool_use_id: "toolu_B", caller_agent_id: "a1" });                          // launched inside a1, whose transcript is not read yet
  start({ tool_use_id: "../x y" });                                                  // not an id: old naming
  const link = { launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: SID };
  expect(subRow("toolu_A")).toEqual({ ...link, parent_agent_id: SID, link_parent_agent_id: SID });
  expect(subRow("toolu_B")).toEqual({ ...link, parent_agent_id: SID, link_parent_agent_id: null });   // agent unknown inside the session: no false claim
  expect([subIds(SID).length, subIds(SID).filter((id) => /:sub:\d+$/.test(id)).length]).toEqual([3, 1]);
  store.setAgentFields(`${SID}:sub:toolu_A`, { transcript_agent_id: "a1" });         // what reading a1's transcript does (Task 6)
  start({ tool_use_id: "toolu_C", caller_agent_id: "a1" });
  expect(subRow("toolu_C")).toMatchObject({ parent_agent_id: `${SID}:sub:toolu_A`, link_parent_agent_id: `${SID}:sub:toolu_A` });
  store.setAgentLink(`${SID}:sub:toolu_B`, { ...link, link_parent_agent_id: `${SID}:sub:toolu_A` } as AgentLink);   // the transcript reconciled it
  start({ tool_use_id: "toolu_B" });                                                 // a late or replayed hook must not undo that
  expect(subRow("toolu_B").link_parent_agent_id).toBe(`${SID}:sub:toolu_A`);
});

it("keeps a Task tool call on the agent that made it, as it does for Agent", () => {
  start({ tool_use_id: "toolu_A" });                                                 // a working subagent the main agent's tool events route to
  const call = (tool_name: string) => processMonitorEvent({ agent_id: SID, session_id: SID, event_type: "tool_call", tool_name, transcript_path: TP }).event!.agent_id;
  expect([call("Task"), call("Agent"), call("Bash")]).toEqual([SID, SID, `${SID}:sub:toolu_A`]);
});

it("keeps Claude-specific ids and links away from a Grok hook copy and from other providers", () => {
  const grok = { agent_id: G, session_id: G, tool_name: "Agent", tool_use_id: "call_1", transcript_path: GP, content: "{}" };
  processMonitorEvent({ ...grok, event_type: "subagent_start" });
  processMonitorEvent({ agent_id: "x1", session_id: "x1", provider: "openai", event_type: "subagent_start", tool_name: "Agent", tool_use_id: "call_3", transcript_path: TP, content: "{}" });
  for (const sid of [G, "x1"]) expect(subIds(sid)).toEqual([expect.stringMatching(/:sub:\d+$/)]);
  const sent = readOutboxPage(100, ["agents"]).batch.agents ?? [];
  expect(sent.filter((a) => a.launch_method != null || a.link_quality != null)).toEqual([]);       // nothing Claude-specific leaves the machine either
  expect((db.getDb().prepare("SELECT COUNT(DISTINCT session_id) n FROM agent_events WHERE session_id IN (?, ?)").get(G, "x1") as { n: number }).n).toBe(2);   // ordinary handling kept
  const odd = { agent_id: SID, session_id: 7, event_type: "tool_call", transcript_path: TP } as unknown as Parameters<typeof processMonitorEvent>[0];
  expect(() => processMonitorEvent(odd)).not.toThrow();                                // a malformed session id is no Claude origin, and no crash
});

it("nudges the watcher from the local events route only for paths inside the projects dir", async () => {
  const post = (session: string, transcript_path: unknown) => route.POST(new NextRequest("http://x/api/monitor/events", { method: "POST",
    body: JSON.stringify({ agent_id: session, session_id: session, event_type: "tool_call", tool_name: "Bash", transcript_path }) }));
  for (const [s, p] of [[SID, TP], [G, GP], [SID, 42]] as const) expect((await post(s, p)).status).toBe(201);
  expect(drainNudgedTranscripts()).toEqual([join(root, "-Users-me-myproj", `${SID}.jsonl`)]);
});

it("shows a step from the hook at once and lets the transcript take the row over, in either order", () => {
  pre("toolu_1");                                                                    // order 1: hook start, hook end, then the transcript
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining({ step_id: "toolu_1", provider: "anthropic", agent_id: SID, tool_name: "Bash",
    call_id: null, outcome: "running", started_at: T0, duration_source: null, source_ref: null, origin: "live" })]);
  post("toolu_1", T0 + 250, { stdout: "synthetic-out", interrupted: false });
  expect(step("toolu_1")).toMatchObject({ outcome: "ok", ended_at: T0 + 250, duration_ms: 250, duration_source: "hook" });
  write(main, asst({ mid: "m1", at: T0 - 20, block: toolUse("toolu_1", "Bash", { command: "x" }) }),
    asst({ mid: "m1", at: T0 - 20, block: toolUse("toolu_2", "Bash", { command: "y" }) }));
  ingest(main);
  expect(step("toolu_1")).toMatchObject({ call_id: "m1", started_at: T0 - 20, outcome: "ok", duration_ms: 250, duration_source: "hook" });   // hook completion kept on the transcript's row
  post("toolu_2", T0 + 400, { stdout: "", interrupted: true });                      // order 2: the transcript recorded the start first; the hook end is on time
  expect(step("toolu_2")).toMatchObject({ call_id: "m1", outcome: "cancelled", ended_at: T0 + 400, duration_ms: 420, duration_source: "hook" });
  expect(JSON.parse(step("toolu_2").source_ref!).line).toBe(2);                      // the transcript's identity and input stay
  appendFileSync(main, [result({ id: "toolu_1", at: T0 + 240 }), result({ id: "toolu_2", at: T0 + 390, tur: { interrupted: true } })].join("\n") + "\n");
  ingest(main);
  const done = store.listSessionSteps(SID);
  expect(done.map((s) => [s.step_id, s.outcome, s.duration_ms, s.duration_source])).toEqual([
    ["toolu_1", "ok", 260, "timestamps"], ["toolu_2", "cancelled", 410, "timestamps"]]);   // the transcript's own result supersedes the hook's timing
  post("toolu_1", T0 + 900, { stdout: "late" });                                     // a late hook cannot regress a finished step
  expect(store.listSessionSteps(SID)).toEqual(done);
  processMonitorEvent({ agent_id: SID, session_id: SID, tool_name: "Read", event_type: "tool_call", transcript_path: TP });        // no tool_use_id
  processMonitorEvent({ agent_id: G, session_id: G, tool_name: "Bash", event_type: "tool_call", tool_use_id: "call_2", transcript_path: GP });   // Grok hook copy
  processMonitorEvent({ agent_id: "x1", session_id: "x1", provider: "openai", tool_name: "shell", event_type: "tool_call", tool_use_id: "call_3", transcript_path: TP });
  expect((db.getDb().prepare("SELECT COUNT(*) n FROM tool_steps").get() as { n: number }).n).toBe(2);
  expect((readOutboxPage(100, ["tool_steps"]).batch.tool_steps ?? []).map((s) => s.session_id)).toEqual([SID, SID]);
});

it("names the skill on a hook-first Skill step before the transcript lands", () => {
  const hook = (type: "PreToolUse" | "PostToolUse", id: string, tool_name: string, tool_input: Record<string, unknown>, at = T0) =>
    posted(hookBody(type, { session_id: SID, transcript_path: TP, tool_name, tool_use_id: id, tool_input,
      ...(type === "PostToolUse" ? { tool_response: { success: true } } : {}) }), at);
  const brain = { skill: "superpowers:brainstorming", args: "a" }, long = { skill: "superpowers:writing-plans", args: "x ".repeat(1500) };
  hook("PreToolUse", "toolu_skill", "Skill", brain);
  hook("PreToolUse", "toolu_bash", "Bash", { command: "x", skill: "not-a-skill" });   // only the Skill tool names a skill
  hook("PreToolUse", "toolu_long", "Skill", long);                                    // the hook cuts the input at 2,000 characters: nothing to parse, the step still shows
  expect(["toolu_skill", "toolu_bash", "toolu_long"].map((id) => [step(id).tool_name, step(id).skill, step(id).outcome, step(id).call_id, step(id).source_ref])).toEqual([
    ["Skill", "superpowers:brainstorming", "running", null, null], ["Bash", null, "running", null, null], ["Skill", null, "running", null, null]]);   // no transcript row yet
  hook("PostToolUse", "toolu_skill", "Skill", brain, T0 + 250);
  expect(step("toolu_skill")).toMatchObject({ skill: "superpowers:brainstorming", outcome: "ok", duration_ms: 250, duration_source: "hook", call_id: null });   // a hook end keeps it
  write(main, asst({ mid: "m1", at: T0 - 20, block: toolUse("toolu_long", "Skill", long) }));
  ingest(main);
  expect(step("toolu_long")).toMatchObject({ call_id: "m1", skill: "superpowers:writing-plans", outcome: "running" });   // the transcript carries the whole input
});
