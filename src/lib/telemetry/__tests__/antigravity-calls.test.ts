import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toPreview } from "../redact";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const DAY = 86_400_000;
const T = Date.UTC(2026, 11, 11, 12, 0, 0);
const S16 = "a".repeat(16);
const HOOK_ID = "b".repeat(16);
const SESSION = `agy:${S16}`;
const CALL = `${SESSION}:step:7`;
const TURN = `${SESSION}:inv:${HOOK_ID}`;
const PARENT = "a".repeat(16);
const REFERENCE = "b".repeat(16);
const CHILD = "c".repeat(16);

let dataDir: string;
let usageDir: string;
let db: Database.Database;
let ingest: typeof import("../antigravity-calls");
let store: typeof import("../store");

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T);
  dataDir = mkdtempSync(join(tmpdir(), "agy-calls-db-"));
  usageDir = mkdtempSync(join(tmpdir(), "agy-calls-usage-"));
  vi.stubEnv("LLM_DATA_DIR", dataDir);
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", usageDir);
  vi.resetModules();
  ingest = await import("../antigravity-calls");
  store = await import("../store");
  ingest.resetAntigravityDueForTests();
  db = (await import("@/lib/db")).getDb();
});

afterEach(() => {
  if (db?.open) db.close();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeBytes(rel: string, bytes: Buffer): Buffer {
  const path = join(usageDir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return bytes;
}

function writeJsonLine(rel: string, value: unknown): Buffer {
  return writeBytes(rel, Buffer.from(`${JSON.stringify(value)}\n`));
}

function notice(rel: string, bytes: Buffer): string {
  return `${rel} ${sha256(bytes)}`;
}

function writeJournal(name: string, lines: string[], generation = "ab".repeat(32)): void {
  const body = [`gen ${generation}`, ...lines].join("\n") + "\n";
  writeBytes(join("calls", name), Buffer.from(body));
}

function appendJournal(name: string, line: string): void {
  const path = join(usageDir, "calls", name);
  writeFileSync(path, readFileSync(path, "utf8") + (line.endsWith("\n") ? line : `${line}\n`));
}

function appendRaw(name: string, text: string): void {
  const path = join(usageDir, "calls", name);
  writeFileSync(path, readFileSync(path, "utf8") + text);
}

function planner(step: number, session: string, extra: Record<string, unknown> = {}) {
  return {
    v: 1, t: "planner", s: session, step, at: T - 1, model: "model-a", status: "DONE",
    inputTokens: 25, outputTokens: 8, cacheReadTokens: 116, reply: "reply [REDACTED]",
    origin: "live", sourceOffset: 40, sourceLine: 3, rev: "rev-1",
    tools: [
      { i: 0, name: "read_file", input: '{"a":[{"value":"[REDACTED]"}]}', inputBytes: 99, result: null, resultBytes: null },
      { i: 1, name: "mcp__srv__list", input: '{"q":"x"}', inputBytes: 10, result: null, resultBytes: null },
    ],
    ...extra,
  };
}

function hookRecord(done: boolean, extra: Record<string, unknown> = {}) {
  return {
    v: 1, t: "hook", s: S16, id: HOOK_ID, model: "model-a", b: T,
    c: done ? T + 37 : null, d: done ? 37 : null, origin: "live", ...extra,
  };
}

function turn(id = HOOK_ID): { turn_id: string; started_at: number; ended_at: number | null; outcome: string; duration_ms: number | null } {
  return db.prepare("SELECT turn_id, started_at, ended_at, outcome, duration_ms FROM turns WHERE turn_id = ?")
    .get(`${SESSION}:inv:${id}`) as { turn_id: string; started_at: number; ended_at: number | null; outcome: string; duration_ms: number | null };
}

function run(now = T, opts: { maxBytes?: number; maxEntries?: number } = {}) {
  vi.setSystemTime(now);
  return ingest.ingestAntigravityCalls({ now, ...opts });
}

/** Write one record and add its notice to the journal, creating the journal on first use. */
function publish(rel: string, value: unknown, journal: string): Buffer {
  const bytes = writeJsonLine(rel, value);
  if (existsSync(join(usageDir, "calls", journal))) appendJournal(journal, notice(rel, bytes));
  else writeJournal(journal, [notice(rel, bytes)]);
  return bytes;
}

function plannerAt(session: string, step: number, at: number, extra: Record<string, unknown> = {}) {
  return publish(`calls/planner/${session}/${step}.jsonl`, planner(step, session, { at, ...extra }), "planner-live.index");
}

function hookAt(session: string, id: string, b: number, c: number | null, model: string | null = "model-a") {
  const record = { v: 1, t: "hook", s: session, id, model, b, c, d: c === null ? null : c - b, origin: "live" };
  return publish(`calls/hook/${session}/${id}.jsonl`, record, "hook.index");
}

function contextAt(
  session: string, at: number, prev: number | null,
  tuple: [number, number, number] = [25, 8, 116], windowSize = 1_000_000,
) {
  const record = {
    v: 1, t: "context", s: session, at, prev, model: "Model A", inputTokens: tuple[0], outputTokens: tuple[1],
    cacheReadTokens: tuple[2], windowSize,
  };
  return publish(`calls/context/${session}/${at}.jsonl`, record, "context.index");
}

function callOf(session: string, step: number) {
  return db.prepare("SELECT * FROM model_calls WHERE call_id = ?").get(`agy:${session}:step:${step}`) as Record<string, unknown>;
}

function cursor(rel: string): Record<string, unknown> {
  return JSON.parse(store.getFileIngest("google", rel)!.state!) as Record<string, unknown>;
}

function snapshot() {
  return {
    calls: db.prepare("SELECT * FROM model_calls ORDER BY call_id").all(),
    steps: db.prepare("SELECT * FROM tool_steps ORDER BY step_id").all(),
    turns: db.prepare("SELECT * FROM turns ORDER BY turn_id").all(),
    seq: db.prepare("SELECT seq FROM sync_counter").all(),
  };
}

async function reopen(fresh: boolean): Promise<void> {
  db.close();
  if (fresh) {
    dataDir = mkdtempSync(join(tmpdir(), "agy-calls-db-"));
    usageDir = mkdtempSync(join(tmpdir(), "agy-calls-usage-"));
    vi.stubEnv("LLM_DATA_DIR", dataDir);
    vi.stubEnv("ANTIGRAVITY_USAGE_DIR", usageDir);
  }
  vi.resetModules();
  ingest = await import("../antigravity-calls");
  store = await import("../store");
  ingest.resetAntigravityDueForTests();
  db = (await import("@/lib/db")).getDb();
}

describe("Antigravity call ingestion", () => {
  it("tails bounded exports into contracted rows", () => {
    vi.stubEnv("ANTIGRAVITY_USAGE_DIR", join(usageDir, "absent"));
    expect(run()).toEqual({ calls: 0, steps: 0, turns: 0, skipped: 0, bytes: 0 });
    vi.stubEnv("ANTIGRAVITY_USAGE_DIR", usageDir);

    const plannerPath = `calls/planner/${S16}/7.jsonl`;
    const hookPath = `calls/hook/${S16}/${HOOK_ID}.jsonl`;
    const plannerBytes = writeJsonLine(plannerPath, planner(7, S16));
    const preBytes = writeJsonLine(hookPath, hookRecord(false));
    const oldSession = "d".repeat(16);
    const oldPath = `calls/planner/${oldSession}/1.jsonl`;
    const oldBytes = writeJsonLine(oldPath, planner(1, oldSession, {
      at: T - 31 * DAY, reply: "still-on-disk", origin: "backfill", tools: [],
    }));
    const lateSession = "f".repeat(16);
    const latePath = `calls/planner/${lateSession}/1.jsonl`;
    writeJsonLine(latePath, planner(1, lateSession, { tools: [], reply: "paged-reply", origin: "backfill" }));
    for (let i = 1; i <= ingest.ANTIGRAVITY_DIRECTORY_PAGE; i++) {
      mkdirSync(join(usageDir, "calls", "planner", i.toString(16).padStart(16, "0")), { recursive: true });
    }
    writeJournal("planner-live.index", [notice(plannerPath, plannerBytes), notice(oldPath, oldBytes)]);
    writeJournal("hook.index", [notice(hookPath, preBytes)], "cd".repeat(32));

    const first = run();
    expect(first.calls).toBeGreaterThan(0);
    expect(first.turns).toBe(1);
    const inputPreview = toPreview(JSON.parse('{"a":[{"value":"[REDACTED]"}]}')).preview;
    expect(store.listSessionCalls(SESSION)).toMatchObject([{
      call_id: CALL, agent_id: SESSION, provider: "google", input_tokens: 25,
      output_tokens: 8, cache_read_tokens: 116, cache_write_tokens: 0, reasoning_tokens: 0,
      request_count: null, model_usage: null, preview: "reply [REDACTED]", turn_id: null, latency_ms: null,
    }]);
    const call = store.listSessionCalls(SESSION)[0];
    expect(call).toMatchObject({
      granularity: "call", started_at: null, ended_at: T - 1, stop_reason: "done", model: "model-a",
      usage_quality: "exact", cache_write_1h_tokens: null, context_tokens: null, context_window: null,
      skill: null, updated_at: T, origin: "backfill",
    });
    expect(JSON.parse(call.source_ref!)).toEqual({ path: plannerPath, offset: 0, line: 1 });
    expect(JSON.parse(readFileSync(join(usageDir, plannerPath), "utf8"))).toMatchObject({
      sourceOffset: 40, sourceLine: 3, reply: "reply [REDACTED]",
    });
    const liveIndex = readFileSync(join(usageDir, "calls", "planner-live.index"), "utf8");
    expect(liveIndex).toContain(plannerPath);
    expect(liveIndex).toContain(sha256(plannerBytes));
    expect(store.listSessionSteps(SESSION).map(row => row.step_id)).toEqual([`${CALL}:tool:0`, `${CALL}:tool:1`]);
    expect(store.listSessionSteps(SESSION)[0]).toMatchObject({
      outcome: "unknown", duration_ms: null, result_preview: null, input_bytes: 99,
      input_preview: inputPreview, mcp_server: null, started_at: T - 1, updated_at: T,
    });
    expect(store.listSessionSteps(SESSION)[1]).toMatchObject({ mcp_server: "srv", tool_name: "mcp__srv__list" });
    expect(turn()).toMatchObject({ turn_id: TURN, started_at: T, ended_at: null, outcome: "running" });
    expect(store.listSessionCalls(`agy:${oldSession}`)[0]).toMatchObject({ preview: null, input_tokens: 25 });
    expect(readFileSync(join(usageDir, oldPath), "utf8")).toContain("still-on-disk");
    expect(store.listSessionCalls(`agy:${lateSession}`)).toEqual([]);
    for (const row of db.prepare("SELECT state FROM file_ingest").all() as { state: string | null }[]) {
      expect(row.state ?? "").not.toContain("reply [REDACTED]");
      expect(row.state ?? "").not.toContain("still-on-disk");
    }

    expect(run().calls).toBe(1);
    expect(store.listSessionCalls(`agy:${lateSession}`)).toMatchObject([{ call_id: `agy:${lateSession}:step:1`, origin: "backfill" }]);
    const secondIdenticalRead = run();
    expect(secondIdenticalRead).toMatchObject({ calls: 0, steps: 0, turns: 0 });

    const postBytes = writeJsonLine(hookPath, hookRecord(true));
    appendJournal("hook.index", notice(hookPath, postBytes));
    expect(run(T + 1000).turns).toBe(1);
    expect(turn()).toMatchObject({ turn_id: TURN, started_at: T, ended_at: T + 37, duration_ms: 37, outcome: "completed" });
    expect(store.listSessionCalls(SESSION)[0]).toMatchObject({ turn_id: null, latency_ms: null, preview: "reply [REDACTED]" });

    const replaced = planner(7, S16, { model: "model-b" });
    const replacedBytes = writeJsonLine(plannerPath, replaced);
    expect(replacedBytes.length).toBe(plannerBytes.length);
    appendJournal("planner-live.index", notice(plannerPath, replacedBytes));
    expect(run(T + 2000).calls).toBe(1);
    expect(store.listSessionCalls(SESSION)[0]).toMatchObject({ model: "model-b", origin: "live", updated_at: T + 2000 });

    const partialSession = "1".repeat(16);
    const partialPath = `calls/planner/${partialSession}/4.jsonl`;
    const partialBytes = writeJsonLine(partialPath, planner(4, partialSession, { tools: [], reply: "partial-reply" }));
    const partialNotice = notice(partialPath, partialBytes);
    appendRaw("planner-live.index", partialNotice.slice(0, -8));
    expect(store.listSessionCalls(`agy:${partialSession}`)).toEqual([]);
    expect(run(T + 2000).calls).toBe(0);
    appendRaw("planner-live.index", `${partialNotice.slice(-8)}\n`);
    expect(run(T + 2000).calls).toBe(1);
    expect(store.listSessionCalls(`agy:${partialSession}`)).toHaveLength(1);

    const hugeSession = "2".repeat(16);
    const hugePath = `calls/planner/${hugeSession}/1.jsonl`;
    const huge = planner(1, hugeSession, { tools: [], reply: "chunk-reply", pad: "p".repeat(8000) });
    const hugeBytes = writeJsonLine(hugePath, huge);
    expect(hugeBytes.length).toBeGreaterThan(4096);
    appendJournal("planner-live.index", notice(hugePath, hugeBytes));
    expect(run(T + 3000, { maxBytes: 5000 })).toMatchObject({ calls: 0 });
    expect(JSON.stringify(db.prepare("SELECT state FROM file_ingest").all())).not.toContain("chunk-reply");
    expect(run(T + 3000).calls).toBe(1);
    expect(store.listSessionCalls(`agy:${hugeSession}`)[0]).toMatchObject({ preview: "chunk-reply", updated_at: T + 3000 });

    const overSession = "3".repeat(16);
    const overPath = `calls/planner/${overSession}/1.jsonl`;
    const overBytes = writeJsonLine(overPath, planner(1, overSession, { tools: [], reply: "after-oversize", origin: "live" }));
    appendJournal("planner-live.index", `${"x".repeat(5000)}\n${notice(overPath, overBytes)}`);
    expect(run(T + 4000).calls).toBe(1);
    expect(store.listSessionCalls(`agy:${overSession}`)[0]).toMatchObject({ preview: "after-oversize", origin: "live" });

    const journalPath = join(usageDir, "calls", "planner-live.index");
    const beforeShrink = readFileSync(journalPath);
    const mark = JSON.parse(store.getFileIngest("google", "calls/planner-live.index")!.state!).highWater as number;
    const shrinkSession = "4".repeat(16);
    const shrinkPath = `calls/planner/${shrinkSession}/1.jsonl`;
    const shrinkBytes = writeJsonLine(shrinkPath, planner(1, shrinkSession, { tools: [], reply: "shrunk", origin: "backfill" }));
    const shrunk = Buffer.from(`gen ${"ef".repeat(32)}\n${notice(shrinkPath, shrinkBytes)}\n`);
    expect(shrunk.length).toBeLessThan(beforeShrink.length);
    expect(shrunk.length).toBeLessThan(mark);
    writeFileSync(journalPath, shrunk);
    expect(run(T + 5000).calls).toBe(1);
    expect(store.listSessionCalls(`agy:${shrinkSession}`)[0]).toMatchObject({ origin: "backfill", preview: "shrunk" });
    const regrowSession = "5".repeat(16);
    const regrowPath = `calls/planner/${regrowSession}/1.jsonl`;
    const regrowBytes = writeJsonLine(regrowPath, planner(1, regrowSession, { tools: [], reply: "regrown", origin: "live" }));
    const header = `gen ${"ef".repeat(32)}\n`;
    const regrowNotice = `${notice(regrowPath, regrowBytes)}\n`;
    const gap = Math.max(0, mark - Buffer.byteLength(header));
    const regrown = Buffer.concat([
      Buffer.from(header),
      Buffer.alloc(gap, 0x78),
      Buffer.from(`\n${regrowNotice}`),
    ]);
    expect(regrown.length).toBeGreaterThan(mark);
    writeFileSync(journalPath, regrown);
    expect(run(T + 5000).calls).toBe(1);
    expect(store.listSessionCalls(`agy:${regrowSession}`)[0]).toMatchObject({ origin: "live", preview: "regrown" });
    expect(store.listSessionCalls(SESSION)[0].origin).toBe("live");

    const badPath = `calls/planner/${S16}/9.jsonl`;
    const badBytes = writeBytes(badPath, Buffer.from("{not-json\n"));
    writeJournal("planner-backfill.index", [notice(badPath, badBytes)], "12".repeat(32));
    expect(run(T + 6000).skipped).toBe(1);
    expect(run(T + 6000).skipped).toBe(0);

    const failSession = "6".repeat(16);
    const failPath = `calls/planner/${failSession}/1.jsonl`;
    const failBytes = writeJsonLine(failPath, planner(1, failSession, { tools: [], reply: "fail-row" }));
    const cursorBefore = store.getFileIngest("google", "calls/planner-live.index")!.state;
    appendJournal("planner-live.index", notice(failPath, failBytes));
    db.exec("CREATE TEMP TRIGGER fail_call BEFORE INSERT ON model_calls BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    expect(() => run(T + 7000)).toThrow(/injected failure/);
    expect(store.getFileIngest("google", "calls/planner-live.index")!.state).toBe(cursorBefore);
    expect(store.listSessionCalls(`agy:${failSession}`)).toEqual([]);
    db.exec("DROP TRIGGER fail_call");
    expect(run(T + 7000).calls).toBe(1);

    const nonePath = `calls/planner/${failSession}/2.jsonl`;
    const noneBytes = writeJsonLine(nonePath, planner(2, failSession, { outputTokens: null, tools: [], reply: null }));
    appendJournal("planner-live.index", notice(nonePath, noneBytes));
    run(T + 7000);
    expect(store.listSessionCalls(`agy:${failSession}`).find(row => row.call_id.endsWith(":step:2")))
      .toMatchObject({ output_tokens: 0, usage_quality: "none", request_count: null, model_usage: null });
  });

  it("links one injected native child and rejects the others", async () => {
    const { createAgent } = await import("@/lib/db");
    const childId = `agy:${CHILD}`;
    createAgent({
      id: childId, session_id: childId, parent_agent_id: null, type: "main", subagent_type: null,
      description: "child", status: "idle", current_tool: null, started_at: T, ended_at: null, metadata: null,
    });
    const session = "9".repeat(16);
    const path = `calls/planner/${session}/1.jsonl`;
    const tools = [
      { i: 0, name: "invoke_subagent", input: null, inputBytes: null, result: null, resultBytes: null, child: CHILD },
      { i: 1, name: "read_file", input: null, inputBytes: null, result: null, resultBytes: null, child: CHILD },
      { i: 2, name: "invoke_subagent", input: null, inputBytes: null, result: null, resultBytes: null, conversationId: CHILD },
      { i: 3, name: "invoke_subagent", input: null, inputBytes: null, result: null, resultBytes: null, child: session },
      { i: 4, name: "invoke_subagent", input: null, inputBytes: null, result: null, resultBytes: null, child: CHILD, referenceConversationId: REFERENCE },
    ];
    const bytes = writeJsonLine(path, planner(1, session, { s: session, tools, origin: "live" }));
    writeJournal("planner-live.index", [notice(path, bytes)]);
    const allow = [{ tool: "invoke_subagent", field: "child" }];
    vi.setSystemTime(T);
    ingest.ingestAntigravityCalls({ now: T }, allow);
    const steps = store.listSessionSteps(`agy:${session}`);
    expect(steps.map(row => row.child_agent_id)).toEqual([childId, null, null, null, null]);
    const edge = db.prepare("SELECT launch_method, link_quality, link_parent_session_id, link_parent_agent_id FROM agents WHERE id = ?")
      .get(childId) as { launch_method: string; link_quality: string; link_parent_session_id: string; link_parent_agent_id: string };
    expect(edge).toEqual({
      launch_method: "native_subagent", link_quality: "exact",
      link_parent_session_id: `agy:${session}`, link_parent_agent_id: `agy:${session}`,
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM agents WHERE launch_method = 'native_subagent'").get()).toEqual({ n: 1 });
    ingest.ingestAntigravityCalls({ now: T }, allow);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agents WHERE launch_method = 'native_subagent'").get()).toEqual({ n: 1 });
    expect(ingest.verifiedAntigravityChild(PARENT, "invoke_subagent", { child: CHILD })).toBeNull();
    expect(ingest.verifiedAntigravityChild(session, "invoke_subagent", {
      child: { field: "spawn.conversationId", id: CHILD, referenceConversationId: REFERENCE },
    }, [{ tool: "invoke_subagent", field: "spawn.conversationId" }])).toBeNull();
    expect(ingest.verifiedAntigravityChild(session, "invoke_subagent", {
      child: { field: "spawn.conversationId", id: CHILD },
    }, [{ tool: "invoke_subagent", field: "spawn.conversationId" }])).toBe(`agy:${CHILD}`);
  });

  it("rejects unverified native link evidence", () => {
    for (const evidence of [
      { child: "c".repeat(16) },
      { field: "conversationId", value: "c".repeat(16) },
      { field: "referenceConversationId", value: "b".repeat(16) },
    ]) {
      expect(ingest.verifiedAntigravityChild("a".repeat(16), "invoke_subagent", evidence)).toBeNull();
    }

    const parentUuid = "11111111-1111-4111-8111-111111111111";
    const referenceUuid = "22222222-2222-4222-8222-222222222222";
    const childUuid = "33333333-3333-4333-8333-333333333333";
    const gemini = mkdtempSync(join(tmpdir(), "agy-child-gemini-"));
    const state = mkdtempSync(join(tmpdir(), "agy-child-state-"));
    const script = `
import datetime, json, os, sys
from pathlib import Path
root = Path(${JSON.stringify(repoRoot)})
sys.path.insert(0, str(root))
os.chdir(root)
import importlib.util
spec = importlib.util.spec_from_file_location("collector", root / "integrations/antigravity/collector.py")
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
gemini = Path(os.environ["ANTIGRAVITY_GEMINI_DIR"])
conversation = "synthetic-parent-conv"
transcript = gemini / "antigravity-cli" / "brain" / conversation / ".system_generated" / "logs" / "transcript_full.jsonl"
transcript.parent.mkdir(parents=True)
parent = ${JSON.stringify(parentUuid)}
reference = ${JSON.stringify(referenceUuid)}
child = ${JSON.stringify(childUuid)}
row = {
  "type": "PLANNER_RESPONSE", "step_index": 7, "created_at": "2026-12-10T00:00:00Z",
  "model": "model-a", "status": "DONE", "input_tokens": 1, "output_tokens": 1, "cache_read_tokens": 0,
  "content": "synthetic-reply",
  "tool_calls": [{
    "name": "invoke_subagent",
    "args": {"conversationId": parent, "referenceConversationId": reference, "spawn": {"conversationId": child}},
    "result": "UNVERIFIED_INLINE_RESULT",
  }],
}
generic = {"type": "GENERIC", "content": "GENERIC_TOOL_OUTPUT", "error": "GENERIC_ERROR_TEXT"}
transcript.write_bytes((json.dumps(row, separators=(",", ":")) + "\\n" + json.dumps(generic) + "\\n").encode())
instant = datetime.datetime(2026, 12, 11, 12, 0, tzinfo=datetime.timezone.utc).timestamp()
summary = collector.write_calls(now=instant)
published = Path(os.environ["ANTIGRAVITY_USAGE_DIR"])
files = sorted((published / "calls" / "planner").glob("*/*.jsonl"))
if summary["written"] != 1 or len(files) != 1:
    raise SystemExit("host projection wrote %s files, summary %s" % (len(files), summary))
record = json.loads(files[0].read_text())
tool = record["tools"][0]
if "child" in tool or tool["result"] is not None or tool["resultBytes"] is not None:
    raise SystemExit("host projection emitted child evidence or a positional result")
raw = files[0].read_bytes()
for forbidden in (b"UNVERIFIED_INLINE_RESULT", b"GENERIC_TOOL_OUTPUT", b"GENERIC_ERROR_TEXT"):
    if forbidden in raw:
        raise SystemExit("forbidden text reached the export")
print(json.dumps({"s": record["s"], "name": tool["name"], "i": tool["i"]}))
`;
    const projected = spawnSync("python3", ["-c", script], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        ANTIGRAVITY_USAGE_DIR: usageDir,
        ANTIGRAVITY_STATE_DIR: state,
        ANTIGRAVITY_GEMINI_DIR: gemini,
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(projected.status, projected.stderr).toBe(0);
    const host = JSON.parse(projected.stdout) as { s: string; name: string; i: number };
    vi.setSystemTime(T);
    expect(ingest.ingestAntigravityCalls({ now: T }).steps).toBeGreaterThan(0);
    const hostStep = store.listSessionSteps(`agy:${host.s}`).find(row => row.tool_name === "invoke_subagent");
    expect(hostStep).toMatchObject({
      tool_name: "invoke_subagent", child_agent_id: null, result_preview: null, result_bytes: null, updated_at: T,
    });

    const session = "e".repeat(16);
    const wirePath = `calls/planner/${session}/7.jsonl`;
    const wireTools = [
      { i: 0, name: "invoke_subagent", input: null, inputBytes: null, result: "POSITIONAL_RESULT", resultBytes: 17, child: "c".repeat(16) },
      { i: 1, name: "invoke_subagent", input: null, inputBytes: null, result: null, resultBytes: null, field: "conversationId", value: "c".repeat(16) },
      { i: 2, name: "invoke_subagent", input: null, inputBytes: null, result: null, resultBytes: null, field: "referenceConversationId", value: "b".repeat(16) },
      { i: 3, name: "invoke_subagent", input: null, inputBytes: null, result: null, resultBytes: null, child: { field: "spawn.conversationId", id: "c".repeat(16) } },
    ];
    publish(wirePath, planner(7, session, { s: session, tools: wireTools, origin: "live" }), "planner-live.index");
    vi.setSystemTime(T);
    ingest.ingestAntigravityCalls({ now: T });
    const storedSteps = store.listSessionSteps(`agy:${session}`);
    expect(storedSteps).toHaveLength(4);
    for (const storedStep of storedSteps) {
      expect(storedStep.child_agent_id).toBeNull();
      expect(storedStep.result_preview).toBeNull();
      expect(storedStep.result_bytes).toBeNull();
      expect(storedStep.tool_name).toBe("invoke_subagent");
      expect(storedStep.updated_at).toBe(T);
    }
    const nativeEdges = db.prepare("SELECT id FROM agents WHERE launch_method = 'native_subagent'").all();
    expect(nativeEdges).toHaveLength(0);
  });

  it("retries the native edge after the child agent arrives", async () => {
    const { createAgent } = await import("@/lib/db");
    const childId = `agy:${CHILD}`;
    const session = "d".repeat(16);
    const path = `calls/planner/${session}/1.jsonl`;
    const tools = [{
      i: 0, name: "invoke_subagent", input: null, inputBytes: null, result: null, resultBytes: null,
      child: { field: "spawn.conversationId", id: CHILD },
    }];
    const bytes = writeJsonLine(path, planner(1, session, { s: session, tools, origin: "live" }));
    writeJournal("planner-live.index", [notice(path, bytes)]);
    const allow = [{ tool: "invoke_subagent", field: "spawn.conversationId" }];
    vi.setSystemTime(T);
    ingest.ingestAntigravityCalls({ now: T }, allow);
    expect(store.listSessionSteps(`agy:${session}`)[0]).toMatchObject({ child_agent_id: childId, updated_at: T });
    expect(db.prepare("SELECT id FROM agents WHERE id = ?").get(childId)).toBeUndefined();
    vi.setSystemTime(T);
    createAgent({
      id: childId, session_id: childId, parent_agent_id: null, type: "main", subagent_type: null,
      description: "child", status: "idle", current_tool: null, started_at: T, ended_at: null, metadata: null,
    });
    publish(`calls/planner/${CHILD}/1.jsonl`, planner(1, CHILD, {
      tools: [{ i: 0, name: "read_file", input: null, inputBytes: null, result: null, resultBytes: null }],
    }), "planner-live.index");
    vi.setSystemTime(T);
    ingest.ingestAntigravityCalls({ now: T }, []);
    expect(db.prepare(
      "SELECT launch_method, link_quality, link_parent_session_id, link_parent_agent_id FROM agents WHERE id = ?",
    ).get(childId)).toEqual({
      launch_method: "native_subagent", link_quality: "exact",
      link_parent_session_id: `agy:${session}`, link_parent_agent_id: `agy:${session}`,
    });
    ingest.ingestAntigravityCalls({ now: T }, allow);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agents WHERE launch_method = 'native_subagent'").get()).toEqual({ n: 1 });
  });

  it("skips native retry on an idle tick and does not relink an exact edge", async () => {
    const { createAgent } = await import("@/lib/db");
    const childId = `agy:${CHILD}`;
    const session = "7".repeat(16);
    vi.setSystemTime(T);
    createAgent({
      id: childId, session_id: childId, parent_agent_id: null, type: "main", subagent_type: null,
      description: "child", status: "idle", current_tool: null, started_at: T, ended_at: null, metadata: null,
    });
    const tools = [{
      i: 0, name: "invoke_subagent", input: null, inputBytes: null, result: null, resultBytes: null,
      child: { field: "spawn.conversationId", id: CHILD },
    }];
    publish(`calls/planner/${session}/1.jsonl`, planner(1, session, { s: session, tools }), "planner-live.index");
    const allow = [{ tool: "invoke_subagent", field: "spawn.conversationId" }];
    vi.setSystemTime(T);
    ingest.ingestAntigravityCalls({ now: T }, allow);
    const edge = {
      launch_method: "native_subagent", link_quality: "exact",
      link_parent_session_id: `agy:${session}`, link_parent_agent_id: `agy:${session}`,
    };
    expect(db.prepare(
      "SELECT launch_method, link_quality, link_parent_session_id, link_parent_agent_id FROM agents WHERE id = ?",
    ).get(childId)).toEqual(edge);

    const queries = ingest.antigravityNativeRetry.queries;
    const links = ingest.antigravityNativeRetry.links;
    vi.setSystemTime(T);
    ingest.ingestAntigravityCalls({ now: T });
    expect(ingest.antigravityNativeRetry.queries).toBe(queries);
    expect(ingest.antigravityNativeRetry.links).toBe(links);

    publish(`calls/planner/${session}/2.jsonl`, planner(2, session, {
      tools: [{ i: 0, name: "read_file", input: null, inputBytes: null, result: null, resultBytes: null }],
    }), "planner-live.index");
    vi.setSystemTime(T + 1);
    ingest.ingestAntigravityCalls({ now: T + 1 });
    expect(ingest.antigravityNativeRetry.queries).toBe(queries + 1);
    expect(ingest.antigravityNativeRetry.links).toBe(links);
    expect(db.prepare(
      "SELECT launch_method, link_quality, link_parent_session_id, link_parent_agent_id FROM agents WHERE id = ?",
    ).get(childId)).toEqual(edge);
  });

  it("drops surplus tool steps and restamps a returning id above its tombstone", () => {
    const session = "8".repeat(16);
    const path = `calls/planner/${session}/3.jsonl`;
    const callId = `agy:${session}:step:3`;
    const both = writeJsonLine(path, planner(3, session, { tools: [
      { i: 0, name: "read_file", input: null, inputBytes: 1, result: null, resultBytes: null },
      { i: 1, name: "list_dir", input: null, inputBytes: 2, result: null, resultBytes: null },
    ] }));
    writeJournal("planner-live.index", [notice(path, both)]);
    run();
    expect(store.listSessionSteps(`agy:${session}`).map(row => row.step_id)).toEqual([`${callId}:tool:0`, `${callId}:tool:1`]);
    const fewer = writeJsonLine(path, planner(3, session, { tools: [
      { i: 0, name: "read_file", input: null, inputBytes: 1, result: null, resultBytes: null },
    ] }));
    appendJournal("planner-live.index", notice(path, fewer));
    run(T + 10);
    expect(store.listSessionSteps(`agy:${session}`).map(row => row.step_id)).toEqual([`${callId}:tool:0`]);
    const tombstone = db.prepare("SELECT deleted_at FROM sync_deletions WHERE table_name = 'tool_steps' AND row_key = ?")
      .get(JSON.stringify(["google", `${callId}:tool:1`])) as { deleted_at: number };
    expect(tombstone.deleted_at).toBeGreaterThan(T);
    const again = writeJsonLine(path, planner(3, session, { tools: [
      { i: 0, name: "read_file", input: null, inputBytes: 1, result: null, resultBytes: null },
      { i: 1, name: "list_dir", input: null, inputBytes: 2, result: null, resultBytes: null },
    ] }));
    appendJournal("planner-live.index", notice(path, again));
    run(T + 10);
    const returned = store.listSessionSteps(`agy:${session}`).find(row => row.step_id === `${callId}:tool:1`);
    expect(returned!.updated_at).toBeGreaterThan(tombstone.deleted_at);
  });

  it("ingests a directory produced by the host publishers", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-produced-"));
    const published = join(root, "published");
    const script = `
import datetime, json, os, subprocess, sys, time
from pathlib import Path
root = Path(${JSON.stringify(repoRoot)})
sys.path.insert(0, str(root))
os.chdir(root)
import importlib.util
spec = importlib.util.spec_from_file_location("collector", root / "integrations/antigravity/collector.py")
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
gemini = Path(os.environ["ANTIGRAVITY_GEMINI_DIR"])
transcript = gemini / "antigravity-cli" / "brain" / "synthetic-conv" / ".system_generated" / "logs" / "transcript_full.jsonl"
transcript.parent.mkdir(parents=True)
instant = time.time() + 2
created = datetime.datetime.fromtimestamp(instant - 1, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
row = {"type":"PLANNER_RESPONSE","step_index":7,"created_at":created,"model":"model-a","status":"DONE","input_tokens":25,"output_tokens":8,"cache_read_tokens":116,"content":"reply-marker","tool_calls":[{"name":"read_file","args":{"k":"v"}},{"name":"list_dir","args":{"n":1}}]}
transcript.write_bytes((json.dumps(row, separators=(",", ":")) + "\\n").encode())
print(collector.write_calls(now=instant))
payload = json.dumps({"conversationId":"synthetic-conv","modelName":"model-a","invocationNum":1,"initialNumSteps":2}).encode()
hook = str(root / "hooks" / "antigravity-invocation.py")
for event in ("pre", "post"):
    proc = subprocess.run([sys.executable, "-I", "-S", hook, event], input=payload, capture_output=True)
    if proc.returncode != 0 or proc.stdout != b"{}\\n":
        sys.stderr.write(proc.stderr.decode())
        raise SystemExit(proc.returncode or 1)
`;
    const result = spawnSync("python3", ["-c", script], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        ANTIGRAVITY_USAGE_DIR: published,
        ANTIGRAVITY_STATE_DIR: join(root, "private"),
        ANTIGRAVITY_GEMINI_DIR: join(root, "gemini"),
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(published, "calls", "planner-backfill.index"), "utf8")).toMatch(/^gen [0-9a-f]{64}\n/);
    expect(readFileSync(join(published, "calls", "hook.index"), "utf8")).toMatch(/^gen [0-9a-f]{64}\n/);
    vi.stubEnv("ANTIGRAVITY_USAGE_DIR", published);
    vi.setSystemTime(T);
    const produced = ingest.ingestAntigravityCalls({ now: T });
    expect(produced.calls).toBeGreaterThan(0);
    expect(produced.turns).toBeGreaterThan(0);
    const calls = db.prepare("SELECT call_id, preview, input_tokens, output_tokens FROM model_calls WHERE provider = 'google'").all() as {
      call_id: string; preview: string | null; input_tokens: number; output_tokens: number;
    }[];
    expect(calls).toEqual([expect.objectContaining({ input_tokens: 25, output_tokens: 8, preview: "reply-marker" })]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM turns WHERE provider = 'google'").get()).toEqual({ n: 1 });
  }, 60_000);

  it("reconciles in either order across restart", async () => {
    const hookPath = `calls/hook/${S16}/${HOOK_ID}.jsonl`;
    const plannerPath = `calls/planner/${S16}/7.jsonl`;
    const check = () => {
      const call = callOf(S16, 7);
      expect(call).toMatchObject({ turn_id: TURN, started_at: T, latency_ms: 37, latency_source: "hook", ended_at: T + 10 });
      expect(call).toMatchObject({ preview: "reply [REDACTED]", input_tokens: 25, output_tokens: 8, cache_read_tokens: 116 });
      const storedTurn = db.prepare("SELECT * FROM turns WHERE turn_id = ?").get(TURN);
      expect(storedTurn).toMatchObject({ turn_id: TURN, started_at: T, ended_at: T + 37, duration_ms: 37 });
      const hookCursorState = cursor(hookPath);
      expect(hookCursorState).toMatchObject({ id: HOOK_ID, disposition: "matched", step: 7 });
      expect(hookCursorState).toMatchObject({ s: S16, model: "model-a", b: T, c: T + 37, d: 37 });
      const steps = store.listSessionSteps(SESSION);
      expect(steps.map(x => x.turn_id)).toEqual([TURN, TURN]);
      return { call, steps };
    };
    const content = (row: Record<string, unknown>) => {
      const copy = { ...row };
      delete copy.sync_seq;
      return copy;
    };

    hookAt(S16, HOOK_ID, T, T + 37);
    run(T + 1000);
    expect(cursor(hookPath)).toMatchObject({ disposition: "unmatched", step: null });
    plannerAt(S16, 7, T + 10);
    run(T + 2000);
    const hookFirst = check();
    expect(hookFirst.call.updated_at).toBe(T + 2000);

    // Close, reopen, lose the record cursors and deliver identical bytes again.
    const beforeReplay = snapshot();
    await reopen(false);
    db.prepare("DELETE FROM file_ingest WHERE file_path IN (?, ?)").run(hookPath, plannerPath);
    const hookBytes = writeBytes(hookPath, readFileSync(join(usageDir, hookPath)));
    const plannerBytes = writeBytes(plannerPath, readFileSync(join(usageDir, plannerPath)));
    writeJournal("hook.index", [notice(hookPath, hookBytes)], "ee".repeat(32));
    writeJournal("planner-live.index", [notice(plannerPath, plannerBytes)], "ef".repeat(32));
    run(T + 5000);
    const afterReplay = snapshot();
    expect(afterReplay).toEqual(beforeReplay);
    check();

    // Reverse order in a new database, with a failure before commit.
    await reopen(true);
    plannerAt(S16, 7, T + 10);
    run(T + 1000);
    expect(callOf(S16, 7)).toMatchObject({ turn_id: null, started_at: null, latency_ms: null, latency_source: null });
    hookAt(S16, HOOK_ID, T, T + 37);
    db.exec("CREATE TEMP TRIGGER fail_patch BEFORE UPDATE ON model_calls BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    const journalBefore = store.getFileIngest("google", "calls/hook.index");
    expect(() => run(T + 2000)).toThrow(/injected failure/);
    expect(store.getFileIngest("google", hookPath)).toBeNull();
    expect(store.getFileIngest("google", "calls/hook.index")).toEqual(journalBefore);
    expect(db.prepare("SELECT COUNT(*) AS n FROM turns").get()).toEqual({ n: 0 });
    expect(callOf(S16, 7)).toMatchObject({ turn_id: null, latency_ms: null });
    db.exec("DROP TRIGGER fail_patch");
    run(T + 2000);
    const plannerFirst = check();
    expect(content(plannerFirst.call)).toEqual(content(hookFirst.call));
    expect(plannerFirst.steps).toEqual(hookFirst.steps);
    const settled = snapshot();
    run(T + 3000);
    expect(snapshot()).toEqual(settled);
  });

  it("withdraws contested invocation timing and restores it on correction", () => {
    const ids = ["1", "2", "3", "4", "5", "6", "7"].map(digit => digit.repeat(16));
    const [h1, h2, h3, h4, h5, h6, h7] = ids;
    const turnOf = (id: string) => `${SESSION}:inv:${id}`;
    const hookState = (id: string) => cursor(`calls/hook/${S16}/${id}.jsonl`);
    const cleared = { turn_id: null, started_at: null, latency_ms: null, latency_source: null };

    hookAt(S16, h1, T, T + 37);
    plannerAt(S16, 7, T + 10);
    run(T + 1000);
    expect(callOf(S16, 7)).toMatchObject({ turn_id: turnOf(h1), latency_ms: 37, started_at: T });

    // A second compatible planner makes the invocation ambiguous.
    plannerAt(S16, 8, T + 20);
    run(T + 2000);
    expect(callOf(S16, 7)).toMatchObject({ ...cleared, ended_at: T + 10, preview: "reply [REDACTED]", input_tokens: 25 });
    expect(callOf(S16, 8)).toMatchObject(cleared);
    expect(store.listSessionSteps(SESSION).map(row => row.turn_id)).toEqual([null, null, null, null]);
    expect(hookState(h1)).toMatchObject({ disposition: "ambiguous", step: null });

    // A correction moves that planner out of the interval, so the edge returns.
    plannerAt(S16, 8, T + 50);
    run(T + 3000);
    expect(callOf(S16, 7)).toMatchObject({ turn_id: turnOf(h1), latency_ms: 37, started_at: T, latency_source: "hook" });
    expect(callOf(S16, 8)).toMatchObject(cleared);
    expect(hookState(h1)).toMatchObject({ disposition: "matched", step: 7 });

    // Two overlapping invocations claim one planner: neither keeps it.
    hookAt(S16, h2, T + 5, T + 40);
    run(T + 4000);
    expect(callOf(S16, 7)).toMatchObject(cleared);
    expect(hookState(h1)).toMatchObject({ disposition: "ambiguous", step: null });
    expect(hookState(h2)).toMatchObject({ disposition: "ambiguous", step: null });

    hookAt(S16, h3, T + 100, T + 150);
    plannerAt(S16, 9, T + 99);
    hookAt(S16, h4, T + 200, T + 250, "model-b");
    plannerAt(S16, 10, T + 210);
    hookAt(S16, h5, T + 300, T + 350, null);
    plannerAt(S16, 11, T + 310);
    hookAt(S16, h6, T + 400, T + 450);
    plannerAt(S16, 12, T + 410, { model: null });
    hookAt(S16, h7, T + 500, null);
    plannerAt(S16, 13, T + 510);
    run(T + 5000);
    for (const id of [h3, h4, h5, h6]) expect(hookState(id)).toMatchObject({ disposition: "unmatched", step: null });
    expect(hookState(h7)).toMatchObject({ disposition: "pending", step: null });
    for (const step of [7, 8, 9, 10, 11, 12, 13]) expect(callOf(S16, step)).toMatchObject(cleared);
    expect(store.listSessionSteps(SESSION).every(row => row.turn_id === null)).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM model_calls").get()).toEqual({ n: 7 });
    const turns = db.prepare("SELECT turn_id, started_at FROM turns ORDER BY started_at").all();
    expect(turns).toEqual([
      { turn_id: turnOf(h1), started_at: T }, { turn_id: turnOf(h2), started_at: T + 5 },
      { turn_id: turnOf(h3), started_at: T + 100 }, { turn_id: turnOf(h4), started_at: T + 200 },
      { turn_id: turnOf(h5), started_at: T + 300 }, { turn_id: turnOf(h6), started_at: T + 400 },
      { turn_id: turnOf(h7), started_at: T + 500 },
    ]);
  });

  it("attributes statusline context only to a unique same-session call", () => {
    const [a, b, c, d, e, f, g] = ["a1", "b1", "c1", "d1", "e1", "f1", "01"].map(pair => pair.repeat(8));
    const ctx = (session: string, at: number) => `calls/context/${session}/${at}.jsonl`;
    plannerAt(a, 1, T + 10);
    plannerAt(b, 1, T + 10);
    plannerAt(c, 1, T + 10);
    plannerAt(c, 2, T + 20);
    contextAt(a, T + 1000, T);
    contextAt(c, T + 1000, T);
    contextAt(d, T + 1000, T);
    run(T + 2000);
    expect(callOf(a, 1)).toMatchObject({ context_window: 1_000_000, context_tokens: null, updated_at: T + 2000 });
    for (const [session, step] of [[b, 1], [c, 1], [c, 2]] as const) {
      expect(callOf(session, step)).toMatchObject({ context_window: null });
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE context_window IS NOT NULL").get()).toEqual({ n: 1 });
    expect(cursor(ctx(a, T + 1000))).toMatchObject({ disposition: "matched", step: 1 });
    expect(cursor(ctx(c, T + 1000))).toMatchObject({ disposition: "ambiguous", step: null });
    expect(cursor(ctx(d, T + 1000))).toMatchObject({ disposition: "unmatched", step: null });

    // A replayed notice and a later observation whose interval excludes the call change nothing.
    const before = snapshot();
    const replayed = readFileSync(join(usageDir, ctx(a, T + 1000)));
    writeJournal("context.index", [notice(ctx(a, T + 1000), replayed)], "fe".repeat(32));
    contextAt(a, T + 3000, T + 1000);
    run(T + 4000);
    expect(snapshot()).toEqual(before);
    expect(cursor(ctx(a, T + 3000))).toMatchObject({ disposition: "unmatched", step: null });

    // A planner revision keeps the attributed window.
    plannerAt(a, 1, T + 10, { reply: "revised reply" });
    run(T + 5000);
    expect(callOf(a, 1)).toMatchObject({ context_window: 1_000_000, preview: "revised reply" });

    // A tie discovered later withdraws it.
    plannerAt(a, 2, T + 500);
    run(T + 6000);
    expect(callOf(a, 1)).toMatchObject({ context_window: null, updated_at: T + 6000 });
    expect(callOf(a, 2)).toMatchObject({ context_window: null });
    expect(cursor(ctx(a, T + 1000))).toMatchObject({ disposition: "ambiguous", step: null });

    // A first observation needs a uniquely matched invocation that ended by the observation.
    hookAt(e, HOOK_ID, T, T + 37);
    plannerAt(e, 7, T + 10);
    contextAt(e, T + 1000, null);
    plannerAt(f, 1, T + 10);
    contextAt(f, T + 1000, null);
    hookAt(g, HOOK_ID, T, T + 37);
    plannerAt(g, 7, T + 10);
    contextAt(g, T + 20, null);
    run(T + 7000);
    expect(callOf(e, 7)).toMatchObject({ context_window: 1_000_000, latency_ms: 37 });
    expect(callOf(f, 1)).toMatchObject({ context_window: null });
    expect(callOf(g, 7)).toMatchObject({ context_window: null, latency_ms: 37 });
    expect(cursor(ctx(g, T + 20))).toMatchObject({ disposition: "unmatched", step: null });
  });

  it("refreshes only the local session this tick changed", () => {
    const remoteSession = `agy:${"1".repeat(16)}`;
    const idleSession = `agy:${"2".repeat(16)}`;
    const written = "3".repeat(16);
    const call = (sessionId: string) => ({
      provider: "google" as const, call_id: `${sessionId}:step:1`, session_id: sessionId, agent_id: sessionId,
      turn_id: null, granularity: "call" as const, request_count: null, model_usage: null, model: "model-a",
      started_at: null, ended_at: T, latency_ms: null, latency_source: null, input_tokens: 1, output_tokens: 1,
      cache_read_tokens: 0, cache_write_tokens: 0, cache_write_1h_tokens: null, reasoning_tokens: 0,
      usage_quality: "exact" as const, stop_reason: null, skill: null, attribution_plugin: null, service_tier: null,
      speed: null, context_tokens: null, context_window: null, preview: null, source_ref: null,
      origin: "backfill" as const, updated_at: T,
    });
    store.applyInboundModelCall(call(remoteSession), "remote");
    store.upsertModelCall(call(idleSession));
    const path = `calls/planner/${written}/1.jsonl`;
    const bytes = writeJsonLine(path, planner(1, written, { tools: [], reply: "touched" }));
    writeJournal("planner-backfill.index", [notice(path, bytes)]);
    const spy = vi.spyOn(ingest.antigravitySessionRefresh, "run");
    run();
    expect(spy.mock.calls.map(args => args[0])).toEqual([`agy:${written}`]);
    spy.mockClear();
    run();
    expect(spy).not.toHaveBeenCalled();
  });

  it("keeps a working Google agent visible exactly once", async () => {
    const MIN = 60_000;
    const TTL = 15 * MIN;
    const active16 = "1".repeat(16);
    const finished16 = "2".repeat(16);
    const active = `agy:${active16}`;
    const finished = `agy:${finished16}`;
    const openId = "ab".repeat(8);
    const doneId = "cd".repeat(8);
    const anthropicId = "claude-session-1";
    const dbApi = await import("@/lib/db");
    const rows = await import("../session-rows");
    const live = await import("@/lib/monitor/antigravity-live");
    const monitor = await import("@/lib/monitor/current");
    const ws = await import("@/lib/ws");
    const notes = vi.spyOn(ws, "broadcastEvent");

    dbApi.createSession({
      id: anthropicId, status: "active", project: "claude", cwd: "/work", entrypoint: "cli",
      started_at: T, ended_at: null, metadata: null,
    }, "anthropic");
    dbApi.createAgent({
      id: "anthropic-main", session_id: anthropicId, parent_agent_id: null, type: "main", subagent_type: null,
      description: "Claude", status: "idle", current_tool: null, started_at: T, ended_at: null, metadata: null,
    });
    hookAt(active16, openId, T, null);
    hookAt(finished16, doneId, T, T + 37);
    writeFileSync(join(usageDir, "live.json"), JSON.stringify({
      version: 1, updatedAt: new Date(T).toISOString(), activeTtlMs: TTL,
      active: [{
        id: openId, session: active16, model: "model-a",
        startedAt: new Date(T).toISOString(), expiresAt: new Date(T + TTL).toISOString(),
      }],
      recent: [],
    }));

    run(T);

    expect(dbApi.getSession(active, "local")).toMatchObject({
      provider: "google", status: "active", ended_at: T, project: "antigravity-cli", cwd: "", entrypoint: "agy-cli",
    });
    expect(dbApi.getAgent(active, "local")).toMatchObject({
      status: "working", type: "main", description: "Antigravity CLI", model: "model-a",
    });
    expect(dbApi.getSession(finished, "local")).toMatchObject({
      provider: "google", status: "completed", ended_at: T + 37, started_at: T,
    });
    expect(dbApi.listAgents({ current: true, provider: "google", machine_id: "local" }).map(agent => agent.id)).toEqual([active]);
    expect(dbApi.listAgents({ current: true }).map(agent => agent.id)).not.toContain(active);
    expect(dbApi.listSessions(50, "google", "local").map(session => session.session_id).sort()).toEqual([active, finished].sort());
    expect(dbApi.listSessions().map(session => session.session_id)).toEqual([anthropicId]);
    expect(dbApi.getMonitorStats()).toMatchObject({ total_sessions: 1, total_agents: 1 });
    expect(dbApi.getMonitorStats("google", "local")).toMatchObject({
      total_sessions: 2, active_sessions: 1, total_agents: 2, working_agents: 1,
    });
    expect(dbApi.getAnalyticsOverview(T - 1, T + 1000).session_count).toBe(1);
    const liveTree = db.prepare(`
      SELECT a.id FROM agents a
      JOIN sessions s ON s.id = a.session_id AND s.machine_id = a.machine_id
      WHERE a.status IN ('working', 'idle') AND s.status = 'active' AND s.updated_at >= ?
        AND s.provider = 'google' AND a.machine_id = 'local'
      ORDER BY a.id
    `).all(T - dbApi.STALE_SESSION_MS) as { id: string }[];
    expect(liveTree.map(row => row.id)).toEqual([active]);
    expect(invocation(active)).toEqual([
      { turn_id: `${active}:inv:${openId}`, started_at: T, ended_at: null, duration_ms: null, outcome: "running" },
    ]);
    expect(invocation(finished)).toEqual([
      { turn_id: `${finished}:inv:${doneId}`, started_at: T, ended_at: T + 37, duration_ms: 37, outcome: "completed" },
    ]);
    const snapshotFeed = live.readAntigravityLive(T);
    expect(snapshotFeed).toMatchObject({ state: "ready", calls: [{ kind: "started", at: T, startedAt: T }] });
    expect(snapshotFeed.calls).toHaveLength(1);
    const feed = monitor.readMonitorFeed("antigravity", "local", T);
    expect(feed.agents).toHaveLength(1);
    expect(feed.sessions).toHaveLength(1);
    expect(notes.mock.calls.map(call => call[0].type)).toEqual([
      "session_created", "agent_created", "session_created", "agent_created",
    ]);

    plannerAt(finished16, 1, T - 5, { model: "model-old", tools: [], reply: "older step", status: "DONE" });
    notes.mockClear();
    run(T);
    expect(dbApi.getSession(finished, "local")).toMatchObject({
      status: "completed", started_at: T, ended_at: T + 37,
    });
    expect(dbApi.getAgent(finished, "local")).toMatchObject({ status: "completed", model: "model-a" });
    expect(dbApi.getSession(active, "local")).toMatchObject({ status: "active", ended_at: T });
    expect(notes).not.toHaveBeenCalled();

    rows.ensureTelemetrySession({
      provider: "google", sessionId: active, project: "antigravity-cli", cwd: "", entrypoint: "agy-cli",
      startedAt: T, lastActivityAt: T + 86_400_000, description: "Antigravity CLI", agentState: "working", model: "model-a",
    }, { id: "hub" });
    rows.ensureTelemetrySession({
      provider: "google", sessionId: finished, project: "antigravity-cli", cwd: "", entrypoint: "agy-cli",
      startedAt: T, lastActivityAt: T + 37, description: "Antigravity CLI", agentState: "completed", model: "model-a",
    }, { id: "hub" });
    db.prepare("UPDATE sessions SET metadata = ? WHERE machine_id = 'local' AND id = ?")
      .run(JSON.stringify({ launch: { host: "edge" } }), active);
    db.prepare(`
      UPDATE agents SET launch_method = 'native_subagent', link_quality = 'exact',
        link_parent_session_id = ?, link_parent_agent_id = ?
      WHERE machine_id = 'local' AND id = ?
    `).run(finished, finished, active);
    const replay = surface();
    notes.mockClear();
    run(T);
    expect(surface()).toEqual(replay);
    expect(notes).not.toHaveBeenCalled();
    expect(dbApi.getSession(active, "hub")).toMatchObject({ status: "active", ended_at: T + 86_400_000 });
    expect(JSON.parse(dbApi.getSession(active, "local")!.metadata!)).toEqual({ launch: { host: "edge" } });
    expect(db.prepare(`
      SELECT launch_method, link_quality, link_parent_session_id, link_parent_agent_id
      FROM agents WHERE machine_id = 'local' AND id = ?
    `).get(active)).toEqual({
      launch_method: "native_subagent", link_quality: "exact",
      link_parent_session_id: finished, link_parent_agent_id: finished,
    });

    const overlap16 = "5".repeat(16);
    const overlap = `agy:${overlap16}`;
    const older = "d".repeat(16);
    const newer = "e".repeat(16);
    hookAt(overlap16, older, T, null);
    hookAt(overlap16, newer, T + 1_000, null);
    run(T + 2_000);
    expect(dbApi.getAgent(overlap, "local")).toMatchObject({ status: "working", type: "main" });
    hookAt(overlap16, older, T, T + 1_500);
    run(T + 2_000);
    expect(dbApi.getSession(overlap, "local")).toMatchObject({ status: "active", started_at: T });
    expect(dbApi.getAgent(overlap, "local")).toMatchObject({ status: "working" });
    expect(invocation(overlap)).toEqual([
      { turn_id: `${overlap}:inv:${older}`, started_at: T, ended_at: T + 1_500, duration_ms: 1_500, outcome: "completed" },
      { turn_id: `${overlap}:inv:${newer}`, started_at: T + 1_000, ended_at: null, duration_ms: null, outcome: "running" },
    ]);
    expect(dbApi.getSession(active, "local")).toMatchObject({ status: "active", ended_at: T });

    const historical16 = "4".repeat(16);
    const historical = `agy:${historical16}`;
    plannerAt(historical16, 1, T + 10, { model: "model-z", tools: [], reply: "historical step", status: "DONE" });
    run(T + 8_000);
    expect(dbApi.getSession(historical, "local")).toMatchObject({
      provider: "google", status: "completed", started_at: T + 10, ended_at: T + 10,
    });
    expect(dbApi.getAgent(historical, "local")).toMatchObject({ status: "completed", model: "model-z" });
    expect(invocation(historical)).toEqual([]);
    expect(dbApi.getSession(active, "local")).toMatchObject({ status: "active", ended_at: T });
    expect(dbApi.getAnalyticsOverview(T - 1, T + 1000).session_count).toBe(1);

    const refreshed = vi.spyOn(ingest.antigravitySessionRefresh, "run");
    const hubBefore = hubRows();
    run(T + 6 * MIN);
    expect(refreshed.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining([active, overlap]));
    expect(dbApi.getSession(active, "local")).toMatchObject({ status: "active", ended_at: T + 6 * MIN });
    expect(dbApi.getAgent(active, "local")).toMatchObject({ status: "working" });
    expect(invocation(active)).toEqual([
      { turn_id: `${active}:inv:${openId}`, started_at: T, ended_at: null, duration_ms: null, outcome: "running" },
    ]);
    expect(dbApi.getSession(finished, "local")).toMatchObject({ status: "completed", ended_at: T + 37 });
    expect(dbApi.getSession(overlap, "local")).toMatchObject({ status: "active" });
    expect(dbApi.getAgent(overlap, "local")).toMatchObject({ status: "working" });
    expect(rows.closeIdleTelemetrySessions(T + 6 * MIN)).toBe(0);
    expect(rows.closeIdleTelemetrySessions(T + 6 * MIN)).toBe(0);
    expect(dbApi.abandonStaleSessions()).toBe(1);
    expect(dbApi.getSession(active, "local")).toMatchObject({ status: "active", ended_at: T + 6 * MIN });
    expect(dbApi.getAgent(active, "local")).toMatchObject({ status: "working" });
    expect(hubRows()).toEqual(hubBefore);
    notes.mockClear();
    refreshed.mockClear();
    const atMinuteSix = surface();
    run(T + 6 * MIN);
    expect(refreshed).not.toHaveBeenCalled();
    expect(surface()).toEqual(atMinuteSix);
    expect(notes).not.toHaveBeenCalled();

    const boundary16 = "6".repeat(16);
    const boundary = `agy:${boundary16}`;
    const boundaryId = "f".repeat(16);
    hookAt(boundary16, boundaryId, T + 1, null);
    notes.mockClear();
    refreshed.mockClear();
    const expiry = T + TTL + 1;
    run(expiry);
    expect(refreshed.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining([active, boundary]));
    expect(dbApi.getSession(active, "local")).toMatchObject({ status: "completed", ended_at: T + 6 * MIN });
    expect(dbApi.getAgent(active, "local")).toMatchObject({ status: "completed" });
    expect(invocation(active)).toEqual([
      { turn_id: `${active}:inv:${openId}`, started_at: T, ended_at: null, duration_ms: null, outcome: "running" },
    ]);
    expect(dbApi.getSession(boundary, "local")).toMatchObject({ status: "active", ended_at: expiry });
    expect(dbApi.getAgent(boundary, "local")).toMatchObject({ status: "working" });
    expect(dbApi.listAgents({ current: true, provider: "google", machine_id: "local" }).map(agent => agent.id)).not.toContain(active);
    expect(rows.closeIdleTelemetrySessions(expiry)).toBe(0);
    expect(hubRows()).toEqual(hubBefore);
    expect(notes.mock.calls.map(call => call[0].type)).toEqual(expect.arrayContaining([
      "session_updated", "agent_updated", "session_created", "agent_created",
    ]));
    notes.mockClear();
    refreshed.mockClear();
    const expired = surface();
    run(expiry);
    expect(refreshed).not.toHaveBeenCalled();
    expect(surface()).toEqual(expired);
    expect(notes).not.toHaveBeenCalled();

    const posted = expiry + 5_000;
    hookAt(active16, openId, T, posted);
    run(posted);
    expect(invocation(active)).toEqual([
      { turn_id: `${active}:inv:${openId}`, started_at: T, ended_at: posted, duration_ms: posted - T, outcome: "completed" },
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM turns WHERE machine_id = 'local' AND session_id = ?").get(active)).toEqual({ n: 1 });
    expect(dbApi.getSession(active, "local")).toMatchObject({ status: "completed", ended_at: posted });
    expect(hubRows()).toEqual(hubBefore);
    expect(dbApi.getAnalyticsOverview(T - 1, T + 1000).session_count).toBe(1);

    function invocation(sessionId: string) {
      return db.prepare(`
        SELECT turn_id, started_at, ended_at, duration_ms, outcome FROM turns
        WHERE machine_id = 'local' AND session_id = ? ORDER BY turn_id
      `).all(sessionId);
    }

    function surface() {
      return {
        sessions: db.prepare("SELECT * FROM sessions ORDER BY machine_id, id").all(),
        agents: db.prepare("SELECT * FROM agents ORDER BY machine_id, id").all(),
        calls: db.prepare("SELECT * FROM model_calls ORDER BY machine_id, call_id").all(),
        steps: db.prepare("SELECT * FROM tool_steps ORDER BY machine_id, step_id").all(),
        turns: db.prepare("SELECT * FROM turns ORDER BY machine_id, turn_id").all(),
        seq: db.prepare("SELECT seq FROM sync_counter").all(),
      };
    }

    function hubRows() {
      return {
        sessions: db.prepare("SELECT * FROM sessions WHERE machine_id = 'hub' ORDER BY id").all(),
        agents: db.prepare("SELECT * FROM agents WHERE machine_id = 'hub' ORDER BY id").all(),
      };
    }
  });

  it("skips the due scan after the only open pre has expired", () => {
    const id = "7".repeat(16);
    hookAt(id, "ab".repeat(8), T, null);
    run(T);
    const expiry = T + 15 * 60_000 + 1;
    run(expiry);
    expect(db.prepare(
      "SELECT status, ended_at FROM sessions WHERE machine_id = 'local' AND id = ?",
    ).get(`agy:${id}`)).toEqual({ status: "completed", ended_at: T });
    expect(ingest.antigravityDueScan.queries).toBeGreaterThan(0);
    const scans = ingest.antigravityDueScan.queries;
    run(expiry + 60_000);
    run(expiry + 120_000);
    expect(ingest.antigravityDueScan.queries).toBe(scans);

    hookAt("8".repeat(16), "cd".repeat(8), expiry + 180_000, null);
    run(expiry + 180_000);
    expect(ingest.antigravityDueScan.queries).toBe(scans + 1);
  });
});
