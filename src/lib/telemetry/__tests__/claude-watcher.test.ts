import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { drainNudgedTranscripts, nudgeClaudeTranscript } from "@/lib/telemetry/claude-calls";
import { LIVE_WINDOW_MS } from "@/lib/telemetry/claude-ingest";
import { asst, prompt, SID, T0 } from "./fixtures/claude-lines";
import { claudeCutoverAt, createClaudeTailer, discoverTranscriptFiles } from "@/lib/providers/claude-watcher";

const dataDir = mkdtempSync(join(tmpdir(), "claude-watcher-db-"));
process.env.LLM_DATA_DIR = dataDir;
const savedProjectsDir = process.env.CLAUDE_PROJECTS_DIR;
const db = await import("@/lib/db");
const { getDb } = db;
const store = await import("@/lib/telemetry/store");

const TABLES = ["model_calls", "tool_steps", "turns", "file_ingest", "token_usage", "daily_usage", "sync_deletions",
  "agent_events", "agents", "sessions", "app_settings"];
const roots: string[] = [];
const NOW = T0 + 86_400_000;
let root: string, P: string, sub: string, main: string, w3: string;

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
const cursor = (p: string) => store.getFileIngest("anthropic", p);
const atEnd = (p: string) => JSON.parse(cursor(p)!.state!).eof === true;
const callIds = (sid = SID) => store.listSessionCalls(sid).map((c) => c.call_id);
const sidOf = (c: string) => `${c.repeat(8)}-0000-4000-8000-000000000000`;
const fileOf = (c: string) => join(P, sidOf(c) + ".jsonl");
const row = (c: string, mid: string, at: number) => asst({ mid, at, sid: sidOf(c) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  if (savedProjectsDir === undefined) delete process.env.CLAUDE_PROJECTS_DIR;
  else process.env.CLAUDE_PROJECTS_DIR = savedProjectsDir;
  drainNudgedTranscripts();
  root = mkdtempSync(join(tmpdir(), "claude-watcher-"));
  roots.push(root);
  P = join(root, "-Users-me-myproj");
  const subDir = join(P, SID, "subagents");
  main = join(P, `${SID}.jsonl`);
  sub = agent(subDir, "a1", { agentType: "Explore", toolUseId: "toolu_A", description: "d", spawnDepth: 1 });
  agent(subDir, "b2", { agentType: "general-purpose", toolUseId: "toolu_B", parentAgentId: "a1", spawnDepth: 2 });
  w3 = agent(join(subDir, "workflows", "wf_1"), "w3", { agentType: "workflow-subagent", spawnDepth: 1 });
  agent(subDir, "n4");
  const database = getDb();
  for (const table of TABLES) database.prepare(`DELETE FROM ${table}`).run();
});

afterAll(() => {
  vi.useRealTimers();
  if (savedProjectsDir === undefined) delete process.env.CLAUDE_PROJECTS_DIR;
  else process.env.CLAUDE_PROJECTS_DIR = savedProjectsDir;
  drainNudgedTranscripts();
  getDb().close();
  for (const dir of [...roots, dataDir]) rmSync(dir, { recursive: true, force: true });
});

it("discovers main and agent transcripts and nothing else, and does not requeue a finished file over a fraction of a millisecond", () => {
  write(main, asst({ mid: "m1", at: T0 })); write(sub, asst({ mid: "s1", at: T0, sub: "a1" })); write(w3, asst({ mid: "w1", at: T0, sub: "w3" }));
  write(join(P, SID, "notes.jsonl"), "{}"); write(join(P, "random.jsonl"), "{}"); write(join(P, SID, "tool-results", "x.txt"), "x");
  for (const f of [main, sub, w3]) utimesSync(f, (NOW - 3_600_000) / 1000 + 0.0004567, (NOW - 3_600_000) / 1000 + 0.0004567);
  const found = discoverTranscriptFiles(root);
  expect(found.map((f) => f.path).sort()).toEqual([main, sub, w3].sort());
  expect(found.every((f) => Number.isInteger(f.mtimeMs))).toBe(true);
  const tailer = createClaudeTailer(root, { cutoverAt: NOW });
  expect(tailer.discover(NOW)).toBe(3);
  tailer.tick(NOW);
  expect([main, sub, w3].map((f) => cursor(f)!.status)).toEqual(["done", "done", "done"]);
  expect(tailer.discover(NOW + 60_000)).toBe(0);
  expect(store.listSessionCalls(SID).every((c) => c.origin === "backfill")).toBe(true);
});

