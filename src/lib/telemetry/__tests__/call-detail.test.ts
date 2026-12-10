import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelCallRow, SourceRef } from "@/types";
import { call, step, turn } from "./fixtures/rows";

// Every filesystem touch a reader could make (open, stat, realpath, directory reads) bumps one counter.
const io = vi.hoisted(() => {
  const state = { touches: 0 };
  const FS = ["openSync", "open", "readFileSync", "createReadStream", "statSync", "lstatSync", "realpathSync",
    "existsSync", "opendirSync", "readdirSync", "accessSync"];
  const PROMISES = ["open", "readFile", "stat", "lstat", "realpath", "opendir", "readdir", "access"];
  function wrap(mod: Record<string, unknown>, names: string[]): Record<string, unknown> {
    const out: Record<string, unknown> = { ...mod };
    for (const name of names) {
      const original = mod[name];
      if (typeof original !== "function") continue;
      const counted = (...args: unknown[]) => {
        state.touches++;
        return (original as (...a: unknown[]) => unknown).apply(mod, args);
      };
      Object.assign(counted, original);
      out[name] = counted;
    }
    return out;
  }
  return { state, wrap, FS, PROMISES };
});

vi.mock("node:fs", async importOriginal => {
  const wrapped = io.wrap(await importOriginal<Record<string, unknown>>(), io.FS);
  return { ...wrapped, default: wrapped };
});
vi.mock("fs", async importOriginal => {
  const wrapped = io.wrap(await importOriginal<Record<string, unknown>>(), io.FS);
  return { ...wrapped, default: wrapped };
});
vi.mock("node:fs/promises", async importOriginal => {
  const wrapped = io.wrap(await importOriginal<Record<string, unknown>>(), io.PROMISES);
  return { ...wrapped, default: wrapped };
});
vi.mock("fs/promises", async importOriginal => {
  const wrapped = io.wrap(await importOriginal<Record<string, unknown>>(), io.PROMISES);
  return { ...wrapped, default: wrapped };
});

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const fetchSpy = vi.fn(() => {
  throw new Error("network disabled");
});

let root: string;
const dirs: Record<"data" | "grok" | "agy" | "codex" | "claude" | "outside", string> = {
  data: "", grok: "", agy: "", codex: "", claude: "", outside: "",
};

let db: typeof import("@/lib/db");
let store: typeof import("@/lib/telemetry/store");
let tree: typeof import("@/lib/telemetry/tree");
let fullText: typeof import("@/lib/telemetry/full-text");
let redact: typeof import("@/lib/telemetry/redact");
let detailRoute: typeof import("@/app/api/monitor/calls/[machine]/[provider]/[callId]/route");
let fullRoute: typeof import("@/app/api/monitor/calls/[machine]/[provider]/[callId]/full/route");

// ── Synthetic Claude transcript ─────────────────────────────────────────────
const CLAUDE_PROJECT = "-synthetic-project";
const CLAUDE_SESSION = "0a1b2c3d-0000-4000-8000-00000000c1a0";
const CLAUDE_ROTATED = "0a1b2c3d-0000-4000-8000-00000000c1a1";
const CLAUDE_LINKED = "0a1b2c3d-0000-4000-8000-00000000c1a2";
const CLAUDE_RENAMED = "0a1b2c3d-0000-4000-8000-00000000c1a3";
const CLAUDE_LATE = "0a1b2c3d-0000-4000-8000-00000000c1a4";
const CLAUDE_INDENTED = "0a1b2c3d-0000-4000-8000-00000000c1a5";
const CLAUDE_FRAGMENT_1 = "CLAUDE_REPLY_MARKER first fragment " + "α".repeat(2100);
const CLAUDE_FRAGMENT_2 = "second fragment password=claude-secret-value end";

function claudeRow(sessionId: string, type: string, uuid: string, at: number, extra: object): string {
  return JSON.stringify({ type, sessionId, uuid, timestamp: iso(at), cwd: "/synthetic", ...extra }) + "\n";
}

