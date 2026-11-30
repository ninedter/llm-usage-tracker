import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSnapshots, fitSnapshot, SnapshotTracker, mergeActivityRows, mergeSessionSources } from "../snapshots";
import { SNAPSHOT_MAX_BYTES } from "../types";
import { emptySessionSource } from "@/lib/analytics/session-types";
import { emptyActivityRow } from "@/lib/analytics/provider-activity";
import { writeGrokSessionSourceFixture } from "@/lib/__tests__/fixtures/grok-session-source-fixture";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sync-snapshots-"));
  mkdirSync(join(root, "grok"));
  mkdirSync(join(root, "antigravity"));
  process.env.GROK_SESSIONS_DIR = join(root, "grok");
  process.env.ANTIGRAVITY_USAGE_DIR = join(root, "antigravity");
  process.env.GROK_BOT_CACHE_DIR = join(root, "grok-cache");
});
afterEach(() => {
  delete process.env.GROK_SESSIONS_DIR;
  delete process.env.ANTIGRAVITY_USAGE_DIR;
  delete process.env.GROK_BOT_CACHE_DIR;
  rmSync(root, { recursive: true, force: true });
});

it("ships raw-shaped Grok quota and sanitized Antigravity usage, omitting absent sources", () => {
  rmSync(join(root, "grok"), { recursive: true });
  expect(buildSnapshots(1).snapshots).toEqual([]);
  mkdirSync(join(root, "grok-cache"));
  // The cache filename uses lower-case unpadded RFC4648 base32.
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0, value = 0, encoded = "";
  for (const byte of Buffer.from("account.weekly-usage.cache")) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { bits -= 5; encoded += alphabet[(value >> bits) & 31]; value &= (1 << bits) - 1; }
  }
  if (bits) encoded += alphabet[(value << (5 - bits)) & 31];
  writeFileSync(join(root, "grok-cache", `${encoded}.blob`), JSON.stringify({ value: { kind: "present", reading: {
    readAtMs: 1_000, usage: { percentUsed: 4.8, nextResetMs: 9_000, secret: "DROP" }, secret: "DROP",
  } }, secret: "DROP" }));
  writeFileSync(join(root, "antigravity", "quota.json"), JSON.stringify({ observedAt: "2026-11-30T00:00:00Z", source: "cli-statusline", quotas: [], email: "DROP" }));
  const snapshots = buildSnapshots(2).snapshots;
  expect(snapshots.map(s => s.kind)).toEqual(["grok_usage", "antigravity_usage"]);
  expect(JSON.stringify(snapshots)).not.toContain("DROP");
  expect(snapshots[0].payload).toMatchObject({ value: { reading: { usage: { percentUsed: 4.8 } } } });
  expect(snapshots[1].payload).toMatchObject({ quota: { source: "Antigravity account" } });
});

it("buildSnapshots omits a missing source and sends an available empty Grok store", () => {
  rmSync(join(root, "grok"), { recursive: true });
  expect(buildSnapshots(123)).toEqual({ snapshots: [], warnings: [] });
  mkdirSync(join(root, "grok"));
  expect(buildSnapshots(124)).toEqual({ snapshots: [{ kind: "grok_sessions", generated_at: 124, payload: [] }], warnings: [] });
});

it("buildSnapshots ships sanitized Grok inputs and the available Antigravity reader", () => {
  writeGrokSessionSourceFixture(join(root, "grok"), (day, hour) => new Date(2026, 10, day, hour).getTime());
  writeFileSync(join(root, "antigravity", "invocations.json"), JSON.stringify({ version: 1, calls: [] }));
  const { snapshots } = buildSnapshots(123);
  expect(snapshots.map(snapshot => snapshot.kind)).toEqual(["grok_sessions", "antigravity"]);
  expect(snapshots.every(snapshot => snapshot.generated_at === 123)).toBe(true);
  expect(snapshots[0].payload).toEqual(expect.arrayContaining([expect.objectContaining({ machine: "local", key: expect.any(String) })]));
  expect(snapshots[1].payload).toEqual({ analytics: null, invocations: [] });
  expect(JSON.stringify(snapshots)).not.toContain("SECRET SUMMARY");
  expect(JSON.stringify(snapshots)).not.toContain("SECRET-SESSION-ID");
});

it("SnapshotTracker sends on change or after an hour", () => {
  const tracker = new SnapshotTracker();
  const same = { kind: "grok_sessions" as const, generated_at: 1, payload: [{ machine: "local" }] };
  expect(tracker.due(same, 0)).toBe(true);
  tracker.acked(same, 0);
  expect(tracker.due({ ...same, generated_at: 2 }, 3_599_999)).toBe(false);
  expect(tracker.due(same, 3_600_000)).toBe(true);
  expect(tracker.due({ ...same, payload: [] }, 1)).toBe(true);
});