it("keeps every tick inside its byte budget, serves live appends first and still moves history", () => {
  for (const c of ["a", "b", "c"]) { write(fileOf(c), row(c, `${c}0`, NOW - 9000)); touch(fileOf(c), NOW - 1000); }     // three live sessions
  for (const c of ["e", "f"]) { write(fileOf(c), row(c, `${c}0`, T0)); touch(fileOf(c), NOW - 3 * 3_600_000); }          // two finished ones
  const BUDGET = 4000, LONGEST = 700;                                               // every fixture line is shorter than LONGEST bytes
  const tailer = createClaudeTailer(root, { cutoverAt: NOW - 60_000, budgetBytes: BUDGET, liveReserveBytes: 1000, liveSliceBytes: 1000 });
  tailer.discover(NOW); for (let i = 0; i < 5; i++) tailer.tick(NOW);              // everything so far is read
  expect(["a", "b", "c", "e", "f"].every((c) => atEnd(fileOf(c)))).toBe(true);
  for (const c of ["a", "b", "c"]) appendFileSync(fileOf(c), row(c, `${c}1`, NOW - 100) + "\n");
  const hist = Array.from({ length: 12 }, (_, i) => row("d", `d${i}`, T0 + i));     // a resumed transcript nobody has read: about 6 KB of history, one new call
  write(fileOf("d"), prompt({ at: T0 - 1, uuid: "u-1", sid: sidOf("d") }), ...hist, row("d", "dnew", NOW - 50));
  process.env.CLAUDE_PROJECTS_DIR = root; nudgeClaudeTranscript(fileOf("d"));
  let t = tailer.tick(NOW);
  // The plan's cap is BUDGET + one line. The read that crosses the budget also re-reads
  // its cursor fingerprints (head, previous mark, new mark — 256 bytes each), so four
  // real ingests cost 4967 here: three appends at 1237 and a 1000-byte tail at 1256.
  expect(t.bytes).toBeLessThanOrEqual(BUDGET + LONGEST + 3 * 256);
  for (const c of ["a", "b", "c"]) expect(callIds(sidOf(c))).toEqual([`${c}0`, `${c}1`]);   // every live append is visible after one tick
  expect(callIds(sidOf("d"))).toContain("dnew");                                    // and so is the newest call of the unread transcript
  expect(atEnd(fileOf("d"))).toBe(false);                                           // its history waits for the history share
  let ticks = 1;
  while (!atEnd(fileOf("d")) && ticks < 20) { t = tailer.tick(NOW + ticks++ * 2000);
    expect(t.bytes).toBeLessThanOrEqual(BUDGET + LONGEST); expect(t.bytes).toBeGreaterThan(0); }   // bounded, and always moving forward
  expect(atEnd(fileOf("d"))).toBe(true);
  expect(callIds(sidOf("d"))).toHaveLength(13);
  expect(store.listSessionCalls(sidOf("d")).every((c) => c.turn_id === `${sidOf("d")}:turn:u-1`)).toBe(true);
});

it("spends no read and no cursor write on an idle file, even one with a half-written last line", () => {
  const m2 = asst({ mid: "m2", at: NOW - 1000 });
  write(main, asst({ mid: "m1", at: NOW - 2000 })); appendFileSync(main, m2.slice(0, 50)); touch(main, NOW - 1000);
  const tailer = createClaudeTailer(root, { cutoverAt: NOW - 60_000 });
  tailer.discover(NOW);
  expect(tailer.tick(NOW).bytes).toBeGreaterThan(0);
  const held = cursor(main)!;
  expect(tailer.tick(NOW + 2000)).toEqual({ files: [], bytes: 0 });
  expect(cursor(main)).toEqual(held);
  const later = NOW + LIVE_WINDOW_MS + 60_000;                                      // still half-written five minutes on: no longer tailed, offset kept
  tailer.discover(later); tailer.tick(later);
  expect(cursor(main)).toMatchObject({ byte_offset: held.byte_offset, status: "done" });
  expect(tailer.tick(later + 2000)).toEqual({ files: [], bytes: 0 });
  expect(tailer.discover(later + 60_000)).toBe(0);
  appendFileSync(main, m2.slice(50) + "\n"); touch(main, later + 119_000);
  tailer.discover(later + 120_000); tailer.tick(later + 120_000);
  expect(callIds()).toEqual(["m1", "m2"]);
});

it("tails a nudged transcript and its new subagent file without waiting for a discovery scan", () => {
  process.env.CLAUDE_PROJECTS_DIR = root;
  const tailer = createClaudeTailer(root, { cutoverAt: NOW - 60_000 });
  write(main, asst({ mid: "m1", at: NOW - 500 })); touch(main, NOW);
  nudgeClaudeTranscript(main);
  expect(tailer.tick(NOW).files).toEqual([main]);
  write(sub, asst({ mid: "s1", at: NOW + 1000, sub: "a1" })); touch(sub, NOW + 1000);
  expect(tailer.tick(NOW + 2000).files).toEqual([sub]);
  expect(callIds()).toEqual(["m1", "s1"]);
});

it("applies the purge window to discovered and nudged files alike, and fixes the cutover time once", () => {
  write(main, asst({ mid: "m1", at: NOW - 40 * 86_400_000 })); touch(main, NOW - 1000);   // an old session whose file was just touched
  db.setSetting("retention_enabled", "1"); db.setSetting("retention_days", "30");
  process.env.CLAUDE_PROJECTS_DIR = root; nudgeClaudeTranscript(main);
  const tailer = createClaudeTailer(root, { cutoverAt: NOW });
  tailer.discover(NOW); tailer.tick(NOW);
  // getSession is declared to return null; better-sqlite3 yields undefined when the row is absent.
  expect([db.getSession(SID, "local") ?? null, callIds()]).toEqual([null, []]);
  expect(cursor(main)!.byte_offset).toBe(statSync(main).size);                      // read once, written nowhere
  expect(tailer.tick(NOW + 2000).bytes).toBe(0);
  expect([claudeCutoverAt(NOW), claudeCutoverAt(NOW + 5000)]).toEqual([NOW, NOW]);
});
