import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { CredentialStore } from "@/types";

const T = 1_800_000_000_000;
const execFile = vi.hoisted(() => vi.fn((command: string) => { throw new Error(`Unexpected subprocess: ${command}`); }));
vi.mock("child_process", () => ({ execFile }));
const credentials = vi.hoisted(() => vi.fn<() => CredentialStore>());
vi.mock("@/lib/credentials", () => ({ getCredentials: credentials }));

let service: typeof import("@/lib/providers/usage-service");
let ClaudeClient: typeof import("@/lib/providers/claude-client").ClaudeClient;
let OpenAIClient: typeof import("@/lib/providers/openai-client").OpenAIClient;
let store: typeof import("@/lib/telemetry/store");
const transport = vi.fn<typeof fetch>();
const json = (value: unknown, status = 200) => Response.json(value, { status });
const unexpected = (url: RequestInfo | URL): never => { throw new Error(`Unexpected fetch: ${url}`); };

beforeAll(async () => {
  for (const key of ["LLM_DATA_DIR", "GROK_SESSIONS_DIR", "ANTIGRAVITY_USAGE_DIR", "CODEX_HOME", "CLAUDE_PROJECTS_DIR"]) {
    vi.stubEnv(key, mkdtempSync(join(tmpdir(), "quota-test-")));
  }
  vi.stubGlobal("fetch", transport.mockImplementation(unexpected));
  service = await import("@/lib/providers/usage-service");
  ({ ClaudeClient } = await import("@/lib/providers/claude-client"));
  ({ OpenAIClient } = await import("@/lib/providers/openai-client"));
  store = await import("@/lib/telemetry/store");
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T);
  credentials.mockReturnValue({});
  transport.mockReset().mockImplementation(unexpected);
  vi.spyOn(ClaudeClient, "readClaudeCodeOAuthState").mockResolvedValue({ token: "fixture", expired: false });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  expect(execFile.mock.calls.map(([command]) => command)).not.toContain("security");
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function pollClaude(body: unknown) {
  transport.mockImplementation(async url =>
    String(url).includes("/api/oauth/usage") ? json(body) : unexpected(url));
  return service.getPolledWindows("anthropic");
}

it("keeps only observed account windows", async () => {
  const writes = vi.spyOn(store, "recordQuotaSample");
  const claude = await pollClaude({
    seven_day: { utilization: 0 }, limits: [{ scope: { model: { display_name: "Opus" } }, percent: 12 }],
  });
  expect(claude.map(s => [s.window_key, s.used_percent, s.account_key])).toEqual([
    ["claude:7d", 0, "default"], ["claude:7d:opus", 12, "default"],
  ]);

  const auth = vi.spyOn(OpenAIClient, "readCodexAuth");
  auth.mockReturnValueOnce({ accessToken: "fixture", accountId: "acct-1" })
    .mockReturnValueOnce({ accessToken: "fixture", accountId: "acct-2" }).mockReturnValue(null);
  transport.mockImplementation(async url => {
    if (String(url).endsWith("/rate-limit-reset-credits")) return json({});
    if (!String(url).endsWith("/wham/usage")) return unexpected(url);
    return json({ account_id: "response-account", rate_limit: {
      primary_window: { used_percent: 7, limit_window_seconds: 604800, reset_at: 1800003645 },
      secondary_window: null,
    } });
  });
  const openai = await service.getPolledWindows("openai");
  expect(openai).toEqual([{ provider: "openai", account_key: "acct-1", window_key: "codex:10080m",
    used_percent: 7, observed_at: T, resets_at: 1_800_003_645_000, source: "poll", thread_id: null }]);
  const otherAccount = await service.getPolledWindows("openai");
  const { openAIQuotaObservation } = await import("@/lib/providers/openai-parse");
  const parsedWindow = { label: "7-Day Window", windowSeconds: 604800, percentage: 7,
    resetTime: null, level: "safe" as const };
  const observationWithoutAuthId = openAIQuotaObservation([
    parsedWindow, { ...parsedWindow, percentage: NaN },
  ], undefined, T);
  expect(observationWithoutAuthId.windows).toEqual([{ window_key: "codex:10080m", used_percent: 7, resets_at: null }]);
  expect([otherAccount[0].account_key, observationWithoutAuthId.account_key]).toEqual(["acct-2", "default"]);
  const beforeMissing = transport.mock.calls.length;
  const missingCredentialsPoll = await service.getPolledWindows("openai");
  expect(missingCredentialsPoll).toEqual([]);
  expect(transport).toHaveBeenCalledTimes(beforeMissing);
  expect(auth).toHaveBeenCalledTimes(3);

  vi.stubEnv("CLAUDE_USAGE_WINDOW", "weekly");
  const limits = [{ kind: "session", percent: 0, resets_at: null }];
  const placeholder = await pollClaude({ five_hour: { utilization: 0, resets_at: null }, limits });
  const sessionLimitOnly = await pollClaude({ limits });
  expect([placeholder, sessionLimitOnly]).toEqual([[], []]);
  const realSession = await pollClaude({
    five_hour: { utilization: 0, resets_at: "2027-01-15T09:00:00Z" }, session_usage_percent: 0.5,
  });
  expect(realSession).toEqual([{ provider: "anthropic", account_key: "default", window_key: "claude:5h",
    used_percent: 0, resets_at: Date.parse("2027-01-15T09:00:00Z"), observed_at: T, source: "poll", thread_id: null }]);

  const callsBefore = transport.mock.calls.length;
  const writesBefore = writes.mock.calls.length;
  vi.setSystemTime(T + 5000);
  const warm = await service.getClaudeUsage();
  if (!warm.ok) throw new Error(warm.message);
  expect(warm.data.hideSessionWindow).toBe(true);
  expect(Date.parse(warm.data.lastUpdated)).toBe(realSession[0].observed_at);
  expect(warm.data).not.toHaveProperty("quotaObservation");
  const additionalUpstreamCalls = transport.mock.calls.length - callsBefore;
  const writesDuringCachedRead = writes.mock.calls.length - writesBefore;
  expect([additionalUpstreamCalls, writesDuringCachedRead]).toEqual([0, 0]);

  const legacy = await pollClaude({ session_usage_percent: 0.12 });
  expect(legacy).toHaveLength(1);
  expect(legacy[0]).toMatchObject({ window_key: "claude:5h", used_percent: 12, resets_at: null });
  expect(await pollClaude({})).toEqual([]);

  credentials.mockReturnValue({ claude: { sessionKey: "fixture", organizationId: "org-2" } });
  transport.mockImplementation(async url => {
    if (String(url).includes("/api/oauth/usage")) return json({}, 401);
    if (String(url).includes("/organizations/org-2/usage")) return json({ seven_day: { utilization: 5 } });
    return json({});
  });
  const sessionFallback = await service.getPolledWindows("anthropic");
  expect(sessionFallback[0].account_key).toBe("org-2");
});

it("uses the Claude usage receipt time and identity when another org supplies credits", async () => {
  credentials.mockReturnValue({ claude: { sessionKey: "fixture", organizationId: "org-credits" } });
  const ownReset = "2027-01-15T09:00:00Z";
  const sharedReset = "2027-01-16T09:00:00Z";
  const identity: { organization_id?: string } = {};
  transport.mockImplementation(async url => {
    if (String(url).includes("/api/oauth/usage")) return json({
      ...identity, seven_day: { utilization: 0, resets_at: sharedReset },
      limits: [
        { scope: { model: { display_name: "Test Family" } }, percent: 3, resets_at: ownReset },
        { scope: { model: { display_name: "Other" } }, percent: 4 },
        { scope: { model: { display_name: "Invalid" } }, percent: 101 },
      ],
    });
    if (String(url).includes("/organizations/org-credits/usage")) {
      vi.setSystemTime(T + 5000);
      return json({ organization_id: "org-credits", seven_day: { utilization: 99 } });
    }
    return json({});
  });
  const rows = await service.getPolledWindows("anthropic");
  expect(rows.map(s => [s.window_key, s.used_percent, s.resets_at])).toEqual([
    ["claude:7d", 0, Date.parse(sharedReset)], ["claude:7d:test-family", 3, Date.parse(ownReset)],
    ["claude:7d:other", 4, Date.parse(sharedReset)],
  ]);
  expect(rows.every(s => s.observed_at === T && s.account_key === "default")).toBe(true);
  identity.organization_id = "org-usage";
  expect((await service.getPolledWindows("anthropic"))[0].account_key).toBe("org-usage");
});

it("timestamps OpenAI usage before credits finish and omits feature and malformed windows", async () => {
  vi.spyOn(OpenAIClient, "readCodexAuth").mockReturnValue({ accessToken: "fixture", accountId: "acct-1" });
  const primary = { used_percent: 0, limit_window_seconds: 18000 };
  let secondary = { used_percent: 8, limit_window_seconds: 61 };
  let releaseCredits!: () => void;
  const creditsGate = new Promise<void>(resolve => { releaseCredits = resolve; });
  transport.mockImplementation(async url => {
    if (String(url).endsWith("/rate-limit-reset-credits")) {
      await creditsGate;
      return json({ available_count: 4 });
    }
    return json({ rate_limit: { primary_window: primary, secondary_window: secondary },
      additional_rate_limits: [{ rate_limit: { primary_window: primary } }] });
  });
  const poll = service.getPolledWindows("openai");
  await new Promise<void>(resolve => setImmediate(resolve));
  vi.setSystemTime(T + 5000);
  releaseCredits();
  const rows = await poll;
  expect(rows).toEqual([{ provider: "openai", account_key: "acct-1", observed_at: T,
    window_key: "codex:300m", used_percent: 0, resets_at: null, source: "poll", thread_id: null }]);
  const warm = await service.getOpenAIUsage();
  if (!warm.ok) throw new Error(warm.message);
  expect(warm.data).not.toHaveProperty("quotaObservation");
  expect(Date.parse(warm.data.lastUpdated)).toBe(T);
  for (secondary of [{ used_percent: 7, limit_window_seconds: 0 }, { used_percent: -1, limit_window_seconds: 60 }]) {
    expect(await service.getPolledWindows("openai")).toHaveLength(1);
  }
  transport.mockResolvedValue(json({}, 502));
  expect(await service.getPolledWindows("openai")).toEqual([]);
});
