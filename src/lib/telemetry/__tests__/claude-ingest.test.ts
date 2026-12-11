import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { validateSyncRow } from "@/lib/sync/types";
import type { IngestOptions } from "@/lib/telemetry/claude-ingest";
import { apiRequest, asst, NEWER, prompt, result, SID, SID2, sys, T0, text, toolUse, usage } from "./fixtures/claude-lines";

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual, openSync: vi.fn(actual.openSync) };
});
const actualOpenSync = (await vi.importActual<typeof import("node:fs")>("node:fs")).openSync;

const dataDir = mkdtempSync(join(tmpdir(), "claude-ingest-db-"));
process.env.LLM_DATA_DIR = dataDir;
const db = await import("@/lib/db");
const { getDb } = db;
const store = await import("@/lib/telemetry/store");
const { clearExpiredPreviews } = await import("@/lib/telemetry/retention");
const { readOutboxPage } = await import("@/lib/sync/outbox");
const { ingestClaudeFile, recordHookStep, resolveClaudeAgent, sessionGroupFiles } = await import("@/lib/telemetry/claude-ingest");

const TABLES = ["model_calls", "tool_steps", "turns", "file_ingest", "token_usage", "daily_usage", "sync_deletions",
  "agent_events", "agents", "sessions", "app_settings"];
const roots: string[] = [];
let root: string, P: string, sub: string, main: string, resumed: string, a1: string, b2: string, w3: string, n4: string;

function file(path: string, content = ""): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}
/** The subagent transcript path; its meta file is written when given. */
function agent(dir: string, id: string, meta?: object | string): string {
  if (meta !== undefined) file(join(dir, `agent-${id}.meta.json`), typeof meta === "string" ? meta : JSON.stringify(meta));
  return join(dir, `agent-${id}.jsonl`);
}
function touch(path: string, ms: number): void {
  utimesSync(path, ms / 1000, ms / 1000);
}
function write(path: string, ...rows: string[]): void {
  file(path, rows.join("\n") + "\n");
  touch(path, T0);
}
const ingest = (path: string, over: Partial<IngestOptions> = {}) =>
  ingestClaudeFile(path, { projectsDir: root, cutoverAt: 0, now: T0 + 60_000, ...over });
const state = (path: string) => JSON.parse(store.getFileIngest("anthropic", path)!.state!);
const callIds = (sid = SID) => store.listSessionCalls(sid).map((c) => c.call_id);
const turnIds = (sid: string) =>
  (getDb().prepare("SELECT turn_id FROM turns WHERE session_id = ? ORDER BY started_at").all(sid) as Array<{ turn_id: string }>).map((r) => r.turn_id);
const agentRow = (id: string) => getDb().prepare(
  "SELECT parent_agent_id, type, subagent_type, status, description, launch_method, link_quality, link_parent_session_id, link_parent_agent_id, transcript_agent_id, model, started_at, ended_at FROM agents WHERE machine_id = 'local' AND id = ?",
).get(id);
interface UsageRow {
  model: string; provider: string; input_tokens: number; output_tokens: number;
  cache_read_tokens: number; cache_write_tokens: number; cost: number;
}
const usageRows = (sid: string) => getDb().prepare(
  "SELECT model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost FROM token_usage WHERE session_id = ? ORDER BY model",
).all(sid) as UsageRow[];

function hookRows(...toolUseIds: string[]): void {
  db.createSession({ id: SID, status: "active", project: "hook-proj", cwd: "/hook", entrypoint: "cli", started_at: T0, ended_at: null, metadata: null }, "anthropic");
  db.createAgent({
    id: SID, session_id: SID, parent_agent_id: null, type: "main", subagent_type: null, description: "hook main",
    status: "working", current_tool: null, started_at: T0, ended_at: null, metadata: null,
  }, "local");
  for (const id of toolUseIds) {
    const subId = `${SID}:sub:${id}`;
    db.createAgent({
      id: subId, session_id: SID, parent_agent_id: SID, type: "subagent", subagent_type: null, description: "hook sub",
      status: "working", current_tool: null, started_at: T0, ended_at: null, metadata: null,
    }, "local");
    store.setAgentLink(subId, { launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: SID, link_parent_agent_id: null });
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0 + 60_000);
  vi.mocked(openSync).mockReset().mockImplementation(actualOpenSync);
  // The Task 4 tree: folders and meta files only.
  root = mkdtempSync(join(tmpdir(), "claude-ingest-"));
  roots.push(root);
  P = join(root, "-Users-me-myproj");
  sub = join(P, SID, "subagents");
  main = join(P, `${SID}.jsonl`);
  resumed = join(P, `${SID2}.jsonl`);
  a1 = agent(sub, "a1", { agentType: "Explore", toolUseId: "toolu_A", description: "d", spawnDepth: 1 });
  b2 = agent(sub, "b2", { agentType: "general-purpose", toolUseId: "toolu_B", parentAgentId: "a1", spawnDepth: 2 });
  w3 = agent(join(sub, "workflows", "wf_1"), "w3", { agentType: "workflow-subagent", spawnDepth: 1 });
  n4 = agent(sub, "n4");
  const db = getDb();
  for (const table of TABLES) db.prepare(`DELETE FROM ${table}`).run();
});

afterAll(() => {
  vi.useRealTimers();
  getDb().close();
  for (const dir of [...roots, dataDir]) rmSync(dir, { recursive: true, force: true });
});

it("gives a subagent without toolUseId a file-based id and no launch claim", () => {
  for (const path of [main, a1, b2, w3, n4, join(P, SID, "notes.jsonl")]) file(path);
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
  const SID3 = "1c6f2a3b-4d5e-4f60-9b0c-1d2e3f4a5b6c";
  const dir = join(P, SID3, "subagents");
  const upperMain = join(P, `${SID3.toUpperCase()}.jsonl`);
  const ref = (id: string) => resolveClaudeAgent(join(dir, `agent-${id}.jsonl`), root);
  const id = (toolUseId: string) => `${SID3}:sub:${toolUseId}`;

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

  expect(resolveClaudeAgent(upperMain, root)).toMatchObject({ sessionId: SID3, agentId: SID3, mainFile: upperMain });
  expect(ref("m1")?.description).toBe(("[REDACTED] " + "y".repeat(300)).slice(0, 200));
  expect(ref("u1")).toMatchObject({ agentId: id("agent-u1"), hasMeta: false, linked: false, agentType: null, description: "" });
  // The id still comes from toolUseId, but a parent the meta names and the reader cannot resolve is no exact link.
  expect(ref("orphan")).toMatchObject({ agentId: id("toolu_O"), parentAgentId: SID3, parentFile: null, linked: false });
  expect(ref("c1")).toMatchObject({ agentId: id("toolu_C1"), parentAgentId: SID3, parentFile: null, linked: false });
  expect(ref("c2")).toMatchObject({ agentId: id("toolu_C2"), parentAgentId: SID3, parentFile: null, linked: false });
  expect(ref("s1")).toMatchObject({ agentId: id("toolu_S"), parentAgentId: SID3, parentFile: null, linked: false });
  expect(ref("d5")).toMatchObject({ parentAgentId: id("toolu_D4"), parentFile: join(dir, "agent-d4.jsonl"), linked: true });
  expect(ref("d6")).toMatchObject({ agentId: id("agent-d6"), parentAgentId: SID3, parentFile: null, linked: false });
  // Only paths under projectsDir are transcripts.
  expect(resolveClaudeAgent(join(root, `${SID3}.jsonl`), join(root, "other"))).toBeNull();
});

