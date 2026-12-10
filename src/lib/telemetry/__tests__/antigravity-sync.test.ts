import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import type { SyncBatch } from "@/lib/sync/types";
import type { ModelCallRow, SyncCursor, SyncStream } from "@/types";
import { ANTIGRAVITY_LIMITATIONS, readAntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import { readInvocations } from "@/lib/providers/antigravity-invocations";
import { invocationTiming } from "@/lib/usage/antigravity";
import { call, step, turn } from "./fixtures/rows";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const DAY = 86_400_000;
const H16 = "a".repeat(16);
const L16 = "c".repeat(16);
const HOOK_H = "b".repeat(16);
const HOOK_L = "d".repeat(16);
const H = `agy:${H16}`;
const L = `agy:${L16}`;
const TURN_H = `${H}:inv:${HOOK_H}`;
const TURN_L = `${L}:inv:${HOOK_L}`;
const CALL_H = `${H}:step:7`;
const CALL_L = `${L}:step:7`;
const STEP_H = `${CALL_H}:tool:0`;
const STEP_L = `${CALL_L}:tool:0`;
const B = "2026-12-10T00:00:00.000Z";
const B_MS = Date.parse(B);
const RESET = "2026-12-18T00:00:00.000Z";
const T = Date.UTC(2026, 11, 11, 12, 0, 0);
const RECORD_STREAMS = [
  "sessions", "agents", "model_calls", "model_calls_backfill", "tool_steps", "tool_steps_backfill",
  "turns", "turns_backfill", "quota_samples",
] as const satisfies readonly SyncStream[];

const openDbs: Database.Database[] = [];

afterEach(() => {
  stopStartupTimers();
  for (const database of openDbs) {
    if (database.open) database.close();
  }
  openDbs.length = 0;
  vi.doUnmock("@/lib/providers/codex-watcher");
  vi.doUnmock("@/lib/providers/claude-watcher");
  vi.doUnmock("@/lib/telemetry/grok-watcher");
  vi.doUnmock("@/lib/telemetry/linker");
  vi.doUnmock("@/lib/telemetry/quota-sampler");
  vi.doUnmock("@/lib/sync/forwarder");
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetModules();
});

function stopStartupTimers(): void {
  const globals = globalThis as Record<symbol, unknown>;
  const preview = globals[Symbol.for("llm-usage-tracker.preview-maintenance")] as NodeJS.Timeout | undefined;
  if (preview) clearInterval(preview);
  delete globals[Symbol.for("llm-usage-tracker.preview-maintenance")];
  const watcher = globals[Symbol.for("llm-usage-tracker.antigravity-watcher")] as {
    callsTimer?: NodeJS.Timeout; quotaTimer?: NodeJS.Timeout;
  } | undefined;
  if (watcher?.callsTimer) clearInterval(watcher.callsTimer);
  if (watcher?.quotaTimer) clearInterval(watcher.quotaTimer);
  delete globals[Symbol.for("llm-usage-tracker.antigravity-watcher")];
  const linker = globals[Symbol.for("llm-usage-tracker.linker")];
  if (typeof linker === "function") (linker as () => void)();
  delete globals[Symbol.for("llm-usage-tracker.linker")];
}

function stubStartup(): void {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.doMock("@/lib/providers/codex-watcher", () => ({ startCodexWatcher: () => undefined }));
  vi.doMock("@/lib/providers/claude-watcher", () => ({ startClaudeUsageWatcher: () => undefined }));
  vi.doMock("@/lib/telemetry/grok-watcher", () => ({ startGrokTelemetryWatcher: () => undefined }));
  vi.doMock("@/lib/telemetry/linker", () => ({ startLinker: () => () => undefined }));
  vi.doMock("@/lib/telemetry/quota-sampler", () => ({ startQuotaSampler: () => () => undefined }));
  vi.doMock("@/lib/sync/forwarder", () => ({ startForwarder: () => undefined }));
}

function python(script: string, args: string[], env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("python3", ["-c", script, ...args], {
    cwd: repoRoot,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeBytes(root: string, rel: string, bytes: Buffer): Buffer {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return bytes;
}

function writeJsonLine(root: string, rel: string, value: unknown): Buffer {
  return writeBytes(root, rel, Buffer.from(`${JSON.stringify(value)}\n`));
}

function notice(rel: string, bytes: Buffer): string {
  return `${rel} ${sha256(bytes)}`;
}

function writeJournal(root: string, name: string, lines: string[], generation: string): void {
  writeBytes(root, join("calls", name), Buffer.from([`gen ${generation}`, ...lines].join("\n") + "\n"));
}

function appendJournal(root: string, name: string, line: string): void {
  const path = join(root, "calls", name);
  writeFileSync(path, readFileSync(path, "utf8") + (line.endsWith("\n") ? line : `${line}\n`));
}

function plannerWire(session: string, at: number, reply: string | null, input: string | null, rev: string) {
  return {
    v: 1, t: "planner", s: session, step: 7, at, model: "model-a", status: "DONE",
    inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, reply,
    origin: "live", sourceOffset: 0, sourceLine: 1, rev,
    tools: [{ i: 0, name: "read_file", input, inputBytes: 12, result: null, resultBytes: null }],
  };
}

function hookWire(session: string, id: string, b: number, c: number) {
  return { v: 1, t: "hook", s: session, id, model: "model-a", b, c, d: c - b, origin: "live" };
}

function track(database: Database.Database): Database.Database {
  openDbs.push(database);
  return database;
}

const PARITY_SCRIPT = `
import json, os, sqlite3, sys
from pathlib import Path
root = Path(sys.argv[1])
sys.path.insert(0, str(root))
os.chdir(root)
import importlib.util
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
collector = load("collector", root / "integrations/antigravity/collector.py")
hook = load("agyhook", root / "hooks/antigravity-invocation.py")
base_ms = int(sys.argv[2])
gemini = Path(os.environ["ANTIGRAVITY_GEMINI_DIR"])
transcript = gemini / "antigravity-cli" / "brain" / "planner-conv" / ".system_generated" / "logs" / "transcript_full.jsonl"
transcript.parent.mkdir(parents=True)
def iso(ms):
    return collector.now_iso(ms / 1000.0)
lines = []
for step, model, fresh, out, cache, at in (
    (1, "model-a", 10, 2, 7, base_ms - 60000),
    (2, "model-a", 4, 1, 3, base_ms - 50000),
    (3, "model-b", 6, 3, 9, base_ms - 40000),
):
    lines.append(json.dumps({
        "type": "PLANNER_RESPONSE", "step_index": step, "created_at": iso(at),
        "model": model, "status": "DONE", "input_tokens": fresh, "output_tokens": out,
        "cache_read_tokens": cache, "content": "synthetic-reply-%s" % step,
        "tool_calls": [{"name": "read_file", "args": {"path": "synthetic.txt"}}],
    }, separators=(",", ":")))
transcript.write_bytes(("\\n".join(lines) + "\\n").encode())
def summary(path, conversation, steps, modified):
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    connection.execute(
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, "
        "step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT)")
    connection.execute(
        "INSERT INTO conversation_summaries VALUES (?, 'Synthetic title', 'synthetic preview', ?, ?, 'file:///synthetic')",
        (conversation, steps, modified))
    connection.commit()
    connection.close()
modified = iso(base_ms - 80000)
summary(gemini / "antigravity" / "conversation_summaries.db", "app-conv", 4, modified)
summary(gemini / "antigravity-ide" / "conversation_summaries.db", "ide-conv", 7, modified)
written = collector.write_calls(now=(base_ms - 30000) / 1000.0)
base_s = base_ms / 1000.0
feeds = [
    (base_s + 1, "model-a", 10, 2, None),
    (base_s + 2, "model-a", 14, 3, None),
    (base_s + 3, "model-b", 20, 6, None),
    (base_s + 4, "model-b", 20, 6, {"input_tokens": 6, "output_tokens": 3, "cache_read_input_tokens": 9, "cache_creation_input_tokens": 0}),
]
outcomes = []
for now, model, total_in, total_out, usage in feeds:
    payload = {
        "session_id": "status-session",
        "model": model,
        "context_window": {
            "total_input_tokens": total_in, "total_output_tokens": total_out,
            "used_percentage": 1, "context_window_size": 1000000,
        },
    }
    if usage is not None:
        payload["context_window"]["current_usage"] = usage
    outcomes.append(collector.record_statusline_payload(payload, now=now))
completions = []
for index, duration in enumerate((10, 30, 50)):
    end_ms = base_ms - 20000 + index * 1000
    payload = json.dumps({
        "conversationId": "hook-conv-%s" % index, "modelName": "model-a",
        "invocationNum": 1, "initialNumSteps": 0,
    }).encode()
    hook.handle("pre", payload, (end_ms - duration) * 1000000)
    hook.handle("post", payload, end_ms * 1000000)
    completions.append(end_ms)
history = collector.write_history(now=base_s + 5)
print(json.dumps({
    "written": written.get("written"), "outcomes": outcomes,
    "historySteps": history.get("steps"), "completions": completions,
}))
`;

const QUOTA_SCRIPT = `
import json, os, sys
from pathlib import Path
root = Path(sys.argv[1])
sys.path.insert(0, str(root))
os.chdir(root)
import importlib.util
spec = importlib.util.spec_from_file_location("collector", root / "integrations/antigravity/collector.py")
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
instant = int(sys.argv[2]) / 1000.0
collector.write_calls(now=instant)
payload = {
    "session_id": "quota-session",
    "model": "model-a",
    "context_window": {"total_input_tokens": 0, "total_output_tokens": 0},
    "quota": {"gemini-weekly": {
        "remaining_fraction": 0.25, "reset_time": ${JSON.stringify(RESET)}, "disabled": False,
    }},
}
print(collector.record_statusline_payload(payload, now=instant))
`;

it("registers Google ingestion and replicates the expected records", async () => {
  const parityRoot = mkdtempSync(join(tmpdir(), "agy-sync-parity-"));
  const usageDir = join(parityRoot, "usage");
  const stateDir = join(parityRoot, "state");
  const geminiDir = join(parityRoot, "gemini");
  const dataDir = join(parityRoot, "data");
  mkdirSync(dataDir, { recursive: true });
  vi.stubEnv("LLM_DATA_DIR", dataDir);
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", usageDir);
  vi.stubEnv("ANTIGRAVITY_STATE_DIR", stateDir);
  vi.stubEnv("ANTIGRAVITY_GEMINI_DIR", geminiDir);
  vi.stubEnv("GROK_SESSIONS_DIR", join(parityRoot, "grok-sessions"));
  stubStartup();
  const wallBefore = Date.now();
  const produced = python(PARITY_SCRIPT, [repoRoot, String(wallBefore)], {
    ANTIGRAVITY_USAGE_DIR: usageDir,
    ANTIGRAVITY_STATE_DIR: stateDir,
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
  });
  expect(produced.status, produced.stderr).toBe(0);
  const parity = JSON.parse(produced.stdout) as {
    written: number; outcomes: string[]; historySteps: number; completions: number[];
  };
  expect(parity.written).toBe(3);
  expect(parity.outcomes).toEqual(["first", "delta", "delta", "duplicate"]);
  expect(parity.historySteps).toBe(11);

  const analytics = readAntigravityAnalytics();
  expect(analytics?.cli?.totals).toMatchObject({ inputTokens: 20, outputTokens: 6 });
  expect(analytics?.cli?.byModel).toMatchObject([{ model: "model-a", inputTokens: 4, outputTokens: 1 }]);
  expect(analytics?.cli?.byModel).toHaveLength(1);
  expect(analytics?.cli?.unattributed).toMatchObject({ inputTokens: 16, outputTokens: 5 });
  expect(analytics?.cli?.quality.duplicatesIgnored).toBe(1);
  expect(analytics?.cli?.lastCall).toMatchObject({ inputTokens: 6, outputTokens: 3, cacheReadTokens: 9, cacheWriteTokens: 0 });
  expect(analytics?.limitations).toContain(ANTIGRAVITY_LIMITATIONS.cliCache);
  expect(Object.keys(analytics?.cli?.totals ?? {}).sort()).toEqual(["inputTokens", "outputTokens"]);
  expect(analytics?.history?.steps).toBe(11);
  expect(analytics?.history?.surfaces.map(surface => surface.steps).sort((a, b) => a - b)).toEqual([4, 7]);

  const invocations = readInvocations();
  expect(invocations?.map(item => item.durationMs).sort((a, b) => a - b)).toEqual([10, 30, 50]);
  const timing = invocationTiming(invocations ?? []);
  const completed = parity.completions.map(ms => new Date(ms).toISOString()).sort();
  expect(timing).toMatchObject({ calls: 3, medianMs: 30, p95Ms: 50 });
  expect(invocations?.map(item => item.completedAt).sort()).toEqual(completed);
  expect(timing?.lastCompletedAt).toBe(completed[completed.length - 1]);

  vi.resetModules();
  const { register } = await import("@/instrumentation");
  await register();
  const wallAfter = Date.now();
  stopStartupTimers();
  const db = track((await import("@/lib/db")).getDb());
  const sqlSums = db.prepare(`
    SELECT COALESCE(SUM(input_tokens), 0) AS fresh, COALESCE(SUM(output_tokens), 0) AS out,
           COALESCE(SUM(cache_read_tokens), 0) AS cacheRead
    FROM model_calls WHERE provider = 'google'
  `).get() as { fresh: number; out: number; cacheRead: number };
  expect(sqlSums).toEqual({ fresh: 20, out: 6, cacheRead: 19 });
  const effectiveRequests = db.prepare(
    "SELECT SUM(COALESCE(request_count, 1)) AS n FROM model_calls WHERE provider = 'google'",
  ).get() as { n: number };
  expect(effectiveRequests.n).toBe(3);
  const googleTokenUsageCount = db.prepare(
    "SELECT COUNT(*) AS n FROM token_usage WHERE provider = 'google'",
  ).get() as { n: number };
  expect(googleTokenUsageCount.n).toBe(0);
  expect(db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE provider = 'google'").get()).toEqual({ n: 3 });
  expect(db.prepare(`
    SELECT model, SUM(input_tokens) AS fresh, SUM(output_tokens) AS out
    FROM model_calls WHERE provider = 'google' GROUP BY model ORDER BY model
  `).all()).toEqual([
    { model: "model-a", fresh: 14, out: 3 },
    { model: "model-b", fresh: 6, out: 3 },
  ]);
  const plannerB = db.prepare(
    "SELECT cache_read_tokens FROM model_calls WHERE provider = 'google' AND model = 'model-b'",
  ).get() as { cache_read_tokens: number };
  expect(plannerB.cache_read_tokens).toBe(9);
  expect(analytics?.cli?.lastCall?.cacheReadTokens).toBe(plannerB.cache_read_tokens);
  const storedCalls = db.prepare(
    "SELECT ended_at, updated_at, context_tokens, request_count FROM model_calls WHERE provider = 'google'",
  ).all() as { ended_at: number; updated_at: number; context_tokens: number | null; request_count: number | null }[];
  expect(storedCalls).toHaveLength(3);
  for (const row of storedCalls) {
    expect(row.updated_at).toBeGreaterThanOrEqual(wallBefore);
    expect(row.updated_at).toBeLessThanOrEqual(wallAfter);
    expect(row.updated_at).not.toBe(row.ended_at);
    expect(row.context_tokens).toBeNull();
    expect(row.request_count).toBeNull();
  }
  db.close();

  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(T);
  const wireRoot = mkdtempSync(join(tmpdir(), "agy-sync-wire-"));
  const wireUsage = join(wireRoot, "usage");
  const wireState = join(wireRoot, "state");
  const wireGemini = join(wireRoot, "gemini");
  const wireData = join(wireRoot, "collector");
  const sessionsDir = join(wireRoot, "grok-sessions");
  mkdirSync(wireGemini, { recursive: true });
  mkdirSync(wireData, { recursive: true });
  vi.stubEnv("LLM_DATA_DIR", wireData);
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", wireUsage);
  vi.stubEnv("ANTIGRAVITY_STATE_DIR", wireState);
  vi.stubEnv("ANTIGRAVITY_GEMINI_DIR", wireGemini);
  vi.stubEnv("GROK_SESSIONS_DIR", sessionsDir);
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  const quota = python(QUOTA_SCRIPT, [repoRoot, String(B_MS)], {
    ANTIGRAVITY_USAGE_DIR: wireUsage,
    ANTIGRAVITY_STATE_DIR: wireState,
    ANTIGRAVITY_GEMINI_DIR: wireGemini,
  });
  expect(quota.status, quota.stderr).toBe(0);

  const hPlanner = `calls/planner/${H16}/7.jsonl`;
  const lPlanner = `calls/planner/${L16}/7.jsonl`;
  const hHook = `calls/hook/${H16}/${HOOK_H}.jsonl`;
  const lHook = `calls/hook/${L16}/${HOOK_L}.jsonl`;
  const hBytes = writeJsonLine(wireUsage, hPlanner, plannerWire(H16, T - 1000, "synthetic-h", '{"path":"h.txt"}', "rev-h"));
  const hHookBytes = writeJsonLine(wireUsage, hHook, hookWire(H16, HOOK_H, T - 1100, T - 900));
  writeJournal(wireUsage, "planner-backfill.index", [notice(hPlanner, hBytes)], "cd".repeat(32));
  writeJournal(wireUsage, "hook.index", [notice(hHook, hHookBytes)], "ef".repeat(32));
  writeJournal(wireUsage, "planner-live.index", [], "ab".repeat(32));

  vi.resetModules();
  const dbMod = await import("@/lib/db");
  const store = await import("../store");
  const collectorDb = track(dbMod.getDb());
  dbMod.createSession({
    id: "g1", status: "active", project: "demo", cwd: "/work/demo", entrypoint: "cli",
    started_at: T - 12_000, ended_at: null, metadata: null,
  }, "anthropic");
  dbMod.createAgent({
    id: "g1", session_id: "g1", parent_agent_id: null, type: "main", subagent_type: null,
    description: "hook copy", status: "working", current_tool: null,
    started_at: T - 12_000, ended_at: null, metadata: null,
  });
  for (const origin of ["live", "backfill"] as const) {
    store.upsertModelCall(call({
      provider: "anthropic", session_id: "g1", agent_id: "g1", call_id: `hook-call-${origin}`,
      origin, ended_at: T, updated_at: T,
    }));
    store.upsertToolStep(step({
      provider: "anthropic", session_id: "g1", agent_id: "g1", step_id: `hook-step-${origin}`,
      origin, updated_at: T,
    }));
    store.upsertTurn(turn({
      provider: "anthropic", session_id: "g1", agent_id: "g1", turn_id: `g1:turn-${origin}`,
      origin, started_at: T - 1_000, updated_at: T,
    }));
  }
  mkdirSync(join(sessionsDir, "project", "g1"), { recursive: true });
  writeFileSync(join(sessionsDir, "project", "g1", "events.jsonl"), `${JSON.stringify({ type: "synthetic" })}\n`);

  const started = await import("@/instrumentation");
  await started.register();
  const lBytes = writeJsonLine(wireUsage, lPlanner, plannerWire(L16, T - 500, "note token=SYNTHETIC", '{"path":"l.txt"}', "rev-l"));
  const lHookBytes = writeJsonLine(wireUsage, lHook, hookWire(L16, HOOK_L, T - 600, T - 400));
  appendJournal(wireUsage, "planner-live.index", notice(lPlanner, lBytes));
  appendJournal(wireUsage, "hook.index", notice(lHook, lHookBytes));
  await vi.advanceTimersByTimeAsync(2_000);
  const agedAt = T + 4_000 - 31 * DAY;
  const expired = writeJsonLine(wireUsage, hPlanner, plannerWire(H16, agedAt, null, null, "rev-h-expired"));
  // A new generation re-reads the notice inside the stored high-water mark. Appending past
  // that mark is not drained unless a live journal also has new bytes.
  writeJournal(wireUsage, "planner-backfill.index", [notice(hPlanner, expired)], "12".repeat(32));
  await vi.advanceTimersByTimeAsync(2_000);
  stopStartupTimers();

  const grokLive = await import("@/lib/monitor/grok-live");
  expect(grokLive.grokHookSessionIds()).toContain("g1");
  const outbox = await import("@/lib/sync/outbox");
  const syncTypes = await import("@/lib/sync/types");

  const drained = new Map<SyncStream, { records: Record<string, unknown>[]; dependencies: string[] }>();
  for (const stream of RECORD_STREAMS) {
    const records: Record<string, unknown>[] = [];
    const dependencies: string[] = [];
    let cursor: Partial<Record<SyncStream, SyncCursor>> = {};
    let previous = "";
    for (let guard = 0; guard < 40; guard++) {
      const page = outbox.readOutboxPage(1, [stream], cursor);
      const batchKey = stream.startsWith("model_calls") ? "model_calls"
        : stream.startsWith("tool_steps") ? "tool_steps"
        : stream.startsWith("turns") ? "turns"
        : stream;
      const rows = (page.batch[batchKey as keyof typeof page.batch] ?? []) as Record<string, unknown>[];
      // A filtered hook-copy row still advances the cursor and sets more, with an empty batch.
      if (stream === "agents" && rows.length > 0) {
        records.push(rows[0]);
        for (const extra of rows.slice(1)) dependencies.push(String(extra.id));
      } else {
        records.push(...rows);
      }
      const next = page.next[stream];
      if (!next || !page.more) break;
      const token = `${next.seq}:${next.rowid}`;
      if (token === previous) break;
      previous = token;
      cursor = { [stream]: next };
    }
    drained.set(stream, { records, dependencies });
  }

  const idOf = (stream: SyncStream, key: string) =>
    (drained.get(stream)?.records ?? []).map(row => row[key]).sort();
  const ids = {
    sessions: idOf("sessions", "id"),
    agents: idOf("agents", "id"),
    model_calls: idOf("model_calls", "call_id"),
    model_calls_backfill: idOf("model_calls_backfill", "call_id"),
    tool_steps: idOf("tool_steps", "step_id"),
    tool_steps_backfill: idOf("tool_steps_backfill", "step_id"),
    turns: idOf("turns", "turn_id"),
    turns_backfill: idOf("turns_backfill", "turn_id"),
    quota_samples: (drained.get("quota_samples")?.records ?? []).map(row =>
      [row.provider, row.account_key, row.window_key, row.observed_at]),
  };
  expect(ids.sessions).toEqual([H, L]);
  expect(ids.agents).toEqual([H, L]);
  expect(ids.model_calls).toEqual([CALL_L]);
  expect(ids.model_calls_backfill).toEqual([CALL_H]);
  expect(ids.tool_steps).toEqual([STEP_L]);
  expect(ids.tool_steps_backfill).toEqual([STEP_H]);
  expect(ids.turns).toEqual([TURN_L]);
  expect(ids.turns_backfill).toEqual([TURN_H]);
  expect(ids.quota_samples).toEqual([["google", "default", "antigravity:gemini-weekly", B_MS]]);
  for (const stream of RECORD_STREAMS) {
    const rows = drained.get(stream)?.records ?? [];
    const key = stream.startsWith("model_calls") ? "call_id"
      : stream.startsWith("tool_steps") ? "step_id"
      : stream.startsWith("turns") ? "turn_id"
      : stream === "quota_samples" ? "window_key"
      : "id";
    expect(new Set(rows.map(row => row[key])).size).toBe(rows.length);
    for (const row of rows) expect(syncTypes.validateSyncRow(stream, row), stream).toBeNull();
  }
  const agentDependencies = drained.get("agents")?.dependencies ?? [];
  // These main agents have no parent, so the page-1 closure adds no repeated dependency.
  expect(agentDependencies).toEqual([]);
  expect(ids.sessions).not.toContain("g1");
  expect([...ids.model_calls, ...ids.model_calls_backfill].some(id => String(id).includes("g1"))).toBe(false);

  const wireGoogleCalls = [
    ...(drained.get("model_calls")?.records ?? []),
    ...(drained.get("model_calls_backfill")?.records ?? []),
  ] as unknown as ModelCallRow[];
  const hWire = wireGoogleCalls.find(row => row.call_id === CALL_H);
  const lWire = wireGoogleCalls.find(row => row.call_id === CALL_L);
  expect(hWire?.preview).toBeNull();
  expect(lWire?.preview).toContain("[REDACTED]");
  expect(lWire?.preview).not.toContain("SYNTHETIC");
  expect(lWire).toMatchObject({
    origin: "live", session_id: L, agent_id: L, turn_id: TURN_L, latency_ms: 200, latency_source: "hook",
    started_at: T - 600, context_tokens: null,
  });
  expect(hWire).toMatchObject({ origin: "backfill", session_id: H, agent_id: H, ended_at: agedAt, context_tokens: null });
  expect((drained.get("turns")?.records[0])).toMatchObject({
    turn_id: TURN_L, session_id: L, agent_id: L, duration_ms: 200, started_at: T - 600, ended_at: T - 400, origin: "live",
  });
  expect((drained.get("turns_backfill")?.records[0])).toMatchObject({
    turn_id: TURN_H, session_id: H, duration_ms: 200, origin: "backfill",
  });
  expect(drained.get("quota_samples")?.records[0]).toMatchObject({
    provider: "google", account_key: "default", window_key: "antigravity:gemini-weekly",
    observed_at: B_MS, source: "file", resets_at: Date.parse(RESET),
  });
  expect(drained.get("quota_samples")?.records[0].observed_at).not.toBe(T);

  const batch = {
    machine_id: "edge",
    sessions: drained.get("sessions")?.records,
    agents: drained.get("agents")?.records,
    model_calls: wireGoogleCalls,
    tool_steps: [
      ...(drained.get("tool_steps")?.records ?? []),
      ...(drained.get("tool_steps_backfill")?.records ?? []),
    ],
    turns: [
      ...(drained.get("turns")?.records ?? []),
      ...(drained.get("turns_backfill")?.records ?? []),
    ],
    quota_samples: drained.get("quota_samples")?.records,
  } as unknown as SyncBatch;
  vi.resetModules();
  vi.stubEnv("LLM_DATA_DIR", join(wireRoot, "hub"));
  const hubDbMod = await import("@/lib/db");
  const hubDb = track(hubDbMod.getDb());
  const apply = await import("@/lib/sync/apply");
  const firstApply = apply.applySyncBatch({ id: "edge", label: "Edge" }, batch);
  expect(firstApply.rejected).toEqual([]);
  const remoteRowsAfterFirstApply = recordSnapshot(hubDb);
  const replay = apply.applySyncBatch({ id: "edge", label: "Edge" }, batch);
  expect(replay.rejected).toEqual([]);
  const remoteRowsAfterReplay = recordSnapshot(hubDb);
  expect(remoteRowsAfterReplay).toEqual(remoteRowsAfterFirstApply);

  const hubGoogleCalls = hubDb.prepare(
    "SELECT * FROM model_calls WHERE machine_id = 'edge' AND provider = 'google' ORDER BY call_id",
  ).all() as ModelCallRow[];
  for (const row of [...wireGoogleCalls, ...hubGoogleCalls]) {
    expect(row).toMatchObject({ request_count: null, model_usage: null, cache_write_tokens: 0, reasoning_tokens: 0 });
    expect(row.context_tokens).toBeNull();
  }
  expect(hubDb.prepare(
    "SELECT origin, call_id FROM model_calls WHERE machine_id = 'edge' ORDER BY origin, call_id",
  ).all()).toEqual([
    { origin: "backfill", call_id: CALL_H },
    { origin: "live", call_id: CALL_L },
  ]);
  expect(hubDb.prepare(
    "SELECT origin, step_id, call_id FROM tool_steps WHERE machine_id = 'edge' ORDER BY origin, step_id",
  ).all()).toEqual([
    { origin: "backfill", step_id: STEP_H, call_id: CALL_H },
    { origin: "live", step_id: STEP_L, call_id: CALL_L },
  ]);
  expect(hubDb.prepare(
    "SELECT origin, turn_id, session_id FROM turns WHERE machine_id = 'edge' ORDER BY origin, turn_id",
  ).all()).toEqual([
    { origin: "backfill", turn_id: TURN_H, session_id: H },
    { origin: "live", turn_id: TURN_L, session_id: L },
  ]);
  expect(hubDb.prepare("SELECT id, provider, machine_id, machine_label FROM sessions WHERE machine_id = 'edge' ORDER BY id").all())
    .toEqual([
      { id: H, provider: "google", machine_id: "edge", machine_label: "Edge" },
      { id: L, provider: "google", machine_id: "edge", machine_label: "Edge" },
    ]);
  expect(hubDb.prepare("SELECT id, session_id FROM agents WHERE machine_id = 'edge' ORDER BY id").all()).toEqual([
    { id: H, session_id: H },
    { id: L, session_id: L },
  ]);
  const hubPreview = hubDb.prepare(
    "SELECT call_id, preview FROM model_calls WHERE machine_id = 'edge' ORDER BY call_id",
  ).all() as { call_id: string; preview: string | null }[];
  expect(hubPreview).toEqual([
    { call_id: CALL_H, preview: null },
    { call_id: CALL_L, preview: lWire?.preview },
  ]);
  expect(hubDb.prepare(
    "SELECT provider, account_key, window_key, observed_at, source, resets_at FROM quota_samples WHERE machine_id = 'edge'",
  ).all()).toEqual([{
    provider: "google", account_key: "default", window_key: "antigravity:gemini-weekly",
    observed_at: B_MS, source: "file", resets_at: Date.parse(RESET),
  }]);
  expect(hubDb.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = 'g1' OR provider = 'anthropic'").get()).toEqual({ n: 0 });
  expect(hubDb.prepare("SELECT COUNT(*) AS n FROM agents WHERE id = 'g1' OR session_id = 'g1'").get()).toEqual({ n: 0 });
  for (const table of ["model_calls", "tool_steps", "turns"]) {
    expect(hubDb.prepare(
      `SELECT COUNT(*) AS n FROM ${table} WHERE session_id = 'g1' OR provider = 'anthropic'`,
    ).get()).toEqual({ n: 0 });
    expect(hubDb.prepare(`SELECT DISTINCT machine_id FROM ${table}`).all()).toEqual([{ machine_id: "edge" }]);
  }
  expect(collectorDb.open).toBe(true);
}, 120_000);

/** Row hashes and sync sequences for the three record tables. Session replay may move the global counter. */
function recordSnapshot(database: Database.Database) {
  const tables = ["model_calls", "tool_steps", "turns"] as const;
  return Object.fromEntries(tables.map(table => [table, database.prepare(
    `SELECT row_hash, sync_seq FROM ${table} WHERE machine_id = 'edge' ORDER BY row_hash, sync_seq`,
  ).all()]));
}
