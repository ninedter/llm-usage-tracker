import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readAntigravityUsage } from "../antigravity-client";

const directories: string[] = [];
function fixture(files: Record<string, unknown>): string {
  const directory = mkdtempSync(join(tmpdir(), "antigravity-usage-"));
  directories.push(directory);
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", directory);
  for (const [name, value] of Object.entries(files)) writeFileSync(join(directory, name), JSON.stringify(value));
  return directory;
}
afterEach(() => {
  vi.unstubAllEnvs();
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

describe("readAntigravityUsage", () => {
  it("reads bounded aggregate snapshots without exposing source fields", () => {
    fixture({
      "history.json": { conversations: 34, steps: 200, lastActivity: "2026-11-29T00:00:00Z", observedAt: "2026-11-29T01:00:00Z", privateId: "no" },
      "session.json": { model: "Gemini", inputTokens: 10, outputTokens: 2, contextPercent: 4, quotas: [{ name: "weekly", remainingPercent: 70, remainingAmount: null, resetTime: null, disabled: false }], observedAt: "2026-11-29T01:00:00Z" },
    });
    expect(readAntigravityUsage()).toEqual({
      history: { conversations: 34, steps: 200, lastActivity: "2026-11-29T00:00:00Z", observedAt: "2026-11-29T01:00:00Z" },
      session: { model: "Gemini", inputTokens: 10, outputTokens: 2, contextPercent: 4, quotas: [{ name: "weekly", remainingPercent: 70, remainingAmount: null, resetTime: null, disabled: false }], observedAt: "2026-11-29T01:00:00Z" },
      warnings: [],
    });
  });
  it("returns null when neither snapshot exists", () => {
    fixture({});
    expect(readAntigravityUsage()).toBeNull();
  });
  it("reads account-only quota, preserves zero, and drops all unrelated fields", () => {
    const bucket = { name: "gemini-5h", remainingPercent: 0, remainingAmount: null, resetTime: null, disabled: false };
    const observedAt = "2026-11-29T01:00:00Z";
    fixture({ "quota.json": { observedAt, source: "cli-statusline", quotas: [{ ...bucket, account: "secret" }], email: "secret" } });
    const result = readAntigravityUsage();
    expect(result?.quota).toMatchObject({ observedAt, quotas: [bucket] });
    expect(result?.session).toBeNull();
    expect(JSON.stringify(result)).not.toContain("secret");
  });
  it("isolates invalid quota fractions from a valid conversation history", () => {
    fixture({
      "history.json": { conversations: 9, steps: 30, lastActivity: null, observedAt: "2026-11-29T01:00:00Z" },
      "quota.json": { source: "cli-statusline", observedAt: "2026-11-29T01:00:00Z", quotas: [{ name: "pool", remainingPercent: -1, remainingAmount: null, resetTime: null, disabled: false }] },
    });
    const result = readAntigravityUsage();
    expect(result?.history?.conversations).toBe(9);
    expect(result?.quota).toBeUndefined();
    expect(result?.warnings.join(" ")).toContain("quota snapshot is invalid");
  });
  it("rejects malformed data with a sanitized error", () => {
    fixture({ "history.json": { conversations: -1 } });
    expect(() => readAntigravityUsage()).toThrow("Antigravity history snapshot is invalid");
  });
  it("keeps a valid snapshot when the other one is malformed", () => {
    fixture({
      "history.json": { conversations: 36, steps: 19996, lastActivity: null, observedAt: "2026-11-29T01:00:00Z" },
      "session.json": { quotas: "nope", observedAt: "2026-11-29T01:00:00Z" },
    });
    const result = readAntigravityUsage();
    expect(result?.history?.conversations).toBe(36);
    expect(result?.session).toBeNull();
    expect(result?.warnings).toEqual(["Antigravity session snapshot is invalid; it was ignored"]);
  });
  it("maps collector warning codes to fixed text and drops legacy free text", () => {
    fixture({
      "history.json": {
        conversations: 1, steps: 2, lastActivity: null, observedAt: "2026-11-29T01:00:00Z",
        warnings: ["source_unreadable:ide", "Could not read /Users/someone/.gemini history"],
        surfaces: [{ surface: "app", state: "ok", conversations: 1, steps: 2, path: "/Users/someone" }],
      },
    });
    const result = readAntigravityUsage();
    expect(result?.warnings).toEqual([
      "Antigravity CLI session snapshot is unavailable",
      "The Antigravity IDE conversation history could not be read, so its counts are left out.",
    ]);
    expect(JSON.stringify(result)).not.toContain("/Users/someone");
    expect(result?.history?.surfaces).toEqual([{ surface: "app", state: "ok", conversations: 1, steps: 2 }]);
  });
  it("retains totals when the optional conversation breakdown is malformed", () => {
    fixture({ "history.json": { conversations: 1, steps: 2, lastActivity: null, observedAt: "2026-11-29T01:00:00Z", surfaces: [{ surface: "unknown" }] } });
    const result = readAntigravityUsage();
    expect(result?.history?.conversations).toBe(1);
    expect(result?.history?.surfaces).toBeUndefined();
  });
  it("applies the bounded regular-file read to both published snapshots", () => {
    const directory = fixture({ "session.json": { quotas: [], observedAt: "2026-11-29T01:00:00Z" } });
    execFileSync("mkfifo", [join(directory, "history.json")]);
    const result = readAntigravityUsage();
    expect(result?.session?.quotas).toEqual([]);
    expect(result?.warnings).toEqual(["Antigravity history snapshot is unreadable; it was ignored"]);
    writeFileSync(join(directory, "session.json"), " ".repeat(200 * 1024));
    expect(() => readAntigravityUsage()).toThrow("Antigravity history snapshot is unreadable");
  });
  it("treats a non-object JSON document as unreadable rather than missing", () => {
    fixture({ "history.json": [1, 2, 3] });
    expect(() => readAntigravityUsage()).toThrow("Antigravity history snapshot is unreadable");
  });
});