function claudeAssistant(sessionId: string, uuid: string, at: number, id: string, content: object[], stop: string | null = null) {
  return claudeRow(sessionId, "assistant", uuid, at, {
    message: {
      id, model: "claude-x", role: "assistant", content, stop_reason: stop,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
}

function claudeTranscript(sessionId: string, messageId: string) {
  const prompt = claudeRow(sessionId, "user", `${messageId}-u1`, NOW - 9000, {
    message: { role: "user", content: "合成の質問 ✓ 多字节 prompt" },
  });
  const lines = [
    claudeAssistant(sessionId, `${messageId}-a1`, NOW - 8000, messageId, [{ type: "text", text: CLAUDE_FRAGMENT_1 }]),
    claudeAssistant(sessionId, `${messageId}-b1`, NOW - 7900, `${messageId}-foreign`, [{ type: "text", text: "CLAUDE_FOREIGN_MARKER" }]),
    claudeAssistant(sessionId, `${messageId}-a2`, NOW - 7800, messageId, [
      { type: "thinking", thinking: "CLAUDE_THINKING_MARKER", signature: "synthetic" },
      { type: "tool_use", id: `toolu_${messageId}`, name: "Read", input: { file_path: "/synthetic/file" } },
    ]),
    claudeAssistant(sessionId, `${messageId}-a3`, NOW - 7700, messageId, [{ type: "text", text: CLAUDE_FRAGMENT_2 }], "end_turn"),
    claudeRow(sessionId, "user", `${messageId}-u2`, NOW - 7000, { message: { role: "user", content: "next prompt" } }),
    claudeAssistant(sessionId, `${messageId}-c1`, NOW - 6000, `${messageId}-neighbor`,
      [{ type: "text", text: "CLAUDE_NEIGHBOR_MARKER" }], "end_turn"),
  ];
  return { prompt, text: prompt + lines.join("") };
}

/** A transcript written straight to disk, and msg_A's detail re-pointed at it as `sessionId`'s main agent. */
function claudeVariant(sessionId: string, text: string, offset: number) {
  writeFileSync(join(dirs.claude, CLAUDE_PROJECT, `${sessionId}.jsonl`), text);
  const detail = detailOf("anthropic", "msg_A");
  return { ...detail, call: { ...detail.call, session_id: sessionId, agent_id: sessionId,
    source_ref: JSON.stringify({ path: `${CLAUDE_PROJECT}/${sessionId}.jsonl`, offset, line: 2 }) } };
}

// ── Synthetic Codex rollouts ────────────────────────────────────────────────
const CODEX_REPLY = "CODEX_REPLY_MARKER password=codex-secret-value " + "β".repeat(40);

function codexLine(type: string, payload: object, at = NOW - 5000) {
  return JSON.stringify({ type, timestamp: iso(at), payload }) + "\n";
}
const codexHeader = (thread: string, at?: number) => codexLine("session_meta", { id: thread, cwd: "/合成/路径/多字节" }, at);
const codexReply = (turnId: string, text: string, at?: number, itemId = "item-1") =>
  codexLine("event_msg", { type: "item_completed", turn_id: turnId, item: { type: "AgentMessage", id: itemId, text } }, at);
const codexUsage = (responseId: string, turnId: string, at?: number) => codexLine("token_usage_record", {
  response_id: responseId, turn_id: turnId, model: "gpt-synthetic",
  usage: { input_tokens: 10, output_tokens: 4, cached_input_tokens: 0 },
}, at);

// ── Synthetic Grok session ──────────────────────────────────────────────────
const GROK_RAW = "grok-synthetic-1";
const GROK_PROJECT = "proj%2Fsynthetic";
// The credential straddles the two chunks, inside the first 2,000 characters (BMP text only).
const GROK_CHUNK_1 = "GROK_REPLY_MARKER " + "γ".repeat(1000) + " password=gr";
const GROK_CHUNK_2 = "ok-secret-value " + "δ".repeat(1500);
const GROK_COUNTS_1 = { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 400, cacheCreationTokens: 0, reasoningTokens: 60 };
const GROK_COUNTS_2 = { inputTokens: 2000, outputTokens: 50, cachedReadTokens: 100, cacheCreationTokens: 0, reasoningTokens: 0 };

function grokUpdate(at: number, sessionUpdate: string, fields: object) {
  return JSON.stringify({ timestamp: at / 1000, params: { update: { sessionUpdate, ...fields } } }) + "\n";
}
function grokEvent(at: number, type: string, fields: object = {}) {
  return JSON.stringify({ type, ts: iso(at), ...fields }) + "\n";
}

// ── Synthetic Antigravity export ────────────────────────────────────────────
const AGY_SESSION = "0123456789abcdef";
const AGY_SHORT_REPLY = "AGY_SHORT_MARKER reply [REDACTED] done";
const AGY_CAPPED_REPLY = "AGY_CAPPED_MARKER " + "ε".repeat(2000 - "AGY_CAPPED_MARKER ".length);

function planner(step: number, session: string, reply: string | null, tools: object[] = []) {
  return {
    v: 1, t: "planner", s: session, step, at: NOW - 4000 + step, model: "model-a", status: "DONE",
    inputTokens: 25, outputTokens: 8, cacheReadTokens: 116, reply, origin: "live",
    sourceOffset: 40, sourceLine: 3, rev: "rev-1", tools,
  };
}

function publishPlanner(records: object[]) {
  const notices: string[] = [];
  for (const record of records as { s: string; step: number }[]) {
    const rel = `calls/planner/${record.s}/${record.step}.jsonl`;
    const bytes = Buffer.from(JSON.stringify(record) + "\n");
    mkdirSync(dirname(join(dirs.agy, rel)), { recursive: true });
    writeFileSync(join(dirs.agy, rel), bytes);
    notices.push(`${rel} ${createHash("sha256").update(bytes).digest("hex")}`);
  }
  writeFileSync(join(dirs.agy, "calls", "planner-live.index"), [`gen ${"ab".repeat(32)}`, ...notices].join("\n") + "\n");
}

// ── Helpers ─────────────────────────────────────────────────────────────────
function storedCall(provider: string, callId: string, machine = "local"): ModelCallRow {
  const row = db.getDb().prepare(`SELECT ${store.recordProjections.model_calls} FROM model_calls
    WHERE machine_id = ? AND provider = ? AND call_id = ?`).get(machine, provider, callId) as ModelCallRow | undefined;
  if (!row) throw new Error(`fixture call ${provider}/${callId} was not written`);
  return row;
}

function detailOf(provider: Parameters<typeof tree.getCallDetail>[1], callId: string, machine = "local") {
  const detail = tree.getCallDetail(machine, provider, callId);
  if (!detail) throw new Error(`no detail for ${provider}/${callId}`);
  return detail;
}

function params(machine: string, provider: string, callId: string) {
  return { params: Promise.resolve({ machine, provider, callId }) };
}

function request(machine: string, provider: string, callId: string, suffix = "", headers: Record<string, string> = {}) {
  const url = `http://localhost/api/monitor/calls/${encodeURIComponent(machine)}/${provider}/${encodeURIComponent(callId)}${suffix}`;
  return new NextRequest(url, { headers });
}

async function fullOverRoute(machine: string, provider: string, callId: string, headers: Record<string, string> = {}) {
  const response = await fullRoute.GET(request(machine, provider, callId, "/full", headers), params(machine, provider, callId));
  return { response, body: await response.json() as { success: boolean; data?: unknown; error?: { code: string } } };
}

const LOCAL_VIEW = { "x-tracker-local-view": "1" };

let claudeRef: SourceRef;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "call-detail-"));
  for (const name of Object.keys(dirs) as (keyof typeof dirs)[]) {
    dirs[name] = join(root, name);
    mkdirSync(dirs[name], { recursive: true });
  }
  vi.stubEnv("LLM_DATA_DIR", dirs.data);
  vi.stubEnv("GROK_SESSIONS_DIR", dirs.grok);
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", dirs.agy);
  vi.stubEnv("CODEX_HOME", dirs.codex);
  vi.stubEnv("CLAUDE_PROJECTS_DIR", dirs.claude);
  vi.stubEnv("LOCAL_MACHINE_LABEL", "Test Mac");
  vi.stubEnv("TELEMETRY_PRIVATE_INGRESS", "1");
  vi.stubGlobal("fetch", fetchSpy);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);

  db = await import("@/lib/db");
  store = await import("@/lib/telemetry/store");
  tree = await import("@/lib/telemetry/tree");
  fullText = await import("@/lib/telemetry/full-text");
  redact = await import("@/lib/telemetry/redact");
  detailRoute = await import("@/app/api/monitor/calls/[machine]/[provider]/[callId]/route");
  fullRoute = await import("@/app/api/monitor/calls/[machine]/[provider]/[callId]/full/route");

  // Claude, through the transcript writer.
  const claudeIngest = await import("@/lib/telemetry/claude-ingest");
  for (const [session, message] of [[CLAUDE_SESSION, "msg_A"], [CLAUDE_ROTATED, "msg_R"]] as const) {
    const file = join(dirs.claude, CLAUDE_PROJECT, `${session}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, claudeTranscript(session, message).text);
    const result = claudeIngest.ingestClaudeFile(file, { projectsDir: dirs.claude, cutoverAt: 0, now: NOW });
    expect(result.status).toBe("ok");
  }
  claudeRef = JSON.parse(storedCall("anthropic", "msg_A").source_ref!) as SourceRef;

  // Codex, through the rollout and archive writers.
  const codexIngest = await import("@/lib/providers/codex-ingest");
  const plain = join(dirs.codex, "sessions", "2026", "12", "10", "rollout-plain.jsonl");
  mkdirSync(dirname(plain), { recursive: true });
  writeFileSync(plain, codexHeader("thread-plain") + codexReply("t1", CODEX_REPLY) + codexUsage("resp-plain", "t1")
    + codexReply("t2", "CODEX_NEIGHBOR_MARKER", NOW - 4000, "item-2") + codexUsage("resp-neighbor", "t2", NOW - 4000));
  const foreign = join(dirs.codex, "sessions", "2026", "12", "10", "rollout-foreign.jsonl");
  writeFileSync(foreign, codexHeader("thread-foreign") + codexReply("t-other", "CODEX_FOREIGN_MARKER") + codexUsage("resp-foreign", "t1"));
  const old = join(dirs.codex, "sessions", "2026", "11", "01", "rollout-old.jsonl");
  mkdirSync(dirname(old), { recursive: true });
  const oldAt = NOW - 40 * DAY;
  writeFileSync(old, codexHeader("thread-old", oldAt) + codexReply("t1", CODEX_REPLY, oldAt) + codexUsage("resp-old", "t1", oldAt));
  const delta = join(dirs.codex, "sessions", "2026", "12", "10", "rollout-delta.jsonl");
  writeFileSync(delta, codexHeader("thread-delta") + codexReply("t1", CODEX_REPLY) + codexLine("event_msg", {
    type: "token_count", turn_id: "t1",
    info: { total_token_usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      last_token_usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } },
  }));
  for (const file of [plain, foreign, old, delta]) {
    codexIngest.ingestRolloutFile(file, undefined, { root: dirs.codex, origin: "live", nowMs: NOW });
  }
  const archive = join(dirs.codex, "archived_sessions", "rollout-sample.jsonl.zst");
  mkdirSync(dirname(archive), { recursive: true });
  writeFileSync(archive, zstdCompressSync(codexHeader("thread-archive") + codexReply("t1", CODEX_REPLY)
    + codexUsage("resp-archive", "t1")));
  await codexIngest.ingestArchivedRollout(archive, dirs.codex, NOW);

  // Grok, through the session writer.
  const grokIngest = await import("@/lib/telemetry/grok-ingest");
  const folder = join(dirs.grok, GROK_PROJECT, GROK_RAW);
  mkdirSync(folder, { recursive: true });
  // Turns end far more than the writer's 5 s join window apart.
  const end1 = NOW - 60_000;
  const end2 = NOW - 1000;
  const files: Record<string, string> = {
    "summary.json": JSON.stringify({ created_at: iso(NOW - 120_000), info: { cwd: "/synthetic/grok" }, session_kind: "cli" }),
    "usage.json": JSON.stringify({ turns: [
      { turnNumber: 1, endedAt: iso(end1), ...GROK_COUNTS_1, modelCalls: 2, modelUsage: { "grok-synthetic": GROK_COUNTS_1 } },
      { turnNumber: 2, endedAt: iso(end2), ...GROK_COUNTS_2, modelCalls: 1, modelUsage: { "grok-synthetic": GROK_COUNTS_2 } },
    ] }),
    "events.jsonl": grokEvent(NOW - 100_000, "turn_started", { turn_number: 0, model_id: "grok-synthetic" })
      + grokEvent(end1, "turn_ended", { outcome: "completed" })
      + grokEvent(NOW - 30_000, "turn_started", { turn_number: 1, model_id: "grok-synthetic" })
      + grokEvent(end2, "turn_ended", { outcome: "completed" }),
    "updates.jsonl": grokUpdate(NOW - 90_000, "tool_call", { toolCallId: "grok-tool-1", rawInput: { path: "/synthetic" } })
      + grokUpdate(NOW - 80_000, "agent_message_chunk", { content: { type: "text", text: GROK_CHUNK_1 } })
      + grokUpdate(NOW - 70_000, "tool_call_update", { toolCallId: "grok-tool-1", status: "completed", rawOutput: "GROK_TOOL_MARKER" })
      + grokUpdate(NOW - 65_000, "agent_message_chunk", { content: { type: "text", text: GROK_CHUNK_2 } })
      + grokUpdate(end1, "turn_completed", { usage: { ...GROK_COUNTS_1, apiDurationMs: 800 } })
      + grokUpdate(NOW - 20_000, "agent_message_chunk", { content: { type: "text", text: "GROK_NEXT_TURN_MARKER" } })
      + grokUpdate(end2, "turn_completed", { usage: { ...GROK_COUNTS_2, apiDurationMs: 300 } }),
  };
  for (const [name, contents] of Object.entries(files)) {
    const path = join(folder, name);
    writeFileSync(path, contents);
    utimesSync(path, new Date(NOW - 1000), new Date(NOW - 1000));
  }
  grokIngest.ingestGrokSession({ root: dirs.grok, project: GROK_PROJECT, session: GROK_RAW }, { now: NOW });

  // Antigravity, through the export reader.
  const agy = await import("@/lib/telemetry/antigravity-calls");
  agy.resetAntigravityDueForTests();
  publishPlanner([
    planner(7, AGY_SESSION, AGY_SHORT_REPLY),
    planner(8, AGY_SESSION, AGY_CAPPED_REPLY),
    planner(9, AGY_SESSION, null, [{ i: 0, name: "read_file", input: '{"path":"/synthetic"}', inputBytes: 21, result: null, resultBytes: null }]),
    planner(1, "fedcba9876543210", "AGY_UNRELATED_MARKER"),
  ]);
  agy.ingestAntigravityCalls({ now: NOW });

  // Identical ids on this machine and on a second machine labelled Studio.
  for (const machine of [{ id: "local", label: null }, { id: "studio", label: "Studio" }]) {
    db.createSession({ id: "s", status: "active", project: "fixture", cwd: "/fixture", entrypoint: "cli",
      started_at: NOW, ended_at: null, metadata: null }, "anthropic", machine);
    store.upsertTurn(turn({ turn_id: "s:t", hook_ms: 31, tracker_hook_ms: 7 }), machine.id);
    store.upsertModelCall(call({ call_id: "c", turn_id: "s:t", ended_at: NOW - 1000, preview: `masked preview on ${machine.id}`,
      source_ref: JSON.stringify(claudeRef) }), machine.id);
    store.upsertToolStep(step({ step_id: "s", call_id: "c", turn_id: "s:t", started_at: 150 }), machine.id);
  }
  store.upsertTurn(turn({ turn_id: "s:u", hook_ms: 12, tracker_hook_ms: null }));
  store.upsertModelCall(call({ call_id: "u", turn_id: "s:u" }));
  store.upsertToolStep(step({ step_id: "late", call_id: "u", started_at: 300 }));
  store.upsertToolStep(step({ step_id: "early", call_id: "u", started_at: 200 }));
}, 60_000);

afterAll(() => {
  db?.getDb().close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.stubEnv("TELEMETRY_PRIVATE_INGRESS", "1");
  io.state.touches = 0;
  fetchSpy.mockClear();
});

describe("reads only matching masked text on its originating machine", () => {
  it("returns stored detail locally and the label for another machine without touching a source", async () => {
    const localDetail = detailOf("anthropic", "c");
    expect(localDetail).toMatchObject({ machine_id: "local", call: { call_id: "c" }, steps: [{ step_id: "s" }],
      turn: { hook_ms: 31, tracker_hook_ms: 7 }, tracker_hook_ms: 7 });
    expect(localDetail.call.preview).toBe("masked preview on local");
    const untimed = detailOf("anthropic", "u");
    expect(untimed.tracker_hook_ms).toBeNull();
    expect(untimed.steps.map(row => row.step_id)).toEqual(["early", "late"]);

    const studio = detailOf("anthropic", "c", "studio");
    expect(studio).toMatchObject({ machine_id: "studio", call: { preview: "masked preview on studio" }, tracker_hook_ms: 7 });

    io.state.touches = 0;
    const remoteFull = await fullText.readFullText(studio, true);
    const routed = await fullOverRoute("studio", "anthropic", "c", LOCAL_VIEW);
    const remoteFileOpens = io.state.touches;
    const remoteFetches = fetchSpy.mock.calls.length;
    expect(remoteFull).toEqual({ available: false, machine_label: "Studio" });
    expect(routed.body).toEqual({ success: true, data: { available: false, machine_label: "Studio" } });

    io.state.touches = 0;
    const rejected = await fullText.readFullText(detailOf("anthropic", "msg_A"), false);
    const rejectedIngressFileOpens = io.state.touches;
    expect(rejected).toEqual({ available: false, machine_label: "Test Mac" });
    expect(remoteFileOpens + remoteFetches + rejectedIngressFileOpens).toBe(0);

    const detailResponse = await detailRoute.GET(request("studio", "anthropic", "c"), params("studio", "anthropic", "c"));
    expect(await detailResponse.json()).toMatchObject({ success: true, data: { machine_id: "studio", call: { call_id: "c" } } });
    const missing = await detailRoute.GET(request("local", "anthropic", "nope"), params("local", "anthropic", "nope"));
    expect(missing.status).toBe(404);
    const missingFull = await fullOverRoute("other", "anthropic", "c", LOCAL_VIEW);
    expect(missingFull.response.status).toBe(404);
    expect(missingFull.response.headers.get("cache-control")).toContain("no-store");
    const invalid = await detailRoute.GET(request("local", "openai-x", "c"), params("local", "openai-x", "c"));
    expect(invalid.status).toBe(400);
    expect(() => tree.getCallDetail("local", "anthropic", "")).toThrow();
    expect(tree.getCallDetail("nobody", "anthropic", "c")).toBeNull();
  });

  it("assembles one Claude message's public text fragments in transcript order", async () => {
    const maskedClaudeFragmentsInOrder = redact.maskSecrets(CLAUDE_FRAGMENT_1 + "\n" + CLAUDE_FRAGMENT_2);
    const expectedFullMaskedReply = maskedClaudeFragmentsInOrder;
    const claudeDetail = detailOf("anthropic", "msg_A");
    expect(claudeRef).toEqual({ path: `${CLAUDE_PROJECT}/${CLAUDE_SESSION}.jsonl`,
      offset: Buffer.byteLength(claudeTranscript(CLAUDE_SESSION, "msg_A").prompt), line: 2 });
    expect(claudeDetail.call.preview).toBe(maskedClaudeFragmentsInOrder.slice(0, 2000));
    expect(claudeDetail.steps.map(row => row.step_id)).toEqual(["toolu_msg_A"]);

    const claudeFull = await fullText.readFullText(claudeDetail, true);
    expect(claudeFull).toEqual({ available: true, text: maskedClaudeFragmentsInOrder });
    const { response: fullResponse, body } = await fullOverRoute("local", "anthropic", "msg_A", LOCAL_VIEW);
    const full = body.data;
    expect(full).toEqual({ available: true, text: expectedFullMaskedReply });
    expect(expectedFullMaskedReply.length).toBeGreaterThan(2000);
    expect(fullResponse.headers.get("cache-control")).toContain("no-store");

    // Rows of the same message id after the next prompt are not part of this reply.
    const late = claudeTranscript(CLAUDE_LATE, "msg_A");
    const lateText = late.text + claudeAssistant(CLAUDE_LATE, "late-1", NOW - 5000, "msg_A",
      [{ type: "text", text: "CLAUDE_LATE_MARKER" }], "end_turn");
    expect(await fullText.readFullText(claudeVariant(CLAUDE_LATE, lateText, Buffer.byteLength(late.prompt)), true))
      .toEqual({ available: true, text: maskedClaudeFragmentsInOrder });

    for (const marker of ["CLAUDE_FOREIGN_MARKER", "CLAUDE_THINKING_MARKER", "CLAUDE_NEIGHBOR_MARKER", "claude-secret-value", "/synthetic/file"]) {
      expect(JSON.stringify(full)).not.toContain(marker);
    }
  });

  it("reads the Codex reply association from a plain rollout and a Zstd archive", async () => {
    const expectedCodexReply = redact.maskSecrets(CODEX_REPLY);
    const plainDetail = detailOf("openai", "resp-plain");
    const replyRef = JSON.parse(plainDetail.call.source_ref!) as SourceRef;
    const header = codexHeader("thread-plain");
    const usageRef = { path: "sessions/2026/12/10/rollout-plain.jsonl",
      offset: Buffer.byteLength(header + codexReply("t1", CODEX_REPLY)), line: 3 };
    expect(replyRef).toEqual({ path: usageRef.path, offset: Buffer.byteLength(header), line: 2 });
    expect(replyRef.offset).not.toBe(usageRef.offset);
    expect(plainDetail.call.preview).toBe(expectedCodexReply);

    const archiveDetail = detailOf("openai", "resp-archive");
    const archivePrefix = codexHeader("thread-archive");
    const archiveRef = JSON.parse(archiveDetail.call.source_ref!) as SourceRef;
    expect(archiveRef).toEqual({ path: "archived_sessions/rollout-sample.jsonl.zst", offset: Buffer.byteLength(archivePrefix), line: 2 });
    expect(archiveDetail.call.preview).toBe(expectedCodexReply);

    const archiveFull = await fullText.readFullText(archiveDetail, true);
    const plainCodexFull = await fullText.readFullText(plainDetail, true);
    expect(archiveFull).toEqual({ available: true, text: expectedCodexReply });
    expect(plainCodexFull).toEqual(archiveFull);
    expect(await fullText.readFullText(detailOf("openai", "resp-neighbor"), true))
      .toEqual({ available: true, text: "CODEX_NEIGHBOR_MARKER" });

    const foreignDetail = detailOf("openai", "resp-foreign");
    expect(foreignDetail.call.preview).toBeNull();
    const foreignTurnOnlyFull = await fullText.readFullText(foreignDetail, true);
    expect(foreignTurnOnlyFull.available).toBe(false);
  });

  it("re-runs the Codex association from a usage-row reference of an exact call", async () => {
    const oldDetail = detailOf("openai", "resp-old");
    const usageOffset = Buffer.byteLength(codexHeader("thread-old", NOW - 40 * DAY) + codexReply("t1", CODEX_REPLY, NOW - 40 * DAY));
    expect(JSON.parse(oldDetail.call.source_ref!)).toEqual({ path: "sessions/2026/11/01/rollout-old.jsonl", offset: usageOffset, line: 3 });
    expect(oldDetail.call.preview).toBeNull();
    expect(await fullText.readFullText(oldDetail, true)).toEqual({ available: true, text: redact.maskSecrets(CODEX_REPLY) });
  });

  it("treats a Codex delta call as unavailable", async () => {
    const deltaCall = db.getDb().prepare("SELECT call_id FROM model_calls WHERE session_id = 'codex:thread-delta'")
      .get() as { call_id: string };
    const unsupported = await fullText.readFullText(detailOf("openai", deltaCall.call_id), true);
    expect(detailOf("openai", deltaCall.call_id).call.usage_quality).toBe("delta");
    expect(unsupported).toEqual({ available: false, machine_label: "Test Mac" });
  });

  it("reads one verified Grok turn's chunks and masks a credential split across them", async () => {
    const maskedGrokTurn = redact.maskSecrets(GROK_CHUNK_1 + GROK_CHUNK_2);
    expect(maskedGrokTurn.length).toBeGreaterThan(2000);
    expect(maskedGrokTurn).not.toContain("grok-secret");
    const grokDetail = detailOf("xai", `grok:${GROK_RAW}:turn:0`);
    expect(grokDetail.call.preview).toBe(maskedGrokTurn.slice(0, 2000));
    const grokFull = await fullText.readFullText(grokDetail, true);
    expect(grokFull).toEqual({ available: true, text: maskedGrokTurn });
    expect(await fullText.readFullText(detailOf("xai", `grok:${GROK_RAW}:turn:1`), true))
      .toEqual({ available: true, text: "GROK_NEXT_TURN_MARKER" });

    const usageOnly = { ...grokDetail, call: { ...grokDetail.call,
      source_ref: JSON.stringify({ path: `${GROK_PROJECT}/${GROK_RAW}/usage.json`, offset: 0, line: 0 }) } };
    expect((await fullText.readFullText(usageOnly, true)).available).toBe(false);
  });

  it("never opens a file for Antigravity full text", async () => {
    const agyDetail = detailOf("google", `agy:${AGY_SESSION}:step:7`);
    const maskedPlannerReply = AGY_SHORT_REPLY;
    expect(agyDetail.call.preview).toBe(maskedPlannerReply.slice(0, 2000));
    expect(JSON.parse(agyDetail.call.source_ref!)).toEqual({ path: "calls/planner/0123456789abcdef/7.jsonl", offset: 0, line: 1 });
    const clipped = detailOf("google", `agy:${AGY_SESSION}:step:8`);
    expect(clipped.call.preview).toBe(AGY_CAPPED_REPLY);
    const toolOnly = detailOf("google", `agy:${AGY_SESSION}:step:9`);
    expect(toolOnly.call.preview).toBeNull();
    expect(toolOnly.steps.map(row => row.tool_name)).toEqual(["read_file"]);
    expect(JSON.stringify([agyDetail, clipped, toolOnly])).not.toContain("AGY_UNRELATED_MARKER");

    io.state.touches = 0;
    const agyFull = (await fullOverRoute("local", "google", agyDetail.call.call_id, LOCAL_VIEW)).body.data;
    const toolOnlyFull = await fullText.readFullText(toolOnly, true);
    const clippedExportFull = await fullText.readFullText(clipped, true);
    const googleFullFileOpens = io.state.touches;
    expect(agyFull).toEqual({ available: false, machine_label: "Test Mac" });
    expect(googleFullFileOpens).toBe(0);
    expect([toolOnlyFull.available, clippedExportFull.available]).toEqual([false, false]);
  });

  it("ignores the local-view header unless the private-ingress overlay enables it", async () => {
    vi.stubEnv("TELEMETRY_PRIVATE_INGRESS", "");
    io.state.touches = 0;
    const spoofed = await fullOverRoute("local", "anthropic", "msg_A", LOCAL_VIEW);
    expect(spoofed.body).toEqual({ success: true, data: { available: false, machine_label: "Test Mac" } });
    expect(spoofed.response.headers.get("cache-control")).toContain("no-store");
    expect(io.state.touches).toBe(0);
    vi.stubEnv("TELEMETRY_PRIVATE_INGRESS", "1");
    const unheaded = await fullOverRoute("local", "anthropic", "msg_A");
    expect(unheaded.body.data).toEqual({ available: false, machine_label: "Test Mac" });
    expect((await fullOverRoute("local", "anthropic", "msg_A", { "x-tracker-local-view": "true" })).body.data)
      .toMatchObject({ available: false });
  });

  type Case = [string, () => Promise<{ available: boolean }>];
  // The reference is built lazily: fixtures exist only once beforeAll has run.
  const withRef = (callId: string, provider: "anthropic" | "openai" | "xai", ref: () => unknown) => async () => {
    const detail = detailOf(provider, callId);
    const value = ref();
    const source_ref = typeof value === "string" ? value : JSON.stringify(value);
    return fullText.readFullText({ ...detail, call: { ...detail.call, source_ref } }, true);
  };
  it.each<Case>([
    ["a missing source", async () => {
      const detail = detailOf("anthropic", "msg_R");
      const file = join(dirs.claude, CLAUDE_PROJECT, `${CLAUDE_ROTATED}.jsonl`);
      renameSync(file, file + ".moved");
      try {
        return await fullText.readFullText(detail, true);
      } finally {
        renameSync(file + ".moved", file);
      }
    }],
    ["a rotated source", async () => {
      const detail = detailOf("anthropic", "msg_R");
      const file = join(dirs.claude, CLAUDE_PROJECT, `${CLAUDE_ROTATED}.jsonl`);
      const original = readFileSync(file);
      writeFileSync(file, claudeTranscript(CLAUDE_ROTATED, "msg_Z").text.replace("多字节", "rotated!!"));
      try {
        const stale = await fullText.readFullText(detail, true);
        const escaped = await withRef("msg_A", "anthropic", () => ({ ...claudeRef, path: `../outside/${CLAUDE_SESSION}.jsonl` }))();
        const unsupported = await fullText.readFullText(detailOf("openai", (db.getDb().prepare(
          "SELECT call_id FROM model_calls WHERE session_id = 'codex:thread-delta'").get() as { call_id: string }).call_id), true);
        expect(stale.available || escaped.available || unsupported.available).toBe(false);
        return stale;
      } finally {
        writeFileSync(file, original);
      }
    }],
    ["a malformed reference", withRef("msg_A", "anthropic", () => "{not json")],
    ["a negative offset", withRef("msg_A", "anthropic", () => ({ ...claudeRef, offset: -1 }))],
    ["a fractional offset", withRef("msg_A", "anthropic", () => ({ ...claudeRef, offset: 1.5 }))],
    ["an offset inside a line", withRef("msg_A", "anthropic", () => ({ ...claudeRef, offset: claudeRef.offset + 1 }))],
    ["an offset at another message", withRef("msg_A", "anthropic", () => ({ ...claudeRef, offset: 0 }))],
    ["an escaping Claude path", withRef("msg_A", "anthropic", () => ({ ...claudeRef, path: `../outside/${CLAUDE_SESSION}.jsonl` }))],
    ["an absolute Claude path", withRef("msg_A", "anthropic", () => ({ ...claudeRef, path: join(dirs.claude, claudeRef.path) }))],
    ["another session's transcript", withRef("msg_A", "anthropic", () => ({ ...claudeRef, path: `${CLAUDE_PROJECT}/${CLAUDE_ROTATED}.jsonl` }))],
    ["an escaping Codex path", withRef("resp-plain", "openai", () => ({ path: "sessions/../../outside/rollout-x.jsonl", offset: 0, line: 1 }))],
    ["a Codex path outside the rollout layout", withRef("resp-plain", "openai", () => ({ path: "sessions/2026/notes.jsonl", offset: 0, line: 1 }))],
    ["a Codex line that does not match its offset", async () => {
      const detail = detailOf("openai", "resp-plain");
      const ref = JSON.parse(detail.call.source_ref!) as SourceRef;
      return withRef("resp-plain", "openai", () => ({ ...ref, line: ref.line + 1 }))();
    }],
    ["a transcript file named for another session", async () => {
      const copy = claudeTranscript(CLAUDE_SESSION, "msg_A");
      const detail = claudeVariant(CLAUDE_RENAMED, copy.text, Buffer.byteLength(copy.prompt));
      return fullText.readFullText({ ...detail, call: { ...detail.call, session_id: CLAUDE_SESSION, agent_id: CLAUDE_SESSION } }, true);
    }],
    ["an offset inside an indented line", async () => {
      const { prompt, text } = claudeTranscript(CLAUDE_INDENTED, "msg_A");
      return fullText.readFullText(claudeVariant(CLAUDE_INDENTED, prompt + "  " + text.slice(prompt.length),
        Buffer.byteLength(prompt) + 1), true);
    }],
    ["a Grok reference at the next turn's chunk", async () => {
      const next = detailOf("xai", `grok:${GROK_RAW}:turn:1`);
      return withRef(`grok:${GROK_RAW}:turn:0`, "xai", () => next.call.source_ref!)();
    }],
    ["another Grok session's updates", withRef(`grok:${GROK_RAW}:turn:0`, "xai", () => ({ path: `${GROK_PROJECT}/other-session/updates.jsonl`, offset: 0, line: 1 }))],
    ["a symlinked transcript", async () => {
      const outsideFile = join(dirs.outside, `${CLAUDE_LINKED}.jsonl`);
      const transcript = claudeTranscript(CLAUDE_LINKED, "msg_L");
      writeFileSync(outsideFile, transcript.text);
      symlinkSync(outsideFile, join(dirs.claude, CLAUDE_PROJECT, `${CLAUDE_LINKED}.jsonl`));
      const detail = detailOf("anthropic", "msg_A");
      return fullText.readFullText({ ...detail, call: { ...detail.call, call_id: "msg_L", session_id: CLAUDE_LINKED,
        agent_id: CLAUDE_LINKED, source_ref: JSON.stringify({ path: `${CLAUDE_PROJECT}/${CLAUDE_LINKED}.jsonl`,
          offset: Buffer.byteLength(transcript.prompt), line: 2 }) } }, true);
    }],
    ["a symlinked project directory", async () => {
      const outsideProject = join(dirs.outside, "linked-project");
      mkdirSync(outsideProject, { recursive: true });
      writeFileSync(join(outsideProject, `${CLAUDE_SESSION}.jsonl`), claudeTranscript(CLAUDE_SESSION, "msg_A").text);
      symlinkSync(outsideProject, join(dirs.claude, "-linked-project"));
      return withRef("msg_A", "anthropic", () => ({ ...claudeRef, path: `-linked-project/${CLAUDE_SESSION}.jsonl` }))();
    }],
    ["unauthorized ingress", async () => fullText.readFullText(detailOf("anthropic", "msg_A"), false)],
  ])("returns the unavailable envelope for %s", async (_name, read) => {
    expect(await read()).toEqual({ available: false, machine_label: "Test Mac" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
