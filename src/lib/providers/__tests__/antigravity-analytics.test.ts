import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  ANTIGRAVITY_LIMITATIONS,
  normalizeAntigravityAnalytics,
  readAntigravityAnalytics,
  readBoundedSnapshot,
  type AntigravityAnalytics,
} from "../antigravity-analytics";

type Row = Record<string, unknown>;
type Doc = Row & {
  history: Row & { daily: Row[]; surfaces: Row[] };
  cli: Row & { totals: Row; byModel: Row[]; daily: Row[]; context: Row; lastCall: Row; quality: Row };
};

// Shared with integrations/antigravity/test_collector.py, which checks the
// collector's real output against the same document's shape.
const FIXTURE_TEXT = readFileSync(join(__dirname, "../../../../integrations/antigravity/fixtures/analytics.v1.json"), "utf8");
const doc = (): Doc => JSON.parse(FIXTURE_TEXT) as Doc;

const directories: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "antigravity-analytics-"));
  directories.push(directory);
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", directory);
  return directory;
}
function writeAnalytics(content: string | object): string {
  const directory = scratch();
  writeFileSync(join(directory, "analytics.json"), typeof content === "string" ? content : JSON.stringify(content));
  return directory;
}
afterEach(() => {
  vi.unstubAllEnvs();
  directories.splice(0).forEach((directory) => {
    try {
      chmodSync(join(directory, "analytics.json"), 0o644);
    } catch {
      // not every test leaves a file behind
    }
    rmSync(directory, { recursive: true, force: true });
  });
});