it("sends a non-empty-to-empty Grok transition", () => {
  writeGrokSessionSourceFixture(join(root, "grok"), (day, hour) => new Date(2026, 10, day, hour).getTime());
  const tracker = new SnapshotTracker();
  const initial = buildSnapshots(1).snapshots[0];
  tracker.acked(initial, 1);
  rmSync(join(root, "grok"), { recursive: true });
  mkdirSync(join(root, "grok"));
  const cleared = buildSnapshots(2).snapshots[0];
  expect(cleared.payload).toEqual([]);
  expect(tracker.due(cleared, 2)).toBe(true);
});

it("accepts an exact 4 MiB payload and warns when it is one byte over", () => {
  const exact = "x".repeat(SNAPSHOT_MAX_BYTES - 2);
  expect(fitSnapshot("grok_sessions", exact, 1).snapshot?.payload).toBe(exact);
  expect(fitSnapshot("grok_sessions", exact + "x", 1)).toEqual({ snapshot: null, warning: "grok_sessions snapshot exceeds 4 MiB" });
});

it("reports an unreadable source", () => {
  writeFileSync(join(root, "antigravity", "analytics.json"), "{invalid");
  expect(buildSnapshots(123).warnings).toContain("antigravity analytics snapshot is unreadable");
});

it("merges session keys and nullable numeric metrics", () => {
  const a = emptySessionSource("antigravity");
  const b = emptySessionSource("antigravity");
  a.activity = { ...emptyActivityRow(), inputTokens: 10 };
  b.activity = { ...emptyActivityRow(), inputTokens: 20, outputTokens: 5 };
  a.days = [{ date: "2026-11-29", input: 10, output: null, sessions: null }];
  b.days = [{ date: "2026-11-29", input: 20, output: 5, sessions: null }];
  a.models = [{ model: "gemini", input: 10, output: null, calls: 1, medianMs: null, p95Ms: null }];
  b.models = [{ model: "gemini", input: 20, output: 5, calls: 2, medianMs: null, p95Ms: null }];
  a.records = [{ key: "a", at: 1, kind: "model_call", label: "gemini", input: null, output: null, durationMs: null, tools: null, status: null }];
  b.records = [{ key: "b", at: 2, kind: "model_call", label: "gemini", input: null, output: null, durationMs: null, tools: null, status: null }];
  a.recordCount = b.recordCount = 1;
  const merged = mergeSessionSources(a, b);
  expect(merged.activity.inputTokens).toBe(30);
  expect(merged.activity.outputTokens).toBe(5);
  expect(merged.days).toEqual([{ date: "2026-11-29", input: 30, output: 5, sessions: null }]);
  expect(merged.models).toEqual([{ model: "gemini", input: 30, output: 5, calls: 3, medianMs: null, p95Ms: null }]);
  expect(merged.recordCount).toBe(2);
  expect(merged.records.map(r => r.key)).toEqual(["a", "b"]);
  expect(mergeActivityRows(emptyActivityRow(), emptyActivityRow())).toEqual(emptyActivityRow());
});

it("does not add non-additive medians, percent or averages", () => {
  const first = emptySessionSource("antigravity");
  const second = emptySessionSource("antigravity");
  first.activity = { ...emptyActivityRow(), toolSuccessPercent: 50, avgSessionMs: 100 };
  second.activity = { ...emptyActivityRow(), toolSuccessPercent: 75, avgSessionMs: 100 };
  first.models = [{ model: "gemini", input: 1, output: 0, calls: 1, medianMs: 100, p95Ms: 100 }];
  second.models = [{ model: "gemini", input: 1, output: 0, calls: 1, medianMs: 100, p95Ms: 100 }];
  first.tools = [{ name: "read", calls: 1, success: 1, failed: 0, averageMs: 100 }];
  second.tools = [{ name: "read", calls: 1, success: 1, failed: 0, averageMs: 100 }];
  const merged = mergeSessionSources(first, second);
  expect(merged.models[0]).toMatchObject({ calls: 2, medianMs: null, p95Ms: null });
  expect(merged.tools[0]).toMatchObject({ calls: 2, averageMs: null });
  expect(merged.activity).toMatchObject({ toolSuccessPercent: null, avgSessionMs: null });
  const third = mergeSessionSources(merged, second);
  expect(third.models[0].medianMs).toBeNull();
  expect(third.tools[0].averageMs).toBeNull();
  expect(third.activity.avgSessionMs).toBeNull();

  const measuredA = emptySessionSource("grok");
  const measuredB = emptySessionSource("grok");
  measuredA.activity.toolSuccessPercent = 50;
  measuredA.outcomes = { successful: 1, total: 2 };
  measuredB.activity.toolSuccessPercent = 75;
  measuredB.outcomes = { successful: 3, total: 4 };
  const recomputed = mergeSessionSources(measuredA, measuredB);
  expect(recomputed.activity.toolSuccessPercent).toBeCloseTo(100 * 4 / 6);
  const unmeasured = emptySessionSource("grok");
  unmeasured.activity.toolSuccessPercent = 50;
  expect(mergeSessionSources(recomputed, unmeasured).activity.toolSuccessPercent).toBeNull();
});