it("merges a call and its tool result across two tails", () => {
  write(main, apiRequest("req-1", T0), asst({ mid: "m1", at: T0 + 1000, ref: "req-1", block: text("hello-fixture"), u: usage(4, 120, 63502, 5036) }));
  expect(ingest(main)).toMatchObject({ status: "ok", calls: 1, remaining: 0, sessionId: SID, progressed: true });
  expect(store.getFileIngest("anthropic", main)!.state).not.toContain("hello-fixture");            // the cursor never holds reply text
  const u = usage(4, 1031, 63502, 5036), half = result({ id: "toolu_1", at: T0 + 1672 });
  appendFileSync(main, [asst({ mid: "m1", at: T0 + 1400, ref: "req-1", block: text("again"), u }),
    asst({ mid: "m1", at: T0 + 1500, ref: "req-1", block: toolUse("toolu_1", "Bash", { command: "x" }), u })].join("\n") + "\n" + half.slice(0, 40));
  ingest(main);
  const held = store.getFileIngest("anthropic", main)!;
  expect(held).toMatchObject({ byte_offset: statSync(main).size - 40, file_size: statSync(main).size, status: "active" });
  expect(store.listSessionSteps(SID)[0]).toMatchObject({ step_id: "toolu_1", outcome: "running" });
  expect(ingest(main)).toMatchObject({ status: "unchanged", bytesRead: 0, progressed: false });    // the half line is not read again until the file changes
  expect(store.getFileIngest("anthropic", main)).toEqual(held);
  appendFileSync(main, half.slice(40) + "\n");
  ingest(main);
  expect(store.listSessionCalls(SID)).toEqual([expect.objectContaining({ call_id: "m1", output_tokens: 1031, ended_at: T0 + 1500, latency_ms: 1500,
    preview: "hello-fixture\nagain" })]);
  expect(store.listSessionSteps(SID)[0]).toMatchObject({ outcome: "ok", duration_ms: 172, duration_source: "timestamps" });
});

it("replays after truncation, a rewrite behind the cursor, or a replaced file", () => {
  write(main, asst({ mid: "m1", at: T0 }), asst({ mid: "m2", at: T0 + 1 }));
  ingest(main);
  write(main, asst({ mid: "m9", at: T0 + 2 }));                                     // shorter: truncated
  ingest(main);
  expect(state(main).line).toBe(1);
  const k1 = asst({ mid: "k1", at: T0 + 3, u: usage(100, 10) }), k2x = asst({ mid: "k2x", at: T0 + 4, block: text("longer") }), k3 = asst({ mid: "k3", at: T0 + 5 });
  write(main, k1, asst({ mid: "k2", at: T0 + 4 }));
  ingest(main);
  writeFileSync(main, [k1, k2x, k3].join("\n") + "\n");                             // same inode, same opening bytes, larger; the bytes before the cursor changed
  ingest(main);
  expect(callIds()).toEqual(["m1", "m2", "m9", "k1", "k2", "k2x", "k3"]);          // read again from 0; calls already stored stay (they were billed)
  writeFileSync(main + ".new", [k1.replace('"input_tokens":100', '"input_tokens":900'), k2x, k3, asst({ mid: "k4", at: T0 + 6 })].join("\n") + "\n");
  renameSync(main + ".new", main);                                                  // new inode; a same-length change mid-file leaves both fingerprints intact
  ingest(main);
  expect(store.listSessionCalls(SID).find((c) => c.call_id === "k1")!.input_tokens).toBe(900);
  expect(callIds()).toContain("k4");
});

it("finishes a line that outruns its slice and skips only a line over the limit", () => {
  const big = JSON.stringify({ type: "attachment", pad: "x".repeat(4000) });
  write(main, asst({ mid: "m1", at: T0 }), big, asst({ mid: "m2", at: T0 + 1 }));
  let r = ingest(main, { maxBytes: 64 });                                           // a slice far smaller than any line
  expect(r.bytesRead).toBeGreaterThan(64);
  expect(callIds()).toEqual(["m1"]);                                                // one whole line, never a discarded one
  expect(state(main).seen).toBeNull();                                              // ruling F1: set only by a read that reaches the end
  while (r.remaining > 0) r = ingest(main, { maxBytes: 64 });
  expect(callIds()).toEqual(["m1", "m2"]);
  expect(state(main).skipped.oversize_line).toBeUndefined();
  expect(state(main).seen).toBe(T0 + 1);
  const other = join(P, `${SID2}.jsonl`);
  write(other, asst({ mid: "o1", at: T0, sid: SID2 }), big, asst({ mid: "o2", at: T0 + 1, sid: SID2 }));
  do { r = ingest(other, { maxBytes: 64, maxLineBytes: 1024 }); } while (r.remaining > 0);
  expect(callIds(SID2)).toEqual(["o1", "o2"]);
  expect(state(other).skipped.oversize_line).toBe(1);
});

it("leaves rows and cursor untouched when the read fails, marks a vanished file missing, and steps over bad records", () => {
  write(main, asst({ mid: "bad", at: T0, model: null }), "null", asst({ mid: "m1", at: T0 + 1 }));
  expect(ingest(main)).toMatchObject({ status: "ok", remaining: 0, calls: 1 });
  expect(store.getFileIngest("anthropic", main)!.byte_offset).toBe(statSync(main).size);          // two malformed records did not hold the cursor back
  expect(state(main).skipped.malformed).toBe(2);
  const before = store.getFileIngest("anthropic", main);
  appendFileSync(main, asst({ mid: "m2", at: T0 + 2 }) + "\n");
  vi.mocked(openSync).mockImplementationOnce(() => { throw Object.assign(new Error("io"), { code: "EIO" }); });
  expect(ingest(main)).toMatchObject({ status: "error", bytesRead: 0 });
  expect(store.getFileIngest("anthropic", main)).toEqual(before);
  rmSync(main);
  expect(ingest(main)).toMatchObject({ status: "missing" });
  expect(store.getFileIngest("anthropic", main)!.status).toBe("missing");
  expect(callIds()).toEqual(["m1"]);
  expect(ingest(join(P, "random.jsonl"))).toMatchObject({ status: "missing", sessionId: null });
});

it("keeps an expired preview out of the call and out of the cursor", () => {
  write(main, asst({ mid: "m1", at: T0, block: text("secret-fixture"), stop: null }));            // the call stays open in the cursor
  ingest(main);
  expect(clearExpiredPreviews(T0 + 31 * 86_400_000)).toMatchObject({ calls: 1 });
  appendFileSync(main, asst({ mid: "m1", at: T0 + 5, block: text("late"), stop: "end_turn" }) + "\n");
  ingest(main, { now: T0 + 31 * 86_400_000 });
  expect(store.listSessionCalls(SID)[0].preview).toBeNull();
  expect(store.getFileIngest("anthropic", main)!.state).not.toContain("secret-fixture");
});

