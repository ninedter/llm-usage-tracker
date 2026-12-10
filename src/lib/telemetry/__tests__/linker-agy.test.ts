import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const T0 = 1_800_000_000_000;
const NOW = T0 + 60_000;
const LAUNCH_CAP = 256 * 1024;
const AGY = "agy:0123456789abcdef";

let root: string;
let db: typeof import("@/lib/db");
let linker: typeof import("@/lib/telemetry/linker");

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "linker-agy-"));
  vi.stubEnv("LLM_DATA_DIR", root);
  mkdirSync(join(root, "grok"));
  mkdirSync(join(root, "agy"));
  vi.stubEnv("GROK_SESSIONS_DIR", join(root, "grok"));
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", join(root, "agy"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  db = await import("@/lib/db");
  linker = await import("@/lib/telemetry/linker");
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

function usageDir(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", dir);
  return dir;
}

function googleSession(id: string) {
  db.createSession({
    id, status: "active", project: "fixture", cwd: "/fixture", entrypoint: "cli",
    started_at: T0, ended_at: null, metadata: null,
  }, "google");
}

function mainAgent(id: string, startedAt = T0) {
  db.createAgent({
    id, session_id: id, type: "main", parent_agent_id: null, subagent_type: null,
    description: "", status: "idle", current_tool: null, started_at: startedAt, ended_at: null, metadata: null,
  });
}

// Ruling F2: the parent's updated_at is applied with SQL after recordLaunch, not by the launch write.
function seedParent(id: string) {
  db.createSession({
    id, status: "active", project: "fixture", cwd: "/fixture", entrypoint: "cli",
    started_at: T0, ended_at: null, metadata: null,
  }, "anthropic");
  mainAgent(id);
  linker.recordLaunch("anthropic", id, { started_at: T0 });
  db.getDb().prepare("UPDATE sessions SET updated_at = ? WHERE machine_id = 'local' AND id = ?").run(NOW, id);
}

function rawPendingRows(): unknown[] {
  const present = db.getDb().prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'launch_pending'",
  ).get();
  if (!present) return [];
  return db.getDb().prepare(
    "SELECT machine_id, session_id, provider, launches FROM launch_pending ORDER BY session_id",
  ).all();
}

function writeLaunches(dir: string, sessions: Record<string, unknown>) {
  writeFileSync(join(dir, "launches.json"), JSON.stringify({ version: 1, sessions }));
}

it("records launches for agy sessions that exist, skips the rest, ignores bad keys", () => {
  const dir = usageDir("exist");
  writeFileSync(join(dir, "launches.json"), JSON.stringify({ version: 1, sessions: {
    "0123456789abcdef": { started_at: T0, claude_code_session_id: "orch-1" },
    "not-hex": { started_at: T0 },
    "fedcba9876543210": { started_at: T0 },
  } }));
  googleSession(AGY);
  linker.runLinker(NOW);
  expect(JSON.parse(db.getSession(AGY, "local")!.metadata!).launch.claude_code_session_id).toBe("orch-1");
  expect(db.getSession("agy:fedcba9876543210", "local")).toBeFalsy(); // getSession returns null for a missing row
  expect(rawPendingRows()).toEqual([]);
});

it("an unchanged tick leaves the session's sync_seq and updated_at where they were", () => {
  const dir = usageDir("same");
  writeLaunches(dir, { "0123456789abcdef": { started_at: T0, claude_code_session_id: "orch-1" } });
  googleSession(AGY);
  linker.runLinker(NOW);
  expect(JSON.parse(db.getSession(AGY, "local")!.metadata!).launch.claude_code_session_id).toBe("orch-1");
  const version = db.getDb().prepare("SELECT updated_at, sync_seq FROM sessions WHERE id = ? AND machine_id = ?");
  const before = version.get(AGY, "local");
  vi.setSystemTime(NOW + 1_000);
  linker.runLinker(NOW + 1_000);
  expect(version.get(AGY, "local")).toEqual(before);
});

it("a missing, malformed or oversized launches.json is ignored", () => {
  const dir = usageDir("bad");
  googleSession(AGY);

  linker.runLinker(NOW);
  expect(db.getSession(AGY, "local")!.metadata).toBeNull();

  writeFileSync(join(dir, "launches.json"), "{");
  linker.runLinker(NOW);
  expect(db.getSession(AGY, "local")!.metadata).toBeNull();

  // Well-formed but not version 1: the entry would record if the version were accepted.
  writeFileSync(join(dir, "launches.json"), JSON.stringify({
    version: 2,
    sessions: { "0123456789abcdef": { started_at: T0, claude_code_session_id: "orch-1" } },
  }));
  linker.runLinker(NOW);
  expect(db.getSession(AGY, "local")!.metadata).toBeNull();

  // Valid payload, over the 256 KiB cap. A reader that parsed it would store the launch.
  writeFileSync(join(dir, "launches.json"), JSON.stringify({
    version: 1,
    sessions: {
      "0123456789abcdef": { started_at: T0, claude_code_session_id: "orch-1", cwd: "p".repeat(LAUNCH_CAP) },
    },
  }));
  linker.runLinker(NOW);
  expect(db.getSession(AGY, "local")!.metadata).toBeNull();
  expect(rawPendingRows()).toEqual([]);
});

it("the agy child resolves through the inherited session id to exact at session level", () => {
  const dir = usageDir("link");
  writeLaunches(dir, { "0123456789abcdef": { started_at: T0, claude_code_session_id: "orch-1" } });
  seedParent("orch-1");
  googleSession(AGY);
  mainAgent(AGY);
  expect(linker.runLinker(NOW)).toBe(1);
  const child = db.getAgent(AGY, "local");
  expect(child?.link_parent_session_id).toBe("orch-1");
  expect(child?.link_quality).toBe("exact");
  expect(child?.launch_method).toBe("exec_child");
  expect(child?.link_parent_agent_id).toBeNull();
});
