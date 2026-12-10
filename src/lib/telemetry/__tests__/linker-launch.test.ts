import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { DbProvider } from "@/types";

const T0 = 1_800_000_000_000;
const NOW = T0 + 60_000;
const A = { started_at: T0, claude_pid: 500, hc_terminal_id: "t1" };
const B = { started_at: T0 + 50_000, claude_pid: 900 };
let db: typeof import("@/lib/db");
let linker: typeof import("@/lib/telemetry/linker");

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "linker-launch-"));
  vi.stubEnv("LLM_DATA_DIR", dir);
  for (const key of ["ANTIGRAVITY_USAGE_DIR", "GROK_SESSIONS_DIR"]) {
    mkdirSync(join(dir, key));
    vi.stubEnv(key, join(dir, key));
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  linker = await import("@/lib/telemetry/linker");
  db = await import("@/lib/db");
});

beforeEach(() => { vi.setSystemTime(NOW); });
afterAll(() => {
  db?.getDb().close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function session(id: string, provider: DbProvider, metadata: string | null = null, machineId = "local") {
  db.createSession({
    id, status: "active", project: "demo", cwd: "/work/demo", entrypoint: "cli",
    started_at: T0, ended_at: null, metadata,
  }, provider, { id: machineId, label: null });
}

function pendingCount() {
  return db.getDb().prepare("SELECT COUNT(*) FROM launch_pending").pluck().get();
}

it("sanitizeLaunch keeps only LaunchInfo keys, bounded strings and integer epoch ms", () => {
  const out = linker.sanitizeLaunch({ started_at: T0, claude_pid: 700, hc_terminal_id: " t9 ", host: "h".repeat(400),
    CLAUDE_CODE_MESSAGING_TOKEN: "SEKRET", claude_ancestor_pid: -3, extra: 1 })!;
  expect(JSON.stringify(out)).not.toContain("SEKRET");
  expect(Object.keys(out).sort()).toEqual(["claude_pid", "hc_terminal_id", "host", "started_at"]);
  expect(out.host!.length).toBe(256);
  expect(out.hc_terminal_id).toBe("t9");
  for (const bad of [{ claude_pid: 1 }, { started_at: T0 + 0.5 }, { started_at: 1_800_000_000 },
    { started_at: -1 }, { started_at: "1" }, { started_at: 1e14 }, "x"]) {
    expect(linker.sanitizeLaunch(bad)).toBeNull();
  }

  const atCut = linker.sanitizeLaunch({ started_at: T0, cwd: "x".repeat(255) + " y" });
  expect(linker.sanitizeLaunch(atCut)).toEqual(atCut);

  // The credential would be too short to match if it were truncated first.
  const prefix = "h".repeat(245) + "/";
  const value = prefix + "sk-" + "x".repeat(25);
  const expected = prefix + "[REDACTED]";
  expect(linker.sanitizeLaunch({ started_at: T0, cwd: value, entrypoint: value, host: value }))
    .toEqual({ started_at: T0, cwd: expected, entrypoint: expected, host: expected });
});

it("the first observation is stored whole; a later one is a resume, never a field merge", () => {
  session("s1", "anthropic", JSON.stringify({ subagent: true }));
  const incoming = { ...A, CLAUDE_CODE_MESSAGING_TOKEN: "SEKRET" };
  expect(linker.recordLaunch("anthropic", "s1", incoming)).toBe("stored");
  expect(linker.recordLaunch("anthropic", "s1", B)).toBe("stored");
  expect(linker.recordLaunch("anthropic", "s1", { started_at: T0, claude_pid: 777 })).toBe("unchanged");
  expect(JSON.parse(db.getSession("s1", "local")!.metadata!)).toEqual({
    subagent: true, launch: A, launch_resumes: [B],
  });
  const earlier = { started_at: T0 - 1 };
  expect(linker.recordLaunch("anthropic", "s1", earlier)).toBe("stored");
  expect(JSON.parse(db.getSession("s1", "local")!.metadata!)).toEqual({
    subagent: true, launch: earlier, launch_resumes: [A, B],
  });
});

it("an unchanged repeat writes nothing", () => {
  session("repeat", "anthropic");
  expect(linker.recordLaunch("anthropic", "repeat", B)).toBe("stored");
  const version = db.getDb().prepare("SELECT updated_at, sync_seq FROM sessions WHERE id = ? AND machine_id = ?");
  const before = version.get("repeat", "local");
  vi.setSystemTime(NOW + 1000);
  expect(linker.recordLaunch("anthropic", "repeat", B)).toBe("unchanged");
  expect(linker.recordLaunch("anthropic", "repeat", { started_at: -1 })).toBe("unchanged");
  expect(version.get("repeat", "local")).toEqual(before);
});

it("two posts before the row exists keep the first as the original", () => {
  expect(linker.recordLaunch("openai", "codex:late", A)).toBe("parked");
  expect(linker.recordLaunch("openai", "codex:late", B)).toBe("parked");
  expect(linker.recordLaunch("openai", "codex:late", { ...A, claude_pid: 777 })).toBe("parked");
  expect(linker.drainPendingLaunches(NOW)).toBe(0);
  session("codex:late", "openai");
  expect(linker.drainPendingLaunches(NOW)).toBe(1);
  expect(linker.launchObservations(db.getSession("codex:late", "local")!.metadata)).toEqual([A, B]);
  expect(linker.drainPendingLaunches(NOW)).toBe(0);
});

it("a provider mismatch is a conflict, on the row and for a parked launch", () => {
  session("s2", "anthropic");
  expect(linker.recordLaunch("openai", "s2", A)).toBe("conflict");
  expect(db.getSession("s2", "local")!.metadata).toBeNull();
  expect(linker.recordLaunch("openai", "x1", A)).toBe("parked");
  expect(linker.recordLaunch("xai", "x1", B)).toBe("conflict");
  session("x1", "xai");
  expect(linker.drainPendingLaunches(NOW)).toBe(0);
  expect(db.getSession("x1", "local")!.metadata).toBeNull();
  expect(pendingCount()).toBe(0);
});

it("only the local row is written when another machine reports the same session id", () => {
  session("dup", "anthropic");
  session("dup", "anthropic", null, "macbook");
  expect(linker.recordLaunch("anthropic", "dup", A)).toBe("stored");
  expect(linker.launchObservations(db.getSession("dup", "local")!.metadata)).toEqual([A]);
  expect(db.getSession("dup", "macbook")!.metadata).toBeNull();
  linker.recordLaunch("anthropic", "dup", B, "macbook");
  expect(db.getSession("dup", "macbook")!.metadata).toBeNull();
});

it("pending launches older than 24 h are dropped", () => {
  expect(linker.recordLaunch("openai", "expired", A)).toBe("parked");
  const day = 24 * 60 * 60 * 1000;
  expect(linker.drainPendingLaunches(NOW + day)).toBe(0);
  expect(pendingCount()).toBe(1);
  const later = NOW + 25 * 60 * 60 * 1000;
  expect(linker.drainPendingLaunches(later)).toBe(0);
  session("expired", "openai");
  expect(linker.drainPendingLaunches(later)).toBe(0);
  expect(db.getSession("expired", "local")!.metadata).toBeNull();
  expect(pendingCount()).toBe(0);
});

it("retains the earliest launch and eight newest resumes on disk and after replay", () => {
  const launches = Array.from({ length: 12 }, (_, i) => ({ started_at: T0 + i }));
  for (const launch of [...launches].reverse()) {
    expect(linker.recordLaunch("google", "bounded", launch)).toBe("parked");
  }
  const expected = [launches[0], ...launches.slice(-8)];
  const parked = db.getDb().prepare("SELECT launches FROM launch_pending WHERE session_id = 'bounded'").pluck().get();
  expect(JSON.parse(parked as string)).toEqual(expected);
  session("bounded", "google", "invalid JSON");
  expect(linker.drainPendingLaunches(NOW)).toBe(1);
  expect(linker.recordLaunch("google", "bounded", launches[2])).toBe("unchanged");
  expect(linker.launchObservations(db.getSession("bounded", "local")!.metadata)).toEqual(expected);
});

it("clearing pending launches prevents subsequent replay", () => {
  expect(linker.recordLaunch("openai", "cleared", A)).toBe("parked");
  linker.clearPendingLaunches();
  expect(pendingCount()).toBe(0);
  session("cleared", "openai");
  expect(linker.drainPendingLaunches(NOW)).toBe(0);
  expect(db.getSession("cleared", "local")!.metadata).toBeNull();
});