it("shows the newest call of a long unread file before its history", () => {
  const hist = Array.from({ length: 12 }, (_, i) => asst({ mid: `h${i}`, at: T0 + i }));
  write(main, prompt({ at: T0 - 1, uuid: "u-1" }), ...hist, asst({ mid: "new", at: T0 + 100, block: toolUse("toolu_n", "Bash") }));
  const r = ingest(main, { maxBytes: 0, tailBytes: 600 });
  expect(r).toMatchObject({ status: "ok", progressed: true });
  expect([r.remaining > 0, r.bytesRead < 1300]).toEqual([true, true]);
  expect(store.listSessionCalls(SID).map((c) => [c.call_id, c.turn_id])).toEqual([["new", null]]);   // visible now; its turn comes with the history
  appendFileSync(main, result({ id: "toolu_n", at: T0 + 150 }) + "\n");
  ingest(main, { maxBytes: 0, tailBytes: 600 });                                    // the tail keeps its own parser state: the result pairs up
  expect(store.listSessionSteps(SID)[0]).toMatchObject({ step_id: "toolu_n", outcome: "ok", duration_ms: 50 });
  let s; do { s = ingest(main, { maxBytes: 1500 }); } while (s.remaining > 0);       // history catches up on its own budget
  expect(callIds()).toHaveLength(13);
  expect(store.listSessionCalls(SID).every((c) => c.turn_id === `${SID}:turn:u-1`)).toBe(true);
  expect(state(main).tail).toBeNull();
});

it("never lets a provisional row overwrite what the sequential read stored", () => {
  const read = [prompt({ at: T0 - 1, uuid: "u-1" }), asst({ mid: "m1", at: T0, block: toolUse("toolu_1", "Bash") })];
  const newest = [asst({ mid: "m1", at: T0 + 50, block: text("tail-text") }), result({ id: "toolu_1", at: T0 + 60 })];
  write(main, ...read, ...newest);
  const bytes = (rows: string[]) => Buffer.byteLength(rows.join("\n") + "\n");
  expect(ingest(main, { maxBytes: bytes(read), tailBytes: bytes(newest) })).toMatchObject({ status: "ok", calls: 1, steps: 1 });
  expect(store.listSessionCalls(SID)).toEqual([expect.objectContaining({ call_id: "m1", turn_id: `${SID}:turn:u-1`, ended_at: T0, preview: null })]);
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining({ step_id: "toolu_1", turn_id: `${SID}:turn:u-1`, outcome: "running" })]);
  ingest(main);                                                                     // the sequential read brings both in with full context
  expect(store.listSessionCalls(SID)).toEqual([expect.objectContaining({ call_id: "m1", turn_id: `${SID}:turn:u-1`, ended_at: T0 + 50, preview: "tail-text" })]);
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining({ step_id: "toolu_1", outcome: "ok", duration_ms: 60 })]);
});

it("waits for a new subagent's meta file instead of guessing its id", () => {
  const fresh = join(P, SID, "subagents", "agent-z9.jsonl");
  write(fresh, asst({ mid: "z1", at: T0, sub: "z9" })); touch(fresh, T0 + 59_000);   // one second old
  expect(ingest(fresh)).toMatchObject({ status: "waiting", bytesRead: 0 });
  expect(store.getFileIngest("anthropic", fresh)).toBeNull();
  writeFileSync(fresh.replace(".jsonl", ".meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "toolu_Z" }));
  ingest(fresh);
  expect(store.listSessionCalls(SID)[0].agent_id).toBe(`${SID}:sub:toolu_Z`);
});

it("sends the optional Claude fields through the outbox as reported or NULL", () => {
  write(main, asst({ mid: "full", at: T0, skill: "superpowers:brainstorming", u: usage(4, 1031, 63502, 5036, NEWER) }), asst({ mid: "bare", at: T0 + 1 }));
  ingest(main);
  const sent = readOutboxPage(10, ["model_calls"]).batch.model_calls!;
  expect(sent).toEqual([
    expect.objectContaining({ call_id: "full", request_count: null, model_usage: null, output_tokens: 1031, reasoning_tokens: 385,
      cache_write_1h_tokens: 5000, attribution_plugin: "superpowers", service_tier: "standard", speed: "fast" }),
    expect.objectContaining({ call_id: "bare", request_count: null, model_usage: null, cache_write_1h_tokens: null, attribution_plugin: null, service_tier: null, speed: null })]);
  for (const row of sent) expect(validateSyncRow("model_calls", row)).toBeNull();
});

// Ruling T2-c4: a re-emitted tool_use arrives as "running"; it never reopens a closed step.
it("never moves a closed step back to running", () => {
  const use = (at: number) => asst({ mid: "m1", at, block: toolUse("toolu_1", "Bash", { command: "x" }) });
  write(main, prompt({ at: T0 - 1, uuid: "u-1" }), use(T0), result({ id: "toolu_1", at: T0 + 200 }));
  ingest(main);
  const closed = { step_id: "toolu_1", outcome: "ok", ended_at: T0 + 200, duration_ms: 200, duration_source: "timestamps", result_preview: "ok", result_bytes: 2 };
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining(closed)]);
  appendFileSync(main, use(T0 + 300) + "\n");                                       // the same block again, in a later chunk
  expect(ingest(main)).toMatchObject({ status: "ok", steps: 1 });
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining(closed)]);
  expect(store.listSessionCalls(SID)[0]).toMatchObject({ ended_at: T0 + 300, preview: null });     // ruling F3: a tool-use-only continued call has no preview
  writeFileSync(main + ".new", [prompt({ at: T0 - 1, uuid: "u-1" }), use(T0)].join("\n") + "\n");
  renameSync(main + ".new", main);                                                  // a replay that has lost the result
  ingest(main);
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining({ ...closed, turn_id: `${SID}:turn:u-1` })]);
});

// Ruling T3-c6: "unknown" is a provisional close; a real result replaces it, never the reverse.
it("lets a late real result replace an unknown close, and never the reverse", () => {
  const head = [prompt({ at: T0 - 1, uuid: "u-1" }), asst({ mid: "m1", at: T0, block: toolUse("toolu_1", "Bash") }),
    sys("turn_duration", T0 + 100, { durationMs: 101 })];                           // the turn ends while the tool still runs
  write(main, ...head);
  ingest(main);
  expect(store.listSessionSteps(SID)[0]).toMatchObject({ step_id: "toolu_1", outcome: "unknown", ended_at: null, duration_ms: null });
  appendFileSync(main, result({ id: "toolu_1", at: T0 + 400, isError: true, content: "boom" }) + "\n");
  ingest(main);
  const real = { step_id: "toolu_1", outcome: "error", ended_at: T0 + 400, duration_ms: 400, duration_source: "timestamps", result_preview: "boom", result_bytes: 4 };
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining(real)]);
  writeFileSync(main + ".new", head.join("\n") + "\n");
  renameSync(main + ".new", main);                                                  // a replay closes it as unknown again
  ingest(main);
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining(real)]);
  expect(state(main).skipped.orphan_result).toBeUndefined();
});

