import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { afterAll, expect, it } from "vitest";
import { resolveClaudeAgent, sessionGroupFiles } from "@/lib/telemetry/claude-ingest";

const SID = "0b5e1f2a-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
const root = mkdtempSync(join(tmpdir(), "claude-ingest-"));
const P = join(root, "-Users-me-myproj");
const sub = join(P, SID, "subagents");

function file(path: string, content = ""): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}
function agent(dir: string, id: string, meta?: object | string): string {
  if (meta !== undefined) file(join(dir, `agent-${id}.meta.json`), typeof meta === "string" ? meta : JSON.stringify(meta));
  return file(join(dir, `agent-${id}.jsonl`));
}

const main = file(join(P, `${SID}.jsonl`));
const a1 = agent(sub, "a1", { agentType: "Explore", toolUseId: "toolu_A", description: "d", spawnDepth: 1 });
const b2 = agent(sub, "b2", { agentType: "general-purpose", toolUseId: "toolu_B", parentAgentId: "a1", spawnDepth: 2 });
const w3 = agent(join(sub, "workflows", "wf_1"), "w3", { agentType: "workflow-subagent", spawnDepth: 1 });
const n4 = agent(sub, "n4");
file(join(P, SID, "notes.jsonl"));

afterAll(() => rmSync(root, { recursive: true, force: true }));

it("gives a subagent without toolUseId a file-based id and no launch claim", () => {
  expect(resolveClaudeAgent(main, root)).toEqual({ sessionId: SID, agentId: SID, sidechain: false, mainFile: main, parentAgentId: null, parentFile: null,
    linked: false, hasMeta: false, transcriptAgentId: null, agentType: null, description: "" });
  expect(resolveClaudeAgent(a1, root)).toEqual({ sessionId: SID, agentId: `${SID}:sub:toolu_A`, sidechain: true, mainFile: main, parentAgentId: SID, parentFile: null,
    linked: true, hasMeta: true, transcriptAgentId: "a1", agentType: "Explore", description: "d" });
  expect(resolveClaudeAgent(b2, root)).toMatchObject({ agentId: `${SID}:sub:toolu_B`, parentAgentId: `${SID}:sub:toolu_A`, parentFile: a1, linked: true });
  expect(resolveClaudeAgent(w3, root)).toMatchObject({ agentId: `${SID}:sub:agent-w3`, parentAgentId: SID, linked: false, hasMeta: true, agentType: "workflow-subagent" });
  expect(resolveClaudeAgent(n4, root)).toMatchObject({ agentId: `${SID}:sub:agent-n4`, parentAgentId: SID, linked: false, hasMeta: false, agentType: null });
  expect(resolveClaudeAgent(join(P, SID, "notes.jsonl"), root)).toBeNull();
  expect(resolveClaudeAgent(join(P, "random.jsonl"), root)).toBeNull();
  expect(sessionGroupFiles(main)).toEqual([main, a1, b2, n4, w3]);
});

it("falls back to the session when a parent chain cannot be followed", () => {
  const SID2 = "1c6f2a3b-4d5e-4f60-9b0c-1d2e3f4a5b6c";
  const dir = join(P, SID2, "subagents");
  const upperMain = join(P, `${SID2.toUpperCase()}.jsonl`);
  const ref = (id: string) => resolveClaudeAgent(join(dir, `agent-${id}.jsonl`), root);
  const id = (toolUseId: string) => `${SID2}:sub:${toolUseId}`;

  // A secret in the description is masked before the 200-character cap; an unparsable meta is no meta.
  const secret = "sk-ant-" + "X".repeat(48);
  agent(dir, "m1", { toolUseId: "toolu_M", description: `${secret} ${"y".repeat(300)}` });
  agent(dir, "u1", "{not json");
  // A parent whose meta is missing; a two-file cycle; a self-reference; a chain whose
  // ancestors are four (d5) and five (d6) subagents deep.
  agent(dir, "orphan", { toolUseId: "toolu_O", parentAgentId: "gone" });
  agent(dir, "c1", { toolUseId: "toolu_C1", parentAgentId: "c2" });
  agent(dir, "c2", { toolUseId: "toolu_C2", parentAgentId: "c1" });
  agent(dir, "s1", { toolUseId: "toolu_S", parentAgentId: "s1" });
  agent(dir, "d1", { toolUseId: "toolu_D1" });
  for (const n of [2, 3, 4, 5]) agent(dir, `d${n}`, { toolUseId: `toolu_D${n}`, parentAgentId: `d${n - 1}` });
  agent(dir, "d6", { parentAgentId: "d5" });

  expect(resolveClaudeAgent(upperMain, root)).toMatchObject({ sessionId: SID2, agentId: SID2, mainFile: upperMain });
  expect(ref("m1")?.description).toBe(("[REDACTED] " + "y".repeat(300)).slice(0, 200));
  expect(ref("u1")).toMatchObject({ agentId: id("agent-u1"), hasMeta: false, linked: false, agentType: null, description: "" });
  // The id still comes from toolUseId, but a parent the meta names and the reader cannot resolve is no exact link.
  expect(ref("orphan")).toMatchObject({ agentId: id("toolu_O"), parentAgentId: SID2, parentFile: null, linked: false });
  expect(ref("c1")).toMatchObject({ agentId: id("toolu_C1"), parentAgentId: SID2, parentFile: null, linked: false });
  expect(ref("c2")).toMatchObject({ agentId: id("toolu_C2"), parentAgentId: SID2, parentFile: null, linked: false });
  expect(ref("s1")).toMatchObject({ agentId: id("toolu_S"), parentAgentId: SID2, parentFile: null, linked: false });
  expect(ref("d5")).toMatchObject({ parentAgentId: id("toolu_D4"), parentFile: join(dir, "agent-d4.jsonl"), linked: true });
  expect(ref("d6")).toMatchObject({ agentId: id("agent-d6"), parentAgentId: SID2, parentFile: null, linked: false });
  // Only paths under projectsDir are transcripts.
  expect(resolveClaudeAgent(join(root, `${SID2}.jsonl`), join(root, "other"))).toBeNull();
});
