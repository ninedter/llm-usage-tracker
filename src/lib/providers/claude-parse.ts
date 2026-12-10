import type { ClaudeCloudCredits, ClaudeExtraUsage, ClaudeUsageData, MoneyAmount, QuotaObservation, ResetCredit } from "@/types";
import { getUsageLevel } from "../constants";

// Pure parsing for Claude usage payloads, kept free of fetch/Keychain so the
// upstream (undocumented, shifting) shapes can be unit tested.

// Response from claude.ai/api/organizations/{orgId}/usage
// AND api.anthropic.com/api/oauth/usage
interface UsageBucket {
  utilization?: number | null; // 0-100
  resets_at?: string | null;
}

// Modern per-limit entries. Per-model usage (e.g. Fable) only appears here,
// as weekly_scoped entries with scope.model — the seven_day_<model> buckets
// are null on current plans.
interface UsageLimit {
  kind?: string; // "session" | "weekly_all" | "weekly_scoped" | ...
  group?: string; // "session" | "weekly"
  percent?: number; // 0-100
  resets_at?: string | null;
  scope?: {
    model?: { id?: string | null; display_name?: string | null } | null;
    surface?: string | null;
  } | null;
}

// Numbers may arrive as numeric strings; num() normalizes both.
type RawNumber = number | string | null;

// Extra usage amounts are minor units (cents), not dollars.
export interface ClaudeExtraUsageRaw {
  is_enabled?: boolean | null;
  monthly_limit?: RawNumber; // missing/null = no cap
  used_credits?: RawNumber;
  utilization?: RawNumber; // 0-100
  currency?: string | null;
}

// claude.ai/api/organizations/{org}/prepaid/credits (cents)
export interface ClaudePrepaidRaw {
  amount?: RawNumber;
  currency?: string | null;
}

// claude.ai/api/organizations/{org}/overage_spend_limit (cents)
export interface ClaudeSpendLimitRaw {
  is_enabled?: boolean | null;
  monthly_credit_limit?: RawNumber;
  used_credits?: RawNumber;
  currency?: string | null;
  out_of_credits?: boolean | null;
}

export interface ClaudeUsageResponse {
  organization_id?: string | null;
  account_id?: string | null;
  cedar_ember?: ClaudeCedarEmberRaw | null;
  // Observed cloud-session promotional credit bucket. Amounts are DOLLARS,
  // unlike the cents returned by the prepaid and extra-usage endpoints.
  iguana_necktie?: ClaudeCloudCreditsRaw | null;
  five_hour?: UsageBucket | null;
  seven_day?: UsageBucket;
  seven_day_opus?: UsageBucket | null;
  seven_day_sonnet?: UsageBucket | null;
  seven_day_oauth_apps?: UsageBucket | null;
  limits?: UsageLimit[] | null;
  extra_usage?: ClaudeExtraUsageRaw | null;
  // Legacy field names (kept for backwards compat)
  session_usage_percent?: number;
  weekly_usage_percent?: number;
}

export interface ClaudeCedarEmberRaw {
  eligible?: boolean | null;
  ineligible_reason?: string | null;
  grants?: ClaudeResetGrantRaw[] | null;
}

export interface ClaudeResetGrantRaw {
  id?: unknown;
  label?: unknown;
  resets_left?: unknown;
  ends_at?: unknown;
  clears?: unknown;
  paused?: unknown;
}

export function parseResetCredits(
  raw: unknown,
  opts: { limits?: UsageLimit[] | null; fiveHour?: UsageBucket | null } = {}
): { resetCreditsAvailable: number | null; resetCredits: ResetCredit[] } {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { resetCreditsAvailable: null, resetCredits: [] };
  }
  const block = raw as ClaudeCedarEmberRaw;
  const modelNames = new Set(
    (Array.isArray(opts.limits) ? opts.limits : [])
      .map((limit) => limit?.scope?.model?.display_name)
      .map((name) => typeof name === "string" ? name.trim() : "")
      .filter((name): name is string => !!name)
  );
  const modelName = modelNames.size === 1 ? [...modelNames][0] : "Model";
  const liveFiveHour = opts.fiveHour != null &&
    ((opts.fiveHour.utilization ?? 0) > 0 || opts.fiveHour.resets_at != null);
  const now = Date.now();
  const resetCredits: ResetCredit[] = [];
  let available = 0;

  for (const grant of Array.isArray(block.grants) ? block.grants : []) {
    if (grant == null || typeof grant !== "object" || Array.isArray(grant)) continue;
    const item = grant as ClaudeResetGrantRaw;
    const left = num(item.resets_left);
    if (typeof item.id !== "string" || !item.id.trim() ||
        left == null || !Number.isSafeInteger(left) || left <= 0 || item.paused === true) continue;
    const expiresAt = typeof item.ends_at === "string" &&
      Number.isFinite(Date.parse(item.ends_at)) ? item.ends_at : null;
    if (expiresAt != null && Date.parse(expiresAt) <= now) continue;

    const clears = Array.isArray(item.clears)
      ? item.clears.filter((bucket): bucket is string => typeof bucket === "string") : [];
    let title = "Limit reset";
    if (clears.includes("seven_day")) {
      title = liveFiveHour && !clears.includes("five_hour") ? "Weekly reset" : "Full reset";
    } else if (clears.length > 0 && clears.every((bucket) => bucket !== "five_hour")) {
      title = `${modelName} reset`;
    } else if (clears.length === 1 && clears[0] === "five_hour") {
      title = "5-hour reset";
    }
    if (left > 1) title += ` ×${left}`;
    const detail = typeof item.label === "string" ? item.label.trim() : "";
    resetCredits.push({ id: item.id.trim(), title, ...(detail ? { detail } : {}), expiresAt });
    available += left;
  }
  resetCredits.sort((a, b) =>
    (a.expiresAt == null ? Infinity : Date.parse(a.expiresAt)) -
    (b.expiresAt == null ? Infinity : Date.parse(b.expiresAt))
  );
  return {
    resetCreditsAvailable: block.eligible !== true && resetCredits.length === 0 ? null : available,
    resetCredits,
  };
}