it("creates the session and agents for a transcript-only subagent, then widens their dates as earlier and later rows arrive", () => {
  write(a1, prompt({ at: T0 + 400, sub: "a1" }), asst({ mid: "s1", at: T0 + 500, sub: "a1", model: "claude-sonnet-5", u: usage(200, 20) }));
  ingest(a1);                                                                       // child first: the parent file is not read yet
  expect(db.getSession(SID, "local")).toMatchObject({ provider: "anthropic", status: "completed", project: "myproj", cwd: "/Users/me/myproj",
    started_at: T0 + 400, ended_at: T0 + 500 });
  expect(agentRow(SID)).toMatchObject({ parent_agent_id: null, type: "main", status: "completed", launch_method: null });
  expect(agentRow(`${SID}:sub:toolu_A`)).toEqual({ parent_agent_id: SID, type: "subagent", subagent_type: "Explore", status: "completed", description: "d",
    launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: SID, link_parent_agent_id: SID, transcript_agent_id: "a1",
    model: "claude-sonnet-5", started_at: T0 + 400, ended_at: T0 + 500 });
  expect(store.listSessionCalls(SID)[0].agent_id).toBe(`${SID}:sub:toolu_A`);
  write(main, prompt({ at: T0, uuid: "u-1" }));                                     // the parent's first tail holds only the prompt
  ingest(main);
  appendFileSync(main, asst({ mid: "p1", at: T0 + 100 }) + "\n"); ingest(main);
  expect(db.getSession(SID, "local")).toMatchObject({ started_at: T0, ended_at: T0 + 500 });
  expect(agentRow(SID)).toMatchObject({ started_at: T0 });
  appendFileSync(main, asst({ mid: "p2", at: T0 + 9000 }) + "\n"); ingest(main);
  expect(db.getSession(SID, "local")!.ended_at).toBe(T0 + 9000);
});

it("fills link columns on hook-created rows without touching their lifecycle", () => {
  hookRows("toolu_A");
  write(a1, asst({ mid: "s1", at: T0 - 500, sub: "a1" }));
  ingest(a1);
  expect(db.getSession(SID, "local")).toMatchObject({ status: "active", project: "hook-proj", started_at: T0, ended_at: null });
  expect(agentRow(`${SID}:sub:toolu_A`)).toMatchObject({ status: "working", description: "hook sub", started_at: T0, ended_at: null,
    link_quality: "exact", link_parent_agent_id: SID, transcript_agent_id: "a1" });
});

it("moves a nested subagent under its real parent from either piece of evidence", () => {
  hookRows("toolu_A", "toolu_B");                                                   // the hook could not tell who launched toolu_B
  write(a1, asst({ mid: "s1", at: T0, sub: "a1", block: toolUse("toolu_B", "Agent", { description: "d", subagent_type: "general-purpose", prompt: "p" }) }));
  ingest(a1);                                                                       // evidence 1: the parent's own Agent step
  const nested = { parent_agent_id: `${SID}:sub:toolu_A`, link_parent_agent_id: `${SID}:sub:toolu_A`, link_quality: "exact", status: "working" };
  expect(agentRow(`${SID}:sub:toolu_B`)).toMatchObject(nested);
  write(b2, asst({ mid: "b1", at: T0 + 10, sub: "b2" })); ingest(b2);               // evidence 2: the child's meta parentAgentId
  expect(agentRow(`${SID}:sub:toolu_B`)).toMatchObject({ ...nested, transcript_agent_id: "b2" });
  db.getDb().exec("DELETE FROM model_calls; DELETE FROM tool_steps; DELETE FROM turns; DELETE FROM file_ingest; DELETE FROM agents; DELETE FROM sessions");
  ingest(b2);                                                                       // transcript first, no hook rows at all
  expect(agentRow(`${SID}:sub:toolu_B`)).toMatchObject({ parent_agent_id: `${SID}:sub:toolu_A`, link_parent_agent_id: `${SID}:sub:toolu_A`, status: "completed" });
  expect(agentRow(`${SID}:sub:toolu_A`)).toMatchObject({ parent_agent_id: SID, transcript_agent_id: "a1", launch_method: "agent_tool" });
});

it("claims no Agent launch for a subagent that has no launching tool_use id", () => {
  write(w3, asst({ mid: "w1", at: T0, sub: "w3" })); write(n4, asst({ mid: "n1", at: T0 + 1, sub: "n4" }));
  ingest(w3); ingest(n4);
  expect(agentRow(`${SID}:sub:agent-w3`)).toMatchObject({ parent_agent_id: SID, subagent_type: "workflow-subagent", launch_method: null, link_quality: null,
    link_parent_agent_id: null, transcript_agent_id: "w3" });
  expect(agentRow(`${SID}:sub:agent-n4`)).toMatchObject({ parent_agent_id: SID, launch_method: null, transcript_agent_id: "n4" });
});

