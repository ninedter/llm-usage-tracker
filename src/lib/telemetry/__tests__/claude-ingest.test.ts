import { appendFileSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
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
const { getDb } = await import("@/lib/db");
const store = await import("@/lib/telemetry/store");
const { clearExpiredPreviews } = await import("@/lib/telemetry/retention");
const { readOutboxPage } = await import("@/lib/sync/outbox");
const { ingestClaudeFile, resolveClaudeAgent, sessionGroupFiles } = await import("@/lib/telemetry/claude-ingest");

const TABLES = ["model_calls", "tool_steps", "turns", "file_ingest", "token_usage", "daily_usage", "sync_deletions",
  "agent_events", "agents", "sessions", "app_settings"];
const roots: string[] = [];
let root: string, P: string, sub: string, main: string, a1: string, b2: string, w3: string, n4: string;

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
