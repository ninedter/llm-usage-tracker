import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
let db: typeof import("@/lib/db");
let grok: typeof import("@/app/api/usage/grok/route");
let antigravity: typeof import("@/app/api/usage/antigravity/route");
let analytics: typeof import("@/app/api/usage/antigravity/analytics/route");
let invocations: typeof import("@/app/api/usage/antigravity/invocations/route");
const machine = { id: "macbook", label: "MacBook" };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "remote-usage-routes-"));
  process.env.LLM_DATA_DIR = join(dir, "db");
  process.env.GROK_BOT_CACHE_DIR = join(dir, "missing-grok");
  process.env.ANTIGRAVITY_USAGE_DIR = join(dir, "antigravity");
  mkdirSync(process.env.ANTIGRAVITY_USAGE_DIR);
  vi.resetModules();
  db = await import("@/lib/db");
  grok = await import("@/app/api/usage/grok/route");
  antigravity = await import("@/app/api/usage/antigravity/route");
  analytics = await import("@/app/api/usage/antigravity/analytics/route");
  invocations = await import("@/app/api/usage/antigravity/invocations/route");
});
afterAll(() => {
  db.getDb().close();
  delete process.env.LLM_DATA_DIR;
  delete process.env.GROK_BOT_CACHE_DIR;
  delete process.env.ANTIGRAVITY_USAGE_DIR;
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  db.getDb().prepare("DELETE FROM machine_snapshots").run();
  rmSync(join(dir, "antigravity"), { recursive: true, force: true });
  mkdirSync(join(dir, "antigravity"));
});
const save = (kind: "grok_usage" | "antigravity_usage" | "antigravity", payload: unknown) =>
  db.upsertMachineSnapshot(machine, kind, 1, JSON.stringify(payload));

it("keeps missing-source responses when neither local nor remote readings exist", async () => {
  expect((await (await grok.GET()).json()).error.code).toBe("MISSING_CREDENTIALS");
  expect((await (await antigravity.GET()).json()).error.code).toBe("MISSING_SOURCE");
  expect((await (await analytics.GET()).json()).error.code).toBe("MISSING_SOURCE");
  expect((await (await invocations.GET()).json()).error.code).toBe("MISSING_SOURCE");
});

it("serves remote Grok and Antigravity readings on a hub without local sources", async () => {
  save("grok_usage", { value: { kind: "present", reading: { readAtMs: Date.now(), usage: { percentUsed: 4.8, nextResetMs: Date.now() + 86_400_000 } } } });
  save("antigravity_usage", { history: null, session: null, quota: { observedAt: "2026-11-30T02:00:00Z", source: "Antigravity account", quotas: [] }, warnings: [] });
  expect((await (await grok.GET()).json()).data).toMatchObject({ weekly: { percentage: 4.8 }, source: { machineId: "macbook", label: "MacBook" } });
  expect((await (await antigravity.GET()).json()).data).toMatchObject({ quota: { observedAt: "2026-11-30T02:00:00Z" }, source: { machineId: "macbook", label: "MacBook" } });
});

it("uses a local fresh quota with remote history and session, omitting local missing warnings", async () => {
  writeFileSync(join(dir, "antigravity", "quota.json"), JSON.stringify({ observedAt: "2026-11-30T03:00:00Z", source: "cli-statusline", quotas: [] }));
  save("antigravity_usage", {
    quota: { observedAt: "2026-11-30T01:00:00Z", source: "Antigravity account", quotas: [] },
    history: { conversations: 1, steps: 2, lastActivity: null, observedAt: "2026-11-30T02:00:00Z" },
    session: { model: "gemini", inputTokens: 1, outputTokens: 2, contextPercent: 3, quotas: [], observedAt: "2026-11-30T02:30:00Z" },
    warnings: [],
  });
  const data = (await (await antigravity.GET()).json()).data;
  expect(data.quota.observedAt).toBe("2026-11-30T03:00:00Z");
  expect(data.history.conversations).toBe(1);
  expect(data.session.model).toBe("gemini");
  expect(data.source).toEqual({ machineId: "macbook", label: "MacBook" });
  expect(data.warnings).not.toContain("Antigravity history snapshot is unavailable");
});

it("serves remote analytics and sorted invocations through the endpoints", async () => {
  save("antigravity", {
    analytics: { schemaVersion: 1, generatedAt: "2026-11-30T02:00:00Z", dayBoundary: "host-local", history: null, cli: null, warnings: [] },
    invocations: [
      { model: "gemini", completedAt: "2026-11-30T01:00:00Z", durationMs: 10 },
      { model: "gemini", completedAt: "2026-11-30T03:00:00Z", durationMs: 30 },
    ],
  });
  writeFileSync(join(dir, "antigravity", "invocations.json"), JSON.stringify({ version: 1, calls: [{ model: "gemini", completedAt: "2026-11-30T02:00:00Z", durationMs: 20 }] }));
  expect((await (await analytics.GET()).json()).data).toMatchObject({ source: { machineId: "macbook", label: "MacBook" } });
  const calls = (await (await invocations.GET()).json()).data;
  expect(calls.map((call: { durationMs: number }) => call.durationMs)).toEqual([30, 20, 10]);
  expect(calls[0].source).toEqual({ machineId: "macbook", label: "MacBook" });
});