// Ruling T5-c2: a subagent's agent id is pinned at first read; a late meta file only adds link/fields.
it("keeps a subagent's pinned id when its meta file appears after the grace window", () => {
  const late = join(sub, "agent-z8.jsonl");
  write(late, asst({ mid: "z1", at: T0, sub: "z8", model: "claude-haiku-4" }));     // touched at T0: past META_GRACE_MS
  ingest(late);
  expect(agentRow(`${SID}:sub:agent-z8`)).toMatchObject({ parent_agent_id: SID, launch_method: null, link_quality: null,
    transcript_agent_id: "z8", model: "claude-haiku-4" });
  expect(store.listSessionCalls(SID)[0].agent_id).toBe(`${SID}:sub:agent-z8`);
  // Meta file arrives late, naming both a toolUseId and a parent subagent: the pinned id stays, only the link updates.
  writeFileSync(late.replace(".jsonl", ".meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "toolu_Z8", parentAgentId: "a1", description: "late" }));
  expect(ingest(late)).toMatchObject({ status: "ok", progressed: true });
  expect(agentRow(`${SID}:sub:agent-z8`)).toMatchObject({ parent_agent_id: `${SID}:sub:toolu_A`, launch_method: "agent_tool",
    link_quality: "exact", link_parent_session_id: SID, link_parent_agent_id: `${SID}:sub:toolu_A`, transcript_agent_id: "z8" });
  expect(agentRow(`${SID}:sub:toolu_Z8`)).toBeUndefined();
  expect(ingest(late)).toMatchObject({ status: "unchanged", bytesRead: 0, progressed: false });
  appendFileSync(late, asst({ mid: "z2", at: T0 + 20, sub: "z8", model: "claude-sonnet-5" }) + "\n");
  ingest(late);
  expect(store.listSessionCalls(SID).map((c) => [c.call_id, c.agent_id])).toEqual([["z1", `${SID}:sub:agent-z8`], ["z2", `${SID}:sub:agent-z8`]]);
  expect(agentRow(`${SID}:sub:agent-z8`)).toMatchObject({ model: "claude-sonnet-5", ended_at: T0 + 20 });
  expect(agentRow(`${SID}:sub:toolu_Z8`)).toBeUndefined();
});

// Ruling F4: provisional tail-only pass takes bounds/cwd/entrypoint from tail state, defaulting project to unknown-project.
it("creates a provisional session from tail state with unknown-project fallback and updates agent model", () => {
  const noCwd = (mid: string, at: number, model: string) => asst({ mid, at, model, extra: { cwd: null, entrypoint: null } });
  const hist = Array.from({ length: 12 }, (_, i) => noCwd(`h${i}`, T0 + i, "claude-haiku-4"));
  write(main, ...hist, noCwd("new", T0 + 100, "claude-sonnet-5"));
  ingest(main, { maxBytes: 0, tailBytes: 600 });
  expect(db.getSession(SID, "local")).toMatchObject({ status: "completed", project: "unknown-project", cwd: "", entrypoint: "cli",
    started_at: T0 + 100, ended_at: T0 + 100 });
  expect(agentRow(SID)).toMatchObject({ description: "unknown-project (Terminal)", model: "claude-sonnet-5", started_at: T0 + 100, ended_at: T0 + 100 });
  let r; do { r = ingest(main, { maxBytes: 1500 }); } while (r.remaining > 0);
  expect(db.getSession(SID, "local")).toMatchObject({ started_at: T0, ended_at: T0 + 100 });
  expect(agentRow(SID)).toMatchObject({ started_at: T0, ended_at: T0 + 100, model: "claude-sonnet-5" });
  const seqBefore = getDb().prepare("SELECT sync_seq FROM sessions WHERE machine_id = 'local' AND id = ?").get(SID) as { sync_seq: number };
  appendFileSync(main, noCwd("next", T0 + 100, "claude-opus-5") + "\n");            // same bounds, newer model
  ingest(main);
  const seqAfter = getDb().prepare("SELECT sync_seq FROM sessions WHERE machine_id = 'local' AND id = ?").get(SID) as { sync_seq: number };
  expect(seqAfter.sync_seq).toBe(seqBefore.sync_seq);                               // bounds already held: session row untouched
  expect(agentRow(SID)).toMatchObject({ model: "claude-opus-5" });
  const outbox = readOutboxPage(10, ["sessions", "agents"]).batch;
  for (const row of outbox.sessions ?? []) expect(validateSyncRow("sessions", row)).toBeNull();
  for (const row of outbox.agents ?? []) expect(validateSyncRow("agents", row)).toBeNull();
});

it("derives token_usage from calls across main and subagent files, never from an Agent result", () => {
  const p1 = { mid: "p1", at: T0, u: usage(1000, 1031, 50, 60, NEWER) };
  write(main, asst({ ...p1, block: text("a") }),
    asst({ ...p1, block: toolUse("toolu_A", "Agent", { description: "d", subagent_type: "Explore", prompt: "p" }) }),
    result({ id: "toolu_A", at: T0 + 9000, tur: { status: "completed", totalDurationMs: 8000, totalTokens: 113787,
      usage: { input_tokens: 2, output_tokens: 7504, cache_read_input_tokens: 74366, cache_creation_input_tokens: 31915 } } }));
  write(a1, asst({ mid: "s1", at: T0 + 500, sub: "a1", model: "claude-sonnet-5", u: usage(200, 20) }));
  ingest(main);
  expect(usageRows(SID)).toEqual([]);                                              // the subagent file is on disk and unread
  ingest(a1);
  expect(usageRows(SID)).toEqual([                                                 // one charge for a two-row call; 385 thinking tokens stay inside 1,031
    { model: "claude-fable-5", provider: "anthropic", input_tokens: 1000, output_tokens: 1031, cache_read_tokens: 50, cache_write_tokens: 60, cost: 0 },
    { model: "claude-sonnet-5", provider: "anthropic", input_tokens: 200, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0 }]);
  expect(store.listSessionSteps(SID)[0]).toMatchObject({ step_id: "toolu_A", child_agent_id: `${SID}:sub:toolu_A` });
  appendFileSync(main, asst({ mid: "p2", at: T0 + 10_000, u: usage(500, 50) }) + "\n"); ingest(main);
  expect(usageRows(SID)[0]).toMatchObject({ input_tokens: 1500, output_tokens: 1081 });
});

it("keeps legacy totals until the whole session is read, then replaces them and tombstones the stale model", () => {
  const legacy = (sid: string, model: string, input: number) => {                  // what the old watcher left behind
    if (!db.getSession(sid, "local")) db.createSession({ id: sid, status: "completed", project: "myproj", cwd: "/Users/me/myproj", entrypoint: "cli",
      started_at: T0, ended_at: T0, metadata: '{"transcript_backfill":true}' }, "anthropic");
    db.upsertTokenUsage({ session_id: sid, model, input_tokens: input, output_tokens: 9, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0, updated_at: 1 }, "anthropic");
  };
  legacy(SID, "claude-fable-5", 5000); legacy(SID, "claude-sonnet-5", 300); legacy(SID, "claude-old", 999); legacy(SID2, "claude-x", 7);
  write(main, asst({ mid: "p1", at: T0, u: usage(1000, 100) }), asst({ mid: "p2", at: T0 + 1, u: usage(500, 50) }));
  write(a1, asst({ mid: "s1", at: T0 + 500, sub: "a1", model: "claude-sonnet-5", u: usage(200, 20) }));
  const tombstones = () => db.getDb().prepare("SELECT table_name, row_key FROM sync_deletions").all();
  const totals = () => usageRows(SID).map((r) => [r.model, r.input_tokens]);
  vi.mocked(openSync).mockImplementation((p, ...rest) => { if (p === a1) throw Object.assign(new Error("io"), { code: "EIO" }); return actualOpenSync(p, ...rest); });
  expect(ingest(main, { maxBytes: 64 }).remaining).toBeGreaterThan(0);              // the main file spans two reads
  expect(ingest(a1).status).toBe("error");                                         // the first read of the child fails
  ingest(main);                                                                     // main is complete; the session is not
  expect(totals()).toEqual([["claude-fable-5", 5000], ["claude-old", 999], ["claude-sonnet-5", 300]]);
  expect(tombstones()).toEqual([]);
  vi.mocked(openSync).mockImplementation(actualOpenSync);
  ingest(a1);                                                                      // recovery completes the session
  expect(totals()).toEqual([["claude-fable-5", 1500], ["claude-sonnet-5", 200]]);
  expect(tombstones()).toEqual([{ table_name: "token_usage", row_key: JSON.stringify([SID, "claude-old"]) }]);
  expect(usageRows(SID2)).toHaveLength(1);                                          // no transcript: frozen
});

it("waits for a meta-grace subagent, an unfinished sibling slice, a provisional pass, and an empty sibling before deriving totals", () => {
  const fresh = join(sub, "agent-z9.jsonl");
  const empty = join(sub, "agent-e0.jsonl");
  const hist = Array.from({ length: 6 }, (_, i) => asst({ mid: `h${i}`, at: T0 + i, u: usage(10, 1) }));
  write(main, ...hist);
  write(a1, asst({ mid: "s1", at: T0 + 10, sub: "a1", u: usage(100, 10) }), asst({ mid: "s2", at: T0 + 11, sub: "a1", u: usage(50, 5) }));
  write(fresh, asst({ mid: "z1", at: T0 + 20, sub: "z9", u: usage(25, 2) }));
  touch(fresh, T0 + 59_000);                                                        // inside META_GRACE_MS, no meta yet
  file(empty, ""); touch(empty, T0);                                                // empty file on disk

  expect(ingest(main, { maxBytes: 0, tailBytes: 600 }).remaining).toBeGreaterThan(0); // provisional tail-only pass
  expect(usageRows(SID)).toEqual([]);
  expect(ingest(fresh).status).toBe("waiting");
  expect(ingest(a1, { maxBytes: 64 }).remaining).toBeGreaterThan(0);                // sibling cursor exists with eof = false
  ingest(main);                                                                     // main finishes, but fresh, a1 and empty are not at eof
  expect(usageRows(SID)).toEqual([]);
  ingest(a1);                                                                       // a1 finishes, fresh still waiting and empty unread
  expect(usageRows(SID)).toEqual([]);
  writeFileSync(fresh.replace(".jsonl", ".meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "toolu_Z" }));
  ingest(fresh);                                                                    // fresh finishes, empty still unread
  expect(usageRows(SID)).toEqual([]);
  ingest(empty);                                                                    // empty file reaches eof: session is now complete
  expect(usageRows(SID)).toEqual([
    { model: "claude-fable-5", provider: "anthropic", input_tokens: 235, output_tokens: 23, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0 },
  ]);
  const outbox = readOutboxPage(10, ["token_usage"]).batch.token_usage ?? [];
  expect(outbox).toHaveLength(1);
  expect(validateSyncRow("token_usage", outbox[0])).toBeNull();
});

describe.each([["original first", false], ["resumed session first", true]])("copied history, %s", (_name, resumedFirst) => {
  it("keeps each call with the session that made it", () => {
    write(main, prompt({ at: T0, uuid: "u-1" }), asst({ mid: "m1", at: T0 + 10, u: usage(100, 10), block: toolUse("toolu_1", "Bash") }));
    write(resumed, asst({ mid: "m1", at: T0 + 10, u: usage(100, 10) }),                                // copy that kept the original sessionId
      asst({ mid: "m1", at: T0 + 10, sid: SID2, u: usage(100, 10), block: toolUse("toolu_1", "Bash"), extra: { requestSessionId: SID } }));   // copy rewritten with the new id
    const order = resumedFirst ? [resumed, main] : [main, resumed];
    order.forEach((f) => ingest(f));
    appendFileSync(resumed, [result({ id: "toolu_1", at: T0 + 200, sid: SID2 }),                       // a copied result, on a later tail
      prompt({ at: T0 + 5000, uuid: "u-2", sid: SID2 }), asst({ mid: "m2", at: T0 + 5100, sid: SID2, u: usage(30, 3) })].join("\n") + "\n");   // genuinely new work
    order.forEach((f) => ingest(f));
    expect([callIds(SID), callIds(SID2)]).toEqual([["m1"], ["m2"]]);
    expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining({ step_id: "toolu_1", outcome: "running" })]);   // the copy's result did not close it
    expect(store.listSessionSteps(SID2)).toEqual([]);
    expect([turnIds(SID), turnIds(SID2)]).toEqual([[`${SID}:turn:u-1`], [`${SID2}:turn:u-2`]]);
    expect([usageRows(SID)[0].input_tokens, usageRows(SID2)[0].input_tokens]).toEqual([100, 30]);
    expect(state(resumed).skipped).toMatchObject({ foreign_session: 1, copied_history: 1, orphan_result: 1 });
  });
});

it("leaves a copy that carries no provenance with the session that stored it first", () => {
  write(main, asst({ mid: "m1", at: T0, block: toolUse("toolu_1", "Bash") })); ingest(main);
  write(resumed, asst({ mid: "m1", at: T0, sid: SID2, block: toolUse("toolu_1", "Bash") }), asst({ mid: "m2", at: T0 + 9, sid: SID2 })); ingest(resumed);
  expect([callIds(SID), callIds(SID2)]).toEqual([["m1"], ["m2"]]);
  expect(store.listSessionSteps(SID).map((s) => [s.step_id, s.session_id])).toEqual([["toolu_1", SID]]);
  expect(state(resumed).skipped.duplicate_other_session).toBe(1);
});

it("enforces ownership in provisional tails, across agents in one session, and without creating empty sessions", () => {
  const pad = Array.from({ length: 10 }, (_, i) => asst({ mid: `p${i}`, at: T0 + i }));
  write(main, ...pad, asst({ mid: "m1", at: T0 + 100, block: toolUse("toolu_1", "Bash") }));
  expect(ingest(main, { maxBytes: 0, tailBytes: 600 }).remaining).toBeGreaterThan(0);
  expect(store.listSessionCalls(SID)).toEqual([expect.objectContaining({ call_id: "m1", turn_id: null })]);
  // Another session's provisional tail with an unmarked copy and copied result touches neither provisional row and creates no session.
  const tailLines = [asst({ mid: "m1", at: T0 + 100, sid: SID2, block: toolUse("toolu_1", "Bash") }),
    result({ id: "toolu_1", at: T0 + 200, sid: SID2 })];
  write(resumed, ...pad, ...tailLines);
  const tailSize = Buffer.byteLength(tailLines.join("\n") + "\n") + 1;
  expect(ingest(resumed, { maxBytes: 0, tailBytes: tailSize }).remaining).toBeGreaterThan(0);
  expect([callIds(SID), callIds(SID2)]).toEqual([["m1"], []]);
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining({ step_id: "toolu_1", outcome: "running", turn_id: null })]);
  expect(db.getSession(SID2, "local")).toBeUndefined();
  expect(state(resumed).tail.state.skipped).toMatchObject({ duplicate_other_session: 1, orphan_result: 1 });
  // Sequential pass on a file with only a copied late result also leaves no phantom session.
  const sid3 = "22222222-3333-4444-8555-666666666666";
  const onlyResult = join(P, `${sid3}.jsonl`);
  write(onlyResult, result({ id: "toolu_1", at: T0 + 250, sid: sid3 }));
  ingest(onlyResult);
  expect(db.getSession(sid3, "local")).toBeUndefined();
  expect(state(onlyResult).skipped.orphan_result).toBe(1);
  // A subagent in the same session cannot close the main agent's step either.
  write(a1, result({ id: "toolu_1", at: T0 + 300, sub: "a1" }));
  ingest(a1);
  expect(store.listSessionSteps(SID)).toEqual([expect.objectContaining({ step_id: "toolu_1", outcome: "running" })]);
  expect(agentRow(`${SID}:sub:toolu_A`)).toBeUndefined();
  expect(state(a1).skipped.orphan_result).toBe(1);
});

