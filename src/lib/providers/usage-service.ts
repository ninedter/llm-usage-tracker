import { getCredentials } from "@/lib/credentials";
import { ClaudeClient, type ClaudeSessionCreds } from "./claude-client";
import { OpenAIClient } from "./openai-client";
import { readGrokUsageRaw } from "./grok-client";
import { readAntigravityUsage } from "./antigravity-client";
import { readInvocations } from "./antigravity-invocations";
import { invocationTiming } from "@/lib/usage/antigravity";
import { CLAUDE_OAUTH_EXPIRED_MESSAGE, UpstreamAuthError } from "./errors";
import { claudeUsageCache, openaiUsageCache } from "./usage-cache";
import type { AntigravityUsageData, ClaudeUsageData, GrokUsageData, OpenAIUsageData, QuotaObservation, QuotaSampleRow } from "@/types";
import { selectGrokUsage, selectAntigravityUsage } from "@/lib/sync/remote-usage";

export type UsageErrorCode = "MISSING_CREDENTIALS" | "MISSING_SOURCE" | "AUTH_EXPIRED" | "FETCH_ERROR";
export type UsageResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: UsageErrorCode; message: string; status: 401 | 404 | 502 };

interface UsageOpts {
  /** Bypass the server-side TTL cache and refetch from upstream. */
  fresh?: boolean;
}

const CLAUDE_MISSING =
  "No Claude credentials: save a claude.ai session key in Settings or sign in to Claude Code.";
const OPENAI_MISSING =
  "Codex CLI login not found (~/.codex/auth.json). Run `codex login` to connect your ChatGPT account.";

function missing<T>(message: string): UsageResult<T> {
  return { ok: false, code: "MISSING_CREDENTIALS", message, status: 401 };
}

function toFailure<T>(error: unknown, fallback: string): UsageResult<T> {
  const message = error instanceof Error ? error.message : fallback;
  if (error instanceof UpstreamAuthError) {
    return { ok: false, code: "AUTH_EXPIRED", message, status: 401 };
  }
  return { ok: false, code: "FETCH_ERROR", message, status: 502 };
}

function savedClaudeSession(): ClaudeSessionCreds | null {
  const claude = getCredentials().claude;
  if (!claude?.sessionKey || !claude?.organizationId) return null;
  return { sessionKey: claude.sessionKey, organizationId: claude.organizationId };
}

async function readClaudeUsage(
  opts: UsageOpts = {}
): Promise<UsageResult<ClaudeUsageData>> {
  try {
    const session = savedClaudeSession();
    if (!session) {
      const oauth = await ClaudeClient.readClaudeCodeOAuthState();
      // Signed in once but the token lapsed: that's configured-but-expired, not
      // "no credentials" — the card keeps its last data and shows the real error
      if (oauth.expired) {
        return { ok: false, code: "AUTH_EXPIRED", message: CLAUDE_OAUTH_EXPIRED_MESSAGE, status: 401 };
      }
      if (!oauth.token) return missing(CLAUDE_MISSING);
    }
    if (opts.fresh) claudeUsageCache.invalidate("claude");
    const data = await claudeUsageCache.get("claude", () =>
      new ClaudeClient(session).fetchUsage()
    );
    return { ok: true, data };
  } catch (error) {
    return toFailure(error, "Failed to fetch Claude usage");
  }
}

async function readOpenAIUsage(
  opts: UsageOpts = {}
): Promise<UsageResult<OpenAIUsageData>> {
  try {
    const auth = OpenAIClient.readCodexAuth();
    if (!auth) return missing(OPENAI_MISSING);
    if (opts.fresh) openaiUsageCache.invalidate("openai");
    const data = await openaiUsageCache.get("openai", () =>
      new OpenAIClient(auth.accessToken, auth.accountId).fetchUsage()
    );
    return { ok: true, data };
  } catch (error) {
    return toFailure(error, "Failed to fetch OpenAI usage");
  }
}

function dashboardData<T extends { quotaObservation?: QuotaObservation }>(data: T) {
  const copy = { ...data };
  delete copy.quotaObservation;
  return copy;
}

export async function getClaudeUsage(opts: UsageOpts = {}): Promise<UsageResult<ClaudeUsageData>> {
  const result = await readClaudeUsage(opts);
  if (!result.ok) return result;
  const data = dashboardData(result.data);
  if (process.env.CLAUDE_USAGE_WINDOW === "weekly") data.hideSessionWindow = true;
  return { ok: true, data };
}

export async function getOpenAIUsage(opts: UsageOpts = {}): Promise<UsageResult<OpenAIUsageData>> {
  const result = await readOpenAIUsage(opts);
  return result.ok ? { ok: true, data: dashboardData(result.data) } : result;
}

export async function getPolledWindows(provider: "anthropic" | "openai"): Promise<QuotaSampleRow[]> {
  const readUsage = provider === "anthropic" ? readClaudeUsage : readOpenAIUsage;
  const result = await readUsage({ fresh: true });
  const observation = result.ok ? result.data.quotaObservation : undefined;
  if (!observation) return [];
  const { account_key, observed_at, windows } = observation;
  return windows.map(window => ({ ...window, provider, account_key, observed_at, source: "poll", thread_id: null }));
}

export async function getGrokUsage(): Promise<UsageResult<GrokUsageData>> {
  try {
    const data = selectGrokUsage(readGrokUsageRaw());
    return data
      ? { ok: true, data }
      : missing("Grok Bot usage cache not found. Open the Grok Bot app while signed in; the tracker reads the usage it saves locally.");
  } catch (error) {
    return toFailure(error, "Failed to read Grok Bot usage cache");
  }
}

export async function getAntigravityUsage(): Promise<UsageResult<AntigravityUsageData>> {
  const warnings: string[] = [];
  let data: AntigravityUsageData | null = null;
  try {
    data = readAntigravityUsage();
  } catch {
    warnings.push("The Antigravity usage snapshots could not be read.");
  }
  let timing = null;
  try {
    timing = invocationTiming(readInvocations() ?? []);
  } catch {
    warnings.push("The invocation timing snapshot could not be read.");
  }
  data = selectAntigravityUsage(data ? { ...data, ...(timing && { invocationSummary: timing }) } : null);
  if (!data && !timing) {
    return warnings.length
      ? { ok: false, code: "FETCH_ERROR", status: 502, message: warnings.join(" ") }
      : { ok: false, code: "MISSING_SOURCE", status: 404, message: "Waiting for the first Antigravity collector snapshot." };
  }
  return { ok: true, data: {
    history: data?.history ?? null, session: data?.session ?? null,
    ...(data?.quota && { quota: data.quota }),
    warnings: [...(data?.warnings ?? []), ...(!data || !data.source ? warnings : [])],
    ...(data?.invocationSummary && { invocationSummary: data.invocationSummary }),
    ...(!data && timing && { invocationSummary: timing }),
    ...(data?.source && { source: data.source }),
  } };
}