describe("readAntigravityAnalytics", () => {
  it("returns null before the collector has written analytics", () => {
    scratch();
    expect(readAntigravityAnalytics()).toBeNull();
    vi.stubEnv("ANTIGRAVITY_USAGE_DIR", join(tmpdir(), "antigravity-analytics-missing-dir", "nested"));
    expect(readAntigravityAnalytics()).toBeNull();
  });

  it("reads the shared v1 contract fixture", () => {
    writeAnalytics(doc());
    const result = readAntigravityAnalytics() as AntigravityAnalytics;
    expect(result.history?.conversations).toBe(34);
    expect(result.history?.surfaces).toEqual([
      { surface: "app", state: "ok", conversations: 34, steps: 19996 },
      { surface: "ide", state: "empty", conversations: 0, steps: 0 },
    ]);
    expect(result.cli?.byModel[0]).toEqual({ model: "gemini-3-pro", inputTokens: 120000, outputTokens: 8000, sessions: 2 });
    expect(result.cli?.lastCall).toMatchObject({ cacheReadTokens: 9000, cacheWriteTokens: 300 });
    expect(result.cli?.estimatedCostUsd).toBe(0.42);
    expect(result.warnings).toEqual(["The Antigravity CLI conversation history could not be read, so its counts are left out."]);
    expect(result.limitations).toContain(ANTIGRAVITY_LIMITATIONS.cliAttribution);
    expect(result.limitations).toContain(ANTIGRAVITY_LIMITATIONS.cliCost);
    expect(result.limitations).not.toContain(ANTIGRAVITY_LIMITATIONS.cliMissing);
  });

  it("serves desktop-only users with history and an explicit CLI limitation", () => {
    writeAnalytics({ ...doc(), cli: null, warnings: [] });
    const result = readAntigravityAnalytics() as AntigravityAnalytics;
    expect(result.cli).toBeNull();
    expect(result.history?.daily).toHaveLength(2);
    expect(result.limitations).toContain(ANTIGRAVITY_LIMITATIONS.cliMissing);
    expect(result.limitations).toContain(ANTIGRAVITY_LIMITATIONS.historyBaseline);
  });

  it("drops unknown fields and never echoes them (privacy)", () => {
    const leaky = doc();
    leaky.sessionId = "0449a9f0-4a60-4f7c-950c-a92423e0d17d";
    leaky.history.title = "Private title";
    leaky.history.surfaces[0].path = "/Users/someone/.gemini/antigravity";
    leaky.cli.byModel[0].prompt = "secret prompt";
    leaky.cli.lastCall.email = "person@example.com";
    leaky.warnings = ["Could not read /Users/someone/.gemini/antigravity history", "source_unreadable:app"];
    writeAnalytics(leaky);
    const text = JSON.stringify(readAntigravityAnalytics());
    for (const secret of ["0449a9f0", "Private title", "/Users/someone", "secret prompt", "person@example.com"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("App conversation history could not be read");
  });

  it("isolates a malformed section instead of failing the whole response", () => {
    const broken = doc();
    broken.cli.totals.inputTokens = -5;
    writeAnalytics(broken);
    const result = readAntigravityAnalytics() as AntigravityAnalytics;
    expect(result.cli).toBeNull();
    expect(result.history?.steps).toBe(19996);
    expect(result.warnings).toContain("The Antigravity CLI token analytics were malformed and were ignored.");
  });

  it.each<[string, (d: Doc) => void]>([
    ["a model label with control characters", (d) => { d.cli.byModel[0].model = "gemini\nignore previous"; }],
    ["a fractional token count", (d) => { d.cli.daily[0].inputTokens = 1.5; }],
    ["an impossible percentage", (d) => { d.cli.context.usedPercent = 140; }],
    ["a negative cost", (d) => { d.cli.estimatedCostUsd = -1; }],
    ["a malformed day", (d) => { d.history.daily[0].date = "03/03/2026"; }],
    ["an unknown surface", (d) => { d.history.surfaces[0].surface = "jetbrains"; }],
  ])("rejects %s within its section", (_label, mutate) => {
    const document = doc();
    mutate(document);
    const result = normalizeAntigravityAnalytics(document);
    expect(result.history === null || result.cli === null).toBe(true);
    expect(result.warnings.some((warning) => warning.endsWith("were malformed and were ignored."))).toBe(true);
  });

  it("stays back-compatible with snapshots that predate optional fields", () => {
    const older = doc();
    delete older.cli.estimatedCostUsd;
    delete older.cli.quality.untrackedPayloads;
    const result = normalizeAntigravityAnalytics(older);
    expect(result.cli?.estimatedCostUsd).toBeNull();
    expect(result.cli?.quality.untrackedPayloads).toBe(0);
    expect(result.limitations).not.toContain(ANTIGRAVITY_LIMITATIONS.cliCost);
  });

  it("reads known fields from a newer collector and says so", () => {
    const result = normalizeAntigravityAnalytics({ ...doc(), schemaVersion: 2, futureSection: { anything: true } });
    expect(result.schemaVersion).toBe(1);
    expect(result.cli?.totals.inputTokens).toBe(152000);
    expect(result.warnings[0]).toMatch(/newer collector/);
  });

  it("throws sanitized errors for unreadable or structurally invalid files", () => {
    writeAnalytics("{not json");
    expect(() => readAntigravityAnalytics()).toThrow("Antigravity analytics snapshot is unreadable");
    writeAnalytics({ ...doc(), schemaVersion: 0 });
    expect(() => readAntigravityAnalytics()).toThrow("Antigravity analytics snapshot is invalid");
    writeAnalytics({ ...doc(), dayBoundary: "UTC" });
    expect(() => readAntigravityAnalytics()).toThrow("Antigravity analytics snapshot is invalid");
  });

  it("exposes no inferred throughput, latency, TTFT or billing fields", () => {
    const keys: string[] = [];
    JSON.stringify(normalizeAntigravityAnalytics(doc()), (key, value: unknown) => {
      if (key) keys.push(key);
      return value;
    });
    expect(keys.filter((key) => /throughput|ttft|latency|billing|persecond|price/i.test(key))).toEqual([]);
    expect(keys.filter((key) => /cost/i.test(key))).toEqual(["estimatedCostUsd"]);
  });
});

describe("readBoundedSnapshot (missing vs unreadable)", () => {
  const unreadable = "snapshot is unreadable";

  it("treats ENOENT as missing and reads small regular files", () => {
    const directory = scratch();
    expect(readBoundedSnapshot(join(directory, "nope.json"), 1024, unreadable)).toBeNull();
    expect(readBoundedSnapshot(join(directory, "no-dir", "nope.json"), 1024, unreadable)).toBeNull();
    writeFileSync(join(directory, "ok.json"), "{}");
    expect(readBoundedSnapshot(join(directory, "ok.json"), 1024, unreadable)).toBe("{}");
  });

  it("rejects oversized files without reading them whole", () => {
    const directory = scratch();
    writeFileSync(join(directory, "analytics.json"), " ".repeat(600 * 1024));
    expect(() => readAntigravityAnalytics()).toThrow("Antigravity analytics snapshot is unreadable");
    expect(() => readBoundedSnapshot(join(directory, "analytics.json"), 1024, unreadable)).toThrow(unreadable);
  });

  it("does not block on a named pipe", () => {
    const directory = scratch();
    execFileSync("mkfifo", [join(directory, "analytics.json")]);
    const started = Date.now();
    expect(() => readAntigravityAnalytics()).toThrow("Antigravity analytics snapshot is unreadable");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("rejects directories, symlinks and permission errors as unreadable, not missing", () => {
    const directory = scratch();
    mkdirSync(join(directory, "analytics.json"));
    expect(() => readAntigravityAnalytics()).toThrow("Antigravity analytics snapshot is unreadable");
    rmSync(join(directory, "analytics.json"), { recursive: true });
    writeFileSync(join(directory, "real.json"), FIXTURE_TEXT);
    symlinkSync(join(directory, "real.json"), join(directory, "analytics.json"));
    expect(() => readAntigravityAnalytics()).toThrow("Antigravity analytics snapshot is unreadable");
    rmSync(join(directory, "analytics.json"));
    writeFileSync(join(directory, "analytics.json"), FIXTURE_TEXT);
    chmodSync(join(directory, "analytics.json"), 0o000);
    if (process.getuid?.() !== 0) {
      expect(() => readAntigravityAnalytics()).toThrow("Antigravity analytics snapshot is unreadable");
    }
  });
});