const DAY = 86_400_000;
const NOW = T0 + 60_000;
const FLOOR = NOW - 30 * DAY;

function orphans(): number {
  const d = getDb();
  let count = 0;
  for (const table of ["model_calls", "tool_steps", "turns", "agents"]) {
    count += (d.prepare(
      `SELECT COUNT(*) AS n FROM ${table} r WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.machine_id = r.machine_id AND s.id = r.session_id)`,
    ).get() as { n: number }).n;
  }
  return count;
}

function replace(path: string): void {
  const before = statSync(path).mtimeMs;
  copyFileSync(path, path + ".copy");
  renameSync(path + ".copy", path);
  touch(path, before + 1000);
}

it("does not bring back a purged session when its transcript is touched or copied", () => {
  write(main, prompt({ at: NOW - 40 * DAY, uuid: "u-1" }), asst({ mid: "old1", at: NOW - 40 * DAY + 10, u: usage(100, 10) }));
  ingest(main);                                                                    // read while retention was off
  db.purgeOlderThan(FLOOR);                                                        // the real purge
  expect([db.getSession(SID, "local") ?? null, callIds()]).toEqual([null, []]);
  replace(main);
  expect(ingest(main, { retentionFloor: FLOOR })).toMatchObject({ status: "ok", calls: 0 });
  expect([db.getSession(SID, "local") ?? null, callIds(), usageRows(SID), orphans()]).toEqual([null, [], [], 0]);
  expect(state(main).skipped.retention_skipped).toBe(1);
  const never = join(P, `${SID2}.jsonl`);                                          // same age, never read: the first start after the upgrade
  write(never, asst({ mid: "n1", at: NOW - 40 * DAY, sid: SID2 }));
  ingest(never, { retentionFloor: FLOOR });
  expect([db.getSession(SID2, "local") ?? null, callIds(SID2), store.getFileIngest("anthropic", never)!.byte_offset]).toEqual([null, [], statSync(never).size]);
  expect(state(never).skipped.retention_skipped).toBe(1);
  expect(orphans()).toBe(0);
});