export interface ClaudeCloudCreditsRaw {
  limit_dollars?: RawNumber;
  used_dollars?: RawNumber;
  remaining_dollars?: RawNumber;
  utilization?: RawNumber;
  resets_at?: string | null; // the promotional credit's expiry
}

export function parseCloudCredits(raw: ClaudeCloudCreditsRaw | null | undefined): ClaudeCloudCredits | null {
  if (!raw) return null;
  const total = num(raw.limit_dollars);
  const remaining = num(raw.remaining_dollars);
  if (total == null || total <= 0 || remaining == null || remaining < 0 || remaining > total) return null;
  const used = num(raw.used_dollars) ?? total - remaining;
  if (used < 0 || used > total) return null;
  const percentage = Math.min(100, Math.max(0, num(raw.utilization) ?? used / total * 100));
  const expiresAt = raw.resets_at && Number.isFinite(Date.parse(raw.resets_at)) ? raw.resets_at : null;
  return {
    total, used, remaining, currency: "USD", percentage, expiresAt,
    expired: expiresAt != null && Date.parse(expiresAt) <= Date.now(),
    level: getUsageLevel(percentage),
  };
}

// Upstream sometimes serializes amounts as numeric strings ("5000"); accept
// those, but not "" (Number("") is 0) or garbage. null = no usable number.
function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// Cents -> major units, rounded so float noise (1720.0000001) can't leak into the UI.
const centsToMajor = (cents: number) => Math.round(cents) / 100;

const normalizeCurrency = (c: string | null | undefined) =>
  typeof c === "string" && c.trim() ? c.trim().toUpperCase() : "USD";

export function parseExtraUsage(
  raw: ClaudeExtraUsageRaw | null | undefined,
  spendLimit?: ClaudeSpendLimitRaw | null
): ClaudeExtraUsage | null {
  if (!raw && !spendLimit) return null;

  // extra_usage is authoritative; the spend-limit endpoint only fills what it omits.
  const limitCents = num(raw?.monthly_limit) ?? num(spendLimit?.monthly_credit_limit);
  const usedCents = num(raw?.used_credits) ?? num(spendLimit?.used_credits) ?? 0;

  // Upstream utilization wins; otherwise derive it from the cap
  const percentage =
    num(raw?.utilization) ??
    (limitCents != null && limitCents > 0 ? (usedCents / limitCents) * 100 : null);

  return {
    enabled: raw?.is_enabled ?? spendLimit?.is_enabled ?? false,
    currency: normalizeCurrency(raw?.currency ?? spendLimit?.currency),
    monthlyLimit: limitCents != null ? centsToMajor(limitCents) : null,
    used: centsToMajor(usedCents),
    remaining: limitCents != null ? centsToMajor(Math.max(0, limitCents - usedCents)) : null,
    percentage,
    level: getUsageLevel(percentage ?? 0),
    outOfCredits:
      typeof spendLimit?.out_of_credits === "boolean"
        ? spendLimit.out_of_credits
        : percentage != null && percentage >= 100,
  };
}

export function parsePrepaid(raw: ClaudePrepaidRaw | null | undefined): MoneyAmount | null {
  // A negative or non-numeric balance is a malformed response, not "no credit".
  const amount = num(raw?.amount);
  if (!raw || amount == null || amount < 0) return null;
  return { amount: centsToMajor(amount), currency: normalizeCurrency(raw.currency) };
}

