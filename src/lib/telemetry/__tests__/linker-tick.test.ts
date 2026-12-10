import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const T0 = 1_800_000_000_000;
const NOW = T0 + 60_000;
const A = { started_at: T0, claude_pid: 500, hc_terminal_id: "t1" };
const linkerKey = Symbol.for("llm-usage-tracker.linker");

let dir: string;
let codexHome: string;
let db: typeof import("@/lib/db");
let linker: typeof import("@/lib/telemetry/linker");

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "linker-tick-"));
  codexHome = join(dir, "codex");
  mkdirSync(codexHome);
  vi.stubEnv("LLM_DATA_DIR", dir);
  vi.stubEnv("CODEX_HOME", codexHome);
  for (const key of ["ANTIGRAVITY_USAGE_DIR", "GROK_SESSIONS_DIR"]) {
    mkdirSync(join(dir, key));
    vi.stubEnv(key, join(dir, key));
  }
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.resetModules();
  db = await import("@/lib/db");
  linker = await import("@/lib/telemetry/linker");
});

afterEach(() => {
  const handle = (globalThis as Record<symbol, unknown>)[linkerKey];
  if (typeof handle === "function") handle();
  vi.restoreAllMocks();
  if (db) db.getDb().close();
  vi.doUnmock("@/lib/telemetry/retention");
  vi.doUnmock("@/lib/providers/claude-watcher");
  vi.doUnmock("@/lib/telemetry/grok-watcher");
  vi.doUnmock("@/lib/telemetry/antigravity-watcher");
  vi.doUnmock("@/lib/telemetry/quota-sampler");
  vi.doUnmock("@/lib/sync/forwarder");
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
});

function mockOtherStarters(): void {
  vi.doMock("@/lib/telemetry/retention", () => ({ startPreviewMaintenance: () => undefined }));
  vi.doMock("@/lib/providers/claude-watcher", () => ({ startClaudeUsageWatcher: () => undefined }));
  vi.doMock("@/lib/telemetry/grok-watcher", () => ({ startGrokTelemetryWatcher: () => undefined }));
  vi.doMock("@/lib/telemetry/antigravity-watcher", () => ({ startAntigravityTelemetryWatcher: () => undefined }));
  vi.doMock("@/lib/telemetry/quota-sampler", () => ({ startQuotaSampler: () => () => undefined }));
  vi.doMock("@/lib/sync/forwarder", () => ({ startForwarder: () => undefined }));
}

function parkCodexLaunch(): void {
  linker.recordLaunch("openai", "codex:c1", A);
  db.createSession({
    id: "codex:c1", status: "active", project: "demo", cwd: "/work/demo", entrypoint: "cli",
    started_at: T0, ended_at: null, metadata: null,
  }, "openai");
}

it("first run after firstDelayMs then every intervalMs; a throwing run does not stop the loop; stop() clears", () => {
  const { startLinker } = linker;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const timeouts = vi.spyOn(globalThis, "setTimeout");
  const intervals = vi.spyOn(globalThis, "setInterval");
  const run = vi.fn().mockImplementationOnce(() => { throw new Error("boom"); }).mockReturnValue(0);
  const stop = startLinker({ run, firstDelayMs: 15_000, intervalMs: 60_000 });
  expect(timeouts.mock.results[0]?.value.hasRef()).toBe(false);
  vi.advanceTimersByTime(14_999);
  expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(run).toHaveBeenCalledTimes(1);
  expect(intervals.mock.results[0]?.value.hasRef()).toBe(false);
  expect(error).toHaveBeenCalledWith("[linker]", expect.objectContaining({ message: "boom" }));
  vi.advanceTimersByTime(60_000);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenNthCalledWith(1, NOW + 15_000);
  expect(run).toHaveBeenNthCalledWith(2, NOW + 75_000);
  stop();
  vi.advanceTimersByTime(600_000);
  expect(run).toHaveBeenCalledTimes(2);
});

it("a second start while running adds no timer", () => {
  const { startLinker } = linker;
  const run = vi.fn(() => 0);
  const a = startLinker({ run });
  const n = vi.getTimerCount();
  expect(startLinker({ run })).toBe(a);
  expect(vi.getTimerCount()).toBe(n);
});

it.each([["without ~/.codex/sessions", false], ["with it", true]])("register() starts one linker %s", async (_name, mounted) => {
  if (mounted) mkdirSync(join(codexHome, "sessions"));
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.spyOn(console, "log").mockImplementation(() => {});
  mockOtherStarters();
  parkCodexLaunch();
  const { register } = await import("@/instrumentation");
  await register();
  const n = vi.getTimerCount();
  const handle = (globalThis as Record<symbol, unknown>)[linkerKey];
  expect(typeof handle).toBe("function");
  await register();
  expect((globalThis as Record<symbol, unknown>)[linkerKey]).toBe(handle);
  // The real Codex watcher is not one-per-process: with sessions/ it arms another
  // interval on every register(). The linker must add none.
  expect(vi.getTimerCount()).toBe(n + (mounted ? 1 : 0));
  vi.advanceTimersByTime(15_000);
  expect(linker.launchObservations(db.getSession("codex:c1", "local")!.metadata)).toEqual([A]);
});

it("register() starts no linker outside the nodejs runtime", async () => {
  vi.stubEnv("NEXT_RUNTIME", "edge");
  mockOtherStarters();
  parkCodexLaunch();
  const { register } = await import("@/instrumentation");
  const before = vi.getTimerCount();
  await register();
  expect(vi.getTimerCount()).toBe(before);
  vi.advanceTimersByTime(15_000);
  expect(db.getSession("codex:c1", "local")!.metadata).toBeNull();
});