it("reads every member of a session the purge keeps, however old the file", () => {
  write(main, prompt({ at: NOW - 20 * DAY, uuid: "u-1" }), asst({ mid: "p1", at: NOW - 20 * DAY + 10 }));
  write(a1, asst({ mid: "s1", at: NOW - 20 * DAY + 500, sub: "a1" })); touch(a1, NOW - 35 * DAY);   // file older than the window; its session is not
  ingest(a1, { retentionFloor: FLOOR }); ingest(main, { retentionFloor: FLOOR });
  expect(callIds()).toEqual(["p1", "s1"]);
  expect(db.getSession(SID, "local")!.started_at).toBe(NOW - 20 * DAY);
});

it("records only the new work of a purged session that is resumed", () => {
  write(main, prompt({ at: NOW - 40 * DAY, uuid: "u-1" }), asst({ mid: "old1", at: NOW - 40 * DAY + 10, u: usage(100, 10) }));
  ingest(main); db.purgeOlderThan(FLOOR);
  appendFileSync(main, asst({ mid: "new1", at: NOW - 500, u: usage(30, 3) }) + "\n");
  ingest(main, { retentionFloor: FLOOR });
  const after = () => [callIds(), usageRows(SID).map((r) => r.input_tokens), db.getSession(SID, "local")!.started_at, orphans()];
  expect(after()).toEqual([["new1"], [30], NOW - 500, 0]);                         // the purged 100 is not counted a second time
  replace(main);                                                                   // worst case: the whole file is read again from byte 0
  ingest(main, { retentionFloor: FLOOR });
  expect(after()).toEqual([["new1"], [30], NOW - 500, 0]);
  db.getDb().exec("DELETE FROM model_calls; DELETE FROM tool_steps; DELETE FROM turns; DELETE FROM token_usage; DELETE FROM agents; DELETE FROM sessions");
  db.createSession({ id: SID, status: "active", project: "myproj", cwd: "/Users/me/myproj", entrypoint: "cli", started_at: NOW - 1000, ended_at: null, metadata: null }, "anthropic");
  replace(main);                                                                   // the hook re-created the session first: same outcome
  ingest(main, { retentionFloor: FLOOR });
  expect([callIds(), db.getSession(SID, "local")!.started_at, orphans()]).toEqual([["new1"], NOW - 1000, 0]);
});

it("keeps seen across multi-slice replays, skips old provisional tails and mainless subagents, and filters steps and turns", () => {
  // Multi-slice replay of a purged session that got new work before being replaced.
  write(main, prompt({ at: NOW - 40 * DAY, uuid: "u-1" }),
    asst({ mid: "old1", at: NOW - 40 * DAY + 10, u: usage(100, 10), block: toolUse("toolu_old", "Bash") }),
    result({ id: "toolu_old", at: NOW - 40 * DAY + 20 }),
    sys("turn_duration", NOW - 40 * DAY + 30, { durationMs: 30 }));
  ingest(main); db.purgeOlderThan(FLOOR);
  appendFileSync(main, [
    prompt({ at: NOW - 600, uuid: "u-2" }),
    asst({ mid: "new1", at: NOW - 500, u: usage(30, 3), block: toolUse("toolu_new", "Bash") }),
    result({ id: "toolu_new", at: NOW - 400 }),
  ].join("\n") + "\n");
  replace(main);
  let r;
  do { r = ingest(main, { retentionFloor: FLOOR, maxBytes: 128 }); } while (r.remaining > 0);
  expect(callIds()).toEqual(["new1"]);
  expect(store.listSessionSteps(SID).map((s) => s.step_id)).toEqual(["toolu_new"]);
  expect(turnIds(SID)).toEqual([`${SID}:turn:u-2`]);
  expect(db.getSession(SID, "local")!.started_at).toBe(NOW - 500);
  expect(usageRows(SID).map((u) => u.input_tokens)).toEqual([30]);
  expect(state(main).skipped.retention_skipped).toBe(1);
  expect(orphans()).toBe(0);

  // Never-read old file: provisional tail-only pass and multi-slice sequential read both drop everything.
  const never = join(P, `${SID2}.jsonl`);
  const oldPad = Array.from({ length: 8 }, (_, i) => asst({ mid: `o${i}`, at: NOW - 40 * DAY + i, sid: SID2 }));
  write(never, ...oldPad);
  expect(ingest(never, { retentionFloor: FLOOR, maxBytes: 0, tailBytes: 600 })).toMatchObject({ status: "ok", calls: 0 });
  expect([db.getSession(SID2, "local") ?? null, callIds(SID2), orphans()]).toEqual([null, [], 0]);
  do { r = ingest(never, { retentionFloor: FLOOR, maxBytes: 128 }); } while (r.remaining > 0);
  expect([db.getSession(SID2, "local") ?? null, callIds(SID2), state(never).skipped.retention_skipped, orphans()]).toEqual([null, [], 8, 0]);
  expect(state(never).seen).toBe(NOW - 40 * DAY + 7);

  // Subagent with no main transcript falls back to its own first timestamp.
  const sid3 = "33333333-4444-4555-8666-777777777777";
  const orphanSub = agent(join(P, sid3, "subagents"), "x1", { agentType: "Explore", toolUseId: "toolu_X" });
  write(orphanSub, asst({ mid: "x1", at: NOW - 40 * DAY, sid: sid3, sub: "x1" }));
  expect(ingest(orphanSub, { retentionFloor: FLOOR })).toMatchObject({ status: "ok", calls: 0 });
  expect([db.getSession(sid3, "local") ?? null, callIds(sid3), orphans()]).toEqual([null, [], 0]);

  // An old session that has not been purged yet keeps accepting new rows from its started_at.
  const sid4 = "44444444-5555-4666-8777-888888888888";
  const unpurged = join(P, `${sid4}.jsonl`);
  write(unpurged, asst({ mid: "k1", at: NOW - 40 * DAY, sid: sid4, u: usage(10, 1) }));
  ingest(unpurged);
  appendFileSync(unpurged, asst({ mid: "k2", at: NOW - 40 * DAY + 100, sid: sid4, u: usage(20, 2) }) + "\n");
  ingest(unpurged, { retentionFloor: FLOOR });
  expect(callIds(sid4)).toEqual(["k1", "k2"]);
  expect(db.getSession(sid4, "local")!.started_at).toBe(NOW - 40 * DAY);
});

