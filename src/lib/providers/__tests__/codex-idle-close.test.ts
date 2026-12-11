import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Synthetic rollouts only. When the last owned record of a Codex session
// produces no event, the idle close must still publish a newer session
// version, so the hub's `excluded.updated_at >= sessions.updated_at` guard
// applies the completion instead of dropping it.
const now = Date.parse("2026-12-10T12:00:00Z");
vi.mock("@/lib/providers/openai-client", () => ({
  OpenAIClient: { readCodexAuth: () => ({ accountId: "account", accessToken: "synthetic" }) },
}));
vi.mock("@/lib/ws", () => ({ broadcastEvent: vi.fn() }));

let root: string;
let hub: typeof import("@/lib/db");
let applySyncBatch: typeof import("@/lib/sync/apply").applySyncBatch;
let collector: typeof import("@/lib/db");
let ingest: typeof import("@/lib/providers/codex-ingest");
let outbox: typeof import("@/lib/sync/outbox");

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "codex-idle-close-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  // The hub keeps its own open connection and module graph.
  vi.stubEnv("LLM_DATA_DIR", join(root, "hub"));
  vi.resetModules();
  hub = await import("@/lib/db");
  hub.getDb();
  ({ applySyncBatch } = await import("@/lib/sync/apply"));
  // A separate module graph backed by a fresh collector database.
  vi.stubEnv("LLM_DATA_DIR", join(root, "collector"));
  vi.resetModules();
  collector = await import("@/lib/db");
  ingest = await import("@/lib/providers/codex-ingest");
  outbox = await import("@/lib/sync/outbox");
});

afterEach(() => {
  collector.getDb().close();
  hub.getDb().close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const at = (ms: number) => new Date(ms).toISOString();
const line = (type: string, payload: object, ms: number) =>
  JSON.stringify({ type, payload, ordinal: 10, timestamp: at(ms) }) + "\n";
const machine = { id: "edge" };
const ship = () => {
  const page = outbox.readOutboxPage(500);
  outbox.commitOutboxPage(page);
  return applySyncBatch(machine, { ...page.batch, machine_id: machine.id });
};
const collectorSession = () => collector.getDb().prepare(
  "SELECT status, ended_at, updated_at FROM sessions WHERE id = 'codex:c'").get() as
  { status: string; ended_at: number | null; updated_at: number };
const hubSession = () => hub.getDb().prepare(
  "SELECT status, ended_at, updated_at FROM sessions WHERE machine_id = ? AND id = 'codex:c'").get(machine.id) as
  { status: string; ended_at: number | null; updated_at: number } | undefined;

it("closes an idle session whose last record has no event with a newer version the hub applies", () => {
  const file = join(root, "rollout.jsonl");
  const lastEvent = now + 10;
  const lastRecord = now + 500;
  // The turn yields events up to `lastEvent`; the trailing turn_context yields none.
  writeFileSync(file, line("session_meta", { id: "c", cwd: "/synthetic/project" }, now) +
    line("event_msg", { type: "task_started", turn_id: "t" }, now) +
    line("event_msg", { type: "task_complete", turn_id: "t" }, lastEvent) +
    line("turn_context", { turn_id: "t2", model: "model" }, lastRecord));
  ingest.ingestRolloutFile(file, undefined, { root, origin: "live", nowMs: lastRecord });
  const before = collectorSession();
  expect(before).toMatchObject({ status: "active", ended_at: null, updated_at: lastRecord });
  expect(collector.getDb().prepare("SELECT MAX(timestamp) FROM agent_events WHERE session_id = 'codex:c'").pluck().get())
    .toBe(lastEvent);
  expect(ship().rejected).toEqual([]);
  expect(hubSession()).toMatchObject({ status: "active", updated_at: lastRecord });

  expect(ingest.closeIdleCodexSessions(lastRecord + ingest.LIVE_WINDOW_MS + 1)).toBe(1);
  const after = collectorSession();
  expect(after.status).toBe("completed");
  expect(after.ended_at).toBe(lastEvent);
  expect(after.updated_at).toBeGreaterThan(before.updated_at);

  const applied = ship();
  expect(applied.rejected).toEqual([]);
  expect(hubSession()).toEqual(after);
});
