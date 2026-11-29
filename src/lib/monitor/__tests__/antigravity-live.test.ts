import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readAntigravityLive } from "../antigravity-live";

const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;
const ID = (n: number) => n.toString(16).padStart(16, "0");

const directories: string[] = [];
function usageDir(files: Record<string, unknown> = {}): string {
  const directory = mkdtempSync(join(tmpdir(), "ag live "));
  directories.push(directory);
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", directory);
  for (const [name, value] of Object.entries(files)) writeFileSync(join(directory, name), typeof value === "string" ? value : JSON.stringify(value));
  return directory;
}
afterEach(() => {
  vi.unstubAllEnvs();
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

const live = (active: unknown[], recent: unknown[]) => ({ version: 1, updatedAt: iso(NOW), activeTtlMs: 15 * MIN, active, recent });

describe("readAntigravityLive", () => {
  it("is missing before the hook has written anything", () => {
    usageDir();
    expect(readAntigravityLive(NOW)).toEqual({ state: "missing", calls: [] });
  });

  it("reports unmatched in-flight starts and recent completions, never a matched start as pending", () => {
    usageDir({
      "live.json": live(
        [
          { id: ID(1), session: "a".repeat(16), model: "gemini-3-pro", startedAt: iso(NOW - 7 * MIN), expiresAt: iso(NOW + 8 * MIN) },   // long call, still in flight
          { id: ID(2), session: "a".repeat(16), model: "gemini-3-pro", startedAt: iso(NOW - 20 * MIN), expiresAt: iso(NOW - 5 * MIN) },  // expired orphan
          { id: ID(9), session: "a".repeat(16), model: "gemini-3-pro", startedAt: iso(NOW - 40 * MIN), expiresAt: iso(NOW + 40 * MIN) }, // malformed long expiry
        ],
        [
          { id: ID(3), session: "b".repeat(16), model: "gemini-3-flash", startedAt: iso(NOW - 2 * MIN - 5_000), completedAt: iso(NOW - 2 * MIN) },
          { id: ID(4), session: "b".repeat(16), model: "gemini-3-flash", startedAt: iso(NOW - 9 * MIN), completedAt: iso(NOW - 8 * MIN) },   // outside 5 min
          { id: ID(5), session: null, model: "gemini-3-flash", startedAt: iso(NOW - 6 * MIN), completedAt: iso(NOW - MIN) },                 // started before window
        ],
      ),
    });
    expect(readAntigravityLive(NOW)).toEqual({
      state: "ready",
      calls: [
        { id: `antigravity:s:${ID(1)}`, sessionId: `antigravity:${"a".repeat(16)}`, model: "gemini-3-pro", kind: "started", at: NOW - 7 * MIN, startedAt: NOW - 7 * MIN },
        { id: `antigravity:c:${ID(3)}`, sessionId: `antigravity:${"b".repeat(16)}`, model: "gemini-3-flash", kind: "completed", at: NOW - 2 * MIN, startedAt: NOW - 2 * MIN - 5_000 },
        { id: `antigravity:c:${ID(5)}`, sessionId: "antigravity:unattributed", model: "gemini-3-flash", kind: "completed", at: NOW - MIN, startedAt: NOW - 6 * MIN },
      ],
    });
  });

  it("skips malformed entries, sanitizes fields and ignores future-dated events", () => {
    usageDir({
      "live.json": live(
        [{ id: "not-hex", startedAt: iso(NOW - MIN), expiresAt: iso(NOW + MIN) }, "junk", { id: ID(9), startedAt: iso(NOW + 10 * MIN), expiresAt: iso(NOW + 20 * MIN) }],
        [{ id: ID(7), session: "0449a9f0-4a60-4f7c-950c-a92423e0d17d", model: "/Users/someone/secret", startedAt: iso(NOW - MIN), completedAt: iso(NOW - 30_000), prompt: "secret prompt" },
          { id: ID(8), startedAt: iso(NOW - MIN), completedAt: iso(NOW - 2 * MIN) }],
      ),
    });
    const result = readAntigravityLive(NOW);
    expect(result.state).toBe("ready");
    expect(result.calls.map((c) => c.id)).toEqual([`antigravity:c:${ID(7)}`]);
    expect(result.calls.every((c) => c.model === null && c.sessionId === "antigravity:unattributed")).toBe(true);
    const text = JSON.stringify(result);
    for (const secret of ["0449a9f0", "/Users/someone", "secret prompt"]) expect(text).not.toContain(secret);
  });

  it("falls back to completed-only invocations.json without inferring anything in flight", () => {
    usageDir({ "invocations.json": { version: 1, calls: [
      { model: "gemini-3-pro", completedAt: iso(NOW - MIN), durationMs: 1500 },
      { model: "gemini-3-pro", completedAt: iso(NOW - 30 * MIN), durationMs: 900 },
    ] } });
    const first = readAntigravityLive(NOW);
    expect(first.state).toBe("ready");
    expect(first.calls.map((c) => [c.kind, c.at, c.startedAt, c.sessionId])).toEqual([
      ["completed", NOW - MIN, NOW - MIN - 1500, "antigravity:unattributed"],
    ]);
    expect(readAntigravityLive(NOW + 10_000).calls.map((c) => c.id)).toEqual(first.calls.map((c) => c.id));
  });

  it("reports error for corrupt, wrong-version, oversized or non-regular files", () => {
    for (const content of ["{not json", JSON.stringify({ version: 2, active: [], recent: [] }), JSON.stringify({ version: 1, active: "x", recent: [] }), " ".repeat(300 * 1024)]) {
      usageDir({ "live.json": content });
      expect(readAntigravityLive(NOW)).toEqual({ state: "error", calls: [] });
    }
    const directory = usageDir();
    mkdirSync(join(directory, "live.json"));
    expect(readAntigravityLive(NOW)).toEqual({ state: "error", calls: [] });
  });

  const python = spawnSync("python3", ["--version"]).status === 0 ? "python3" : null;
  it.skipIf(!python)("reads what the real hook writes for a documented Pre/PostInvocation pair", () => {
    const usage = usageDir();
    const state = join(directories[directories.length - 1], "..", `ag-state-${process.pid}-${Date.now()}`);
    directories.push(state);
    const script = join(__dirname, "../../../../hooks/antigravity-invocation.py");
    const fixture = readFileSync(join(__dirname, "../../../../hooks/tests/fixtures/antigravity-invocation.json"), "utf8");
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: usage, ANTIGRAVITY_USAGE_DIR: usage, ANTIGRAVITY_STATE_DIR: state };
    const run = (event: string) => execFileSync(python!, ["-I", "-S", script, event], { input: fixture, env }).toString();

    expect(run("pre")).toBe("{}\n");
    const inFlight = readAntigravityLive(Date.now());
    expect(inFlight.state).toBe("ready");
    expect(inFlight.calls.map((c) => c.kind)).toEqual(["started"]);

    expect(run("post")).toBe("{}\n");
    const done = readAntigravityLive(Date.now());
    expect(done.calls.map((c) => c.kind)).toEqual(["completed"]);               // the matched start is no longer pending
    expect(done.calls[0].id).toBe(inFlight.calls[0].id.replace(":s:", ":c:"));  // its completion pairs with the start
    expect(done.calls[0].sessionId).toBe(inFlight.calls[0].sessionId);
    expect(done.calls[0].startedAt).toBe(inFlight.calls[0].startedAt);
    expect(done.calls[0].sessionId).toMatch(/^antigravity:[0-9a-f]{16}$/);
    const conversationId = JSON.parse(fixture).conversationId as string;
    expect(JSON.stringify(done)).not.toContain(conversationId);
    expect(readFileSync(join(usage, "live.json"), "utf8")).not.toContain(conversationId);
  });
});