it("keeps a carried-over turn without widening session start, and keeps sessions with unknown start time", () => {
  // Carried-over open turn: old turn started 40 days ago, new call joins it after purge, then turn_duration closes it.
  write(main, prompt({ at: NOW - 40 * DAY, uuid: "u-carry" }),
    asst({ mid: "old1", at: NOW - 40 * DAY + 10, u: usage(100, 10) }));
  ingest(main); db.purgeOlderThan(FLOOR);
  appendFileSync(main, asst({ mid: "new1", at: NOW - 500, u: usage(30, 3) }) + "\n");
  ingest(main, { retentionFloor: FLOOR });
  expect(callIds()).toEqual(["new1"]);
  expect(turnIds(SID)).toEqual([`${SID}:turn:u-carry`]);
  expect(db.getSession(SID, "local")!.started_at).toBe(NOW - 500);
  expect(agentRow(SID)).toMatchObject({ started_at: NOW - 500 });
  // Closing the carried-over turn in a later chunk updates the turn without pulling session started_at back 40 days.
  appendFileSync(main, sys("turn_duration", NOW - 400, { durationMs: 500 }) + "\n");
  ingest(main, { retentionFloor: FLOOR });
  expect(db.getSession(SID, "local")).toMatchObject({ started_at: NOW - 500, ended_at: NOW - 400 });
  expect(getDb().prepare("SELECT outcome, ended_at, duration_ms FROM turns WHERE turn_id = ?").get(`${SID}:turn:u-carry`))
    .toEqual({ outcome: "completed", ended_at: NOW - 400, duration_ms: 500 });
  expect(orphans()).toBe(0);

  // Unknown began (no "timestamp" in the first 65,536 bytes): kept as a non-purged session.
  const noHeadTs = join(P, `${SID2}.jsonl`);
  write(noHeadTs, JSON.stringify({ type: "attachment", pad: "x".repeat(70_000) }),
    asst({ mid: "u1", at: NOW - 40 * DAY, sid: SID2 }));
  expect(ingest(noHeadTs, { retentionFloor: FLOOR })).toMatchObject({ status: "ok", calls: 1 });
  expect(callIds(SID2)).toEqual(["u1"]);
  expect(db.getSession(SID2, "local")!.started_at).toBe(NOW - 40 * DAY);
});

/** A new inode and mtime force a full re-read; the bytes are the caller's. */
function republish(path: string, mtime: number, body: string): void {
  const next = `${path}.new`;
  writeFileSync(next, body);
  utimesSync(next, mtime / 1000, mtime / 1000);
  renameSync(next, path);
}
function version(table: string, column: string, id: string): { updated_at: number; sync_seq: number } {
  return getDb().prepare(
    `SELECT updated_at, sync_seq FROM ${table} WHERE machine_id = 'local' AND provider = 'anthropic' AND ${column} = ?`,
  ).get(id) as { updated_at: number; sync_seq: number };
}

it("floors a changed Claude row above its stored version when the clock moves backwards, and does not rewrite an unchanged row", () => {
  const high = T0 + 500_000;
  const early = T0 + 1_000;
  const promptLine = prompt({ at: T0, uuid: "00000000-0000-4000-8000-0000000000a1" });
  const openLine = asst({ mid: "m1", at: T0 + 10, uuid: "00000000-0000-4000-8000-0000000000a2", block: toolUse("toolu_1", "Bash", { command: "x" }), u: usage(10, 5) });
  const resultLine = result({ id: "toolu_1", at: T0 + 80 });
  const closeLine = asst({ mid: "m1", at: T0 + 90, uuid: "00000000-0000-4000-8000-0000000000a4", stop: "end_turn", u: usage(10, 9) });
  const changedBody = [promptLine, openLine, resultLine, closeLine].join("\n") + "\n";

  write(main, promptLine, openLine);
  ingest(main, { now: high });
  const turnId = `${SID}:turn:00000000-0000-4000-8000-0000000000a1`;
  const before = {
    call: version("model_calls", "call_id", "m1"),
    step: version("tool_steps", "step_id", "toolu_1"),
    turn: version("turns", "turn_id", turnId),
  };
  expect([before.call.updated_at, before.step.updated_at, before.turn.updated_at]).toEqual([high, high, high]);
  expect(store.listSessionSteps(SID).find((s) => s.step_id === "toolu_1")!.outcome).toBe("running");

  appendFileSync(main, [resultLine, closeLine].join("\n") + "\n");
  ingest(main, { now: early });
  expect(store.listSessionCalls(SID).find((c) => c.call_id === "m1")).toMatchObject({ output_tokens: 9, updated_at: high + 1 });
  expect(store.listSessionSteps(SID).find((s) => s.step_id === "toolu_1")).toMatchObject({ outcome: "ok", updated_at: high + 1 });
  expect(version("turns", "turn_id", turnId)).toMatchObject({ updated_at: high + 1 });
  expect(version("model_calls", "call_id", "m1").updated_at).toBeGreaterThan(early);

  const stamped = {
    call: version("model_calls", "call_id", "m1"),
    step: version("tool_steps", "step_id", "toolu_1"),
    turn: version("turns", "turn_id", turnId),
  };
  republish(main, T0 + 10, changedBody);
  ingest(main, { now: early - 500 });
  expect(version("model_calls", "call_id", "m1")).toEqual(stamped.call);
  expect(version("tool_steps", "step_id", "toolu_1")).toEqual(stamped.step);
  expect(version("turns", "turn_id", turnId)).toEqual(stamped.turn);

  expect(store.deleteSyncedRows("model_calls", [["anthropic", "m1"]])).toBe(1);
  const tombstone = getDb().prepare(
    "SELECT deleted_at FROM sync_deletions WHERE machine_id = 'local' AND table_name = 'model_calls' AND row_key = ?",
  ).pluck().get(JSON.stringify(["anthropic", "m1"])) as number;
  const stepHeld = version("tool_steps", "step_id", "toolu_1");
  const turnHeld = version("turns", "turn_id", turnId);
  republish(main, T0 + 20, changedBody);
  ingest(main, { now: early - 800 });
  expect(version("model_calls", "call_id", "m1").updated_at).toBe(tombstone + 1);
  expect(version("tool_steps", "step_id", "toolu_1")).toEqual(stepHeld);
  expect(version("turns", "turn_id", turnId)).toEqual(turnHeld);
});

it("floors a changed hook step above its stored version when the clock moves backwards, and does not rewrite an unchanged step", () => {
  const high = T0 + 500_000;
  const early = T0 + 1_000;
  const start = {
    kind: "start" as const, stepId: "toolu_h", sessionId: SID, agentId: SID, toolName: "Bash",
    at: T0, content: "echo hi", filesAffected: null, childAgentId: null, skill: null,
  };
  const end = { ...start, kind: "end" as const, at: T0 + 20, content: "ok", outcome: "ok" as const };

  expect(recordHookStep(start, "local", high)).toBe(true);
  const opened = version("tool_steps", "step_id", "toolu_h");
  expect(opened.updated_at).toBe(high);
  expect(recordHookStep(start, "local", early)).toBe(false);
  expect(version("tool_steps", "step_id", "toolu_h")).toEqual(opened);

  expect(recordHookStep(end, "local", early)).toBe(true);
  const finished = version("tool_steps", "step_id", "toolu_h");
  expect(finished.updated_at).toBe(high + 1);
  expect(finished.updated_at).toBeGreaterThan(early);
  expect(store.listSessionSteps(SID).find((s) => s.step_id === "toolu_h")).toMatchObject({ outcome: "ok", updated_at: high + 1 });
  expect(recordHookStep(end, "local", early - 10)).toBe(false);
  expect(version("tool_steps", "step_id", "toolu_h")).toEqual(finished);

  expect(store.deleteSyncedRows("tool_steps", [["anthropic", "toolu_h"]])).toBe(1);
  const tombstone = getDb().prepare(
    "SELECT deleted_at FROM sync_deletions WHERE machine_id = 'local' AND table_name = 'tool_steps' AND row_key = ?",
  ).pluck().get(JSON.stringify(["anthropic", "toolu_h"])) as number;
  expect(recordHookStep(start, "local", early)).toBe(true);
  expect(version("tool_steps", "step_id", "toolu_h").updated_at).toBe(tombstone + 1);
});