export function parseClaudeUsage(
  usage: ClaudeUsageResponse,
  extras?: { prepaid?: ClaudePrepaidRaw | null; spendLimit?: ClaudeSpendLimitRaw | null },
  requestAccount = "default",
  observedAt = Date.now()
): ClaudeUsageData {
  const resets = parseResetCredits(usage.cedar_ember, { limits: usage.limits, fiveHour: usage.five_hour });
  // New format: five_hour.utilization (0-100), seven_day.utilization (0-100)
  const fiveHourUtil = usage.five_hour?.utilization;
  const sevenDayUtil = usage.seven_day?.utilization;
  const fiveHourReset = usage.five_hour?.resets_at ?? null;
  const sevenDayReset = usage.seven_day?.resets_at ?? null;

  // Legacy fallback only when the new field is absent: a genuine 0% must not
  // be overridden by a stale legacy value.
  const sessionPct =
    fiveHourUtil != null ? fiveHourUtil : (usage.session_usage_percent ?? 0) * 100;
  const weeklyPct =
    sevenDayUtil != null ? sevenDayUtil : (usage.weekly_usage_percent ?? 0) * 100;

  const windows: QuotaObservation["windows"] = [];
  function observe(key: string, percent: number | null | undefined, reset?: string | null) {
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return;
    const resetMs = typeof reset === "string" ? Date.parse(reset) : NaN;
    windows.push({ window_key: key, used_percent: percent, resets_at: Number.isFinite(resetMs) ? resetMs : null });
  }

  // A present five_hour bucket takes precedence even if it has no measurement.
  const observedSession = usage.five_hour === undefined && typeof usage.session_usage_percent === "number"
    ? usage.session_usage_percent * 100 : fiveHourUtil;
  if ((observedSession ?? 0) > 0 || fiveHourReset != null) {
    observe("claude:5h", observedSession, fiveHourReset);
  }
  observe("claude:7d", sevenDayUtil, sevenDayReset);

  // Per-model breakdown from scoped limits entries (e.g. Fable, Opus).
  // The scoped percent shares the weekly window, so it renders alongside
  // the 7-day bar the same way the old seven_day_* buckets did.
  const modelBreakdown: ClaudeUsageData["modelBreakdown"] = [];

  for (const limit of usage.limits ?? []) {
    const modelName = limit.scope?.model?.display_name;
    if (modelName && limit.percent != null) {
      const family = modelName.trim().toLowerCase().replace(/\s+/g, "-");
      if (family) observe(`claude:7d:${family}`, limit.percent, limit.resets_at ?? sevenDayReset);
      modelBreakdown.push({
        modelId: modelName.toLowerCase(),
        modelName,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        utilization: limit.percent,
        level: getUsageLevel(limit.percent),
      });
    }
  }

  // Legacy seven_day_* buckets (null on current plans)
  if (modelBreakdown.length === 0) {
    if (usage.seven_day_opus?.utilization != null) {
      const opusUtil = usage.seven_day_opus.utilization;
      observe("claude:7d:opus", opusUtil, usage.seven_day_opus.resets_at ?? sevenDayReset);
      modelBreakdown.push({
        modelId: "opus",
        modelName: "Opus",
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        utilization: opusUtil,
        level: getUsageLevel(opusUtil),
      });
    }

    if (usage.seven_day_sonnet?.utilization != null) {
      const sonnetUtil = usage.seven_day_sonnet.utilization;
      observe("claude:7d:sonnet", sonnetUtil, usage.seven_day_sonnet.resets_at ?? sevenDayReset);
      modelBreakdown.push({
        modelId: "sonnet",
        modelName: "Sonnet",
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        utilization: sonnetUtil,
        level: getUsageLevel(sonnetUtil),
      });
    }
  }

  const accountKey = [usage.organization_id, usage.account_id].find(
    id => typeof id === "string" && id.trim().length > 0
  ) ?? requestAccount;
  return {
    // Verified Ultra accounts can still receive a zeroed five_hour placeholder.
    // No reset and no usage is not evidence of a live five-hour window. This
    // also omits an unstarted session on other plans until usage/reset appears.
    session: sessionPct > 0 || fiveHourReset != null ? {
      tokensUsed: 0,
      tokenLimit: 0,
      percentage: sessionPct,
      resetTime: fiveHourReset,
      level: getUsageLevel(sessionPct),
    } : null,
    weekly: {
      tokensUsed: 0,
      tokenLimit: 0,
      percentage: weeklyPct,
      resetTime: sevenDayReset,
      level: getUsageLevel(weeklyPct),
    },
    modelBreakdown,
    extraUsage: parseExtraUsage(usage.extra_usage, extras?.spendLimit),
    prepaidBalance: parsePrepaid(extras?.prepaid),
    cloudCredits: parseCloudCredits(usage.iguana_necktie),
    ...resets,
    lastUpdated: new Date(observedAt).toISOString(),
    quotaObservation: {
      account_key: accountKey,
      observed_at: observedAt,
      windows,
    },
  };
}
