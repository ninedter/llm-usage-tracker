import { getAnalyticsDb } from "@/lib/db";
import { readAntigravityAnalytics, type AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import type { DbProvider } from "@/types";
import { loadGrokSessions, readGrokActivityFrom } from "./grok-sessions";
import { mergeActivityRows, remoteAntigravity, remoteGrokInputs } from "@/lib/sync/snapshots";

/**
 * Hub-wide provider comparison: one row per frontier provider, with every
 * field meaning the same thing in every row.
 *
 * - **No machine axis.** Rows always cover every machine the hub knows.
 * - **null means "not recorded for this range"** (the source doesn't have
 *   it, can't scope it to the range, or is unavailable). 0 means a recorded
 *   zero. Nothing is estimated, inferred or gap-filled.
 *
 * Field definitions, identical for all providers:
 * - `sessions`: sessions that started in the range.
 * - `inputTokens` / `outputTokens`: tokens the source reported for the range.
 * - `costUsd`: recorded USD only. null when the source records no cost; a
 *   flat subscription records none.
 * - `toolCalls`: tool calls made in the range.
 * - `toolSuccessPercent`: share of recorded tool results in the range that
 *   did not fail, from 0 to 100. null when there were no calls or no recorded
 *   results; a call without a result is never counted as a success.
 * - `avgSessionMs`: mean wall duration of sessions that started in the
 *   range. Open sessions count up to now.
 * - `topModel`: the model with the most reported input + output tokens.
 *   null when unknown.
 */
export interface ProviderActivityRow {
  sessions: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  toolCalls: number | null;
  toolSuccessPercent: number | null;
  avgSessionMs: number | null;
  topModel: string | null;
}

export const ACTIVITY_PROVIDERS = ["anthropic", "openai", "grok", "antigravity"] as const;
export type ActivityProvider = (typeof ACTIVITY_PROVIDERS)[number];

/** Only the requested providers appear as keys. */
export type ProviderActivityRows = Partial<Record<ActivityProvider, ProviderActivityRow>>;

export interface ProviderActivityData {
  rows: ProviderActivityRows;
}

/**
 * Unix ms, half-open `[from, to)`. `from` 0 means all time (lifetime). For
 * day-aligned views, send `to` as the next local midnight (exclusive).
 */
export interface ActivityRange {
  from: number;
  to: number;
}

export type ProviderActivityQuery =
  | { ok: true; range: ActivityRange; providers: ActivityProvider[] }
  | { ok: false; code: "INVALID_RANGE" | "INVALID_PROVIDER" | "INVALID_SCOPE"; message: string };

const MAX_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z, so day math never leaves the Date range
const MS_PATTERN = /^\d{1,15}$/;
// codex-rollout.ts names a rollout "codex" when no turn_context carried a
// model. That is a placeholder, not a model.
const PLACEHOLDER_MODELS: Record<DbProvider, readonly string[]> = { anthropic: [], openai: ["codex"], xai: [], google: [] };
// integrations/antigravity/collector.py DAILY_DAYS: each daily series is the
// 90 days ending at its latest recorded day.
const ANTIGRAVITY_DAILY_DAYS = 90;

export function emptyActivityRow(): ProviderActivityRow {
  return {
    sessions: null, inputTokens: null, outputTokens: null, costUsd: null,
    toolCalls: null, toolSuccessPercent: null, avgSessionMs: null, topModel: null,
  };
}

function isActivityProvider(value: string): value is ActivityProvider {
  return (ACTIVITY_PROVIDERS as readonly string[]).includes(value);
}

function readMs(raw: string | null): number | null {
  if (raw === null || !MS_PATTERN.test(raw)) return null;
  const value = Number(raw);
  return value <= MAX_MS ? value : null;
}

/** Validate `?from=&to=[&provider=]`. Malformed input gets a 400, never a silent default. */
export function parseProviderActivityQuery(url: URL): ProviderActivityQuery {
  const from = readMs(url.searchParams.get("from"));
  const to = readMs(url.searchParams.get("to"));
  if (from === null || to === null || to <= from) {
    return {
      ok: false,
      code: "INVALID_RANGE",
      message: "from and to must be Unix milliseconds with from < to (from=0 means all time)",
    };
  }
  const provider = url.searchParams.get("provider");
  if (provider !== null && provider !== "all" && !isActivityProvider(provider)) {
    return {
      ok: false,
      code: "INVALID_PROVIDER",
      message: `provider must be all, ${ACTIVITY_PROVIDERS.join(", ")}`,
    };
  }
  const machine = url.searchParams.get("machine");
  if (machine !== null && machine !== "" && machine !== "all") {
    return { ok: false, code: "INVALID_SCOPE", message: "provider activity is hub-wide and has no machine filter" };
  }
  const providers = provider === null || provider === "all" ? [...ACTIVITY_PROVIDERS] : [provider];
  return { ok: true, range: { from, to }, providers };
}

/** Highest input + output first, ties by name. null if nothing positive. */
function topByTokens(models: Iterable<{ model: string; tokens: number }>): string | null {
  let best: { model: string; tokens: number } | null = null;
  for (const entry of models) {
    if (!(entry.tokens > 0)) continue;
    if (!best || entry.tokens > best.tokens || (entry.tokens === best.tokens && entry.model < best.model)) best = entry;
  }
  return best?.model ?? null;
}

// --- Claude / OpenAI: the hub's own SQLite store --------------------------

interface ToolStats {
  events: number;
  calls: number;
  results: number;
  failures: number;
}

/**
 * The same session, token and tool definitions getAnalyticsOverview uses,
 * scoped to one provider and optionally one machine. Reads go through the
 * analytics views (getAnalyticsDb). They drop local Claude-hook copies of
 * Grok sessions, which Grok's own row reports. Zeros are told apart from
 * missing data:
 * - tokens are null when sessions started but no token rows exist (the
 *   transcript/rollout watcher isn't running);
 * - tool calls are null when sessions started but no events at all were
 *   captured (no hooks);
 * - success is null unless tool results were recorded. Some Codex captures
 *   have calls only;
 * - cost is null unless a positive cost was recorded. Today's writers record
 *   none: both store 0 for flat subscriptions.
 */
export function dbProviderMetrics(range: ActivityRange, provider: DbProvider, machine?: string) {
  const db = getAnalyticsDb();
  const scope = [provider, range.from, range.to, ...(machine ? [machine] : [])];
  const sessionMachine = machine ? " AND s.machine_id = ?" : "";
  const eventMachine = machine ? " AND machine_id = ?" : "";

  const started = db.prepare(`
    SELECT COUNT(*) AS n, AVG(COALESCE(s.ended_at, ?) - s.started_at) AS avg_ms
    FROM analytics_sessions s
    WHERE s.provider = ? AND s.started_at >= ? AND s.started_at < ?${sessionMachine}
  `).get(Date.now(), ...scope) as { n: number; avg_ms: number | null };

  const models = db.prepare(`
    SELECT t.model AS model, SUM(t.input_tokens) AS input, SUM(t.output_tokens) AS output, SUM(t.cost) AS cost
    FROM token_usage t
    JOIN analytics_sessions s ON s.id = t.session_id AND s.machine_id = t.machine_id
    WHERE s.provider = ? AND s.started_at >= ? AND s.started_at < ?${sessionMachine}
    GROUP BY t.model
  `).all(...scope) as Array<{ model: string; input: number; output: number; cost: number }>;

  // Failure matching is the same as getAnalyticsOverview's.
  const tools = db.prepare(`
    SELECT
      COUNT(*) AS events,
      COUNT(CASE WHEN event_type = 'tool_call' THEN 1 END) AS calls,
      COUNT(CASE WHEN event_type = 'tool_result' THEN 1 END) AS results,
      COUNT(CASE WHEN event_type = 'tool_result' AND (summary LIKE '%error%' OR summary LIKE '%fail%') THEN 1 END) AS failures
    FROM analytics_events
    WHERE provider = ? AND timestamp >= ? AND timestamp < ?${eventMachine}
  `).get(...scope) as ToolStats;

  const sessions = started.n;
  const tokensKnown = models.length > 0 || sessions === 0;
  const sum = (key: "input" | "output" | "cost") => models.reduce((acc, m) => acc + (m[key] ?? 0), 0);
  const cost = sum("cost");
  const toolCalls = sessions === 0 || tools.events > 0 ? tools.calls : null;
  const success = toolCalls && tools.results > 0
    ? Math.min(100, Math.max(0, Math.round(((tools.results - tools.failures) / tools.results) * 1000) / 10))
    : null;
  const top = topByTokens(models.map((m) => ({ model: m.model, tokens: (m.input ?? 0) + (m.output ?? 0) })));
  const activity: ProviderActivityRow = {
    sessions,
    inputTokens: tokensKnown ? sum("input") : null,
    outputTokens: tokensKnown ? sum("output") : null,
    costUsd: cost > 0 ? cost : null,
    toolCalls,
    toolSuccessPercent: success,
    avgSessionMs: sessions > 0 && started.avg_ms !== null ? Math.round(started.avg_ms) : null,
    // If the most-used model is a placeholder, the top model is unknown.
    topModel: top !== null && PLACEHOLDER_MODELS[provider].includes(top) ? null : top,
  };
  const outcomes = tools.results > 0
    ? { successful: tools.results - tools.failures, total: tools.results }
    : undefined;
  return { activity, outcomes };
}

export function dbProviderActivity(range: ActivityRange, provider: DbProvider, machine?: string): ProviderActivityRow {
  return dbProviderMetrics(range, provider, machine).activity;
}

// --- Antigravity: the collector's analytics snapshot ----------------------

/** Host-local calendar day of a Unix ms instant, YYYY-MM-DD. */
function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function dayStart(day: string, offsetDays = 0): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d + offsetDays).getTime();
}

function addDays(day: string, days: number): string {
  return localDay(dayStart(day, days));
}

/**
 * Antigravity CLI token activity (statusLine bridge), on the same row shape.
 * The observation horizon is the CLI section's `lastObservedAt`, never the
 * snapshot's `generatedAt`.
 *
 * - **Lifetime** (`from=0`, `to` after `lastObservedAt`): the all-time
 *   totals, per-model split and count of CLI sessions seen are exact.
 * - **Date slice** (anything else): tokens are summed from the daily buckets
 *   of the complete local days in `[from, to)`, with `to` the next local
 *   midnight. Partial days are dropped. The series is sparse, and the History
 *   view shows a missing day as "No observation", so a slice with no bucket
 *   is null, never 0. A bucket that is present counts even when it holds 0.
 *   A slice that reaches into tracked days the 90-day series no longer
 *   exports is null rather than an undercount. Sessions are null: the
 *   collector dates a CLI session by first sight, which can come after it
 *   actually started, so starts can't be counted per slice.
 *
 * Desktop/IDE conversations and agent steps are not sessions or tool calls,
 * and the CLI's latest-session cost estimate is not a period cost. Those
 * stay null.
 */
export function antigravityActivity(range: ActivityRange, analytics: AntigravityAnalytics | null, combinedModels?: Map<string, number>): ProviderActivityRow {
  const row = emptyActivityRow();
  const cli = analytics?.cli;
  if (!cli) return row;

  const lastObserved = Date.parse(cli.lastObservedAt);
  if (range.from === 0 && range.to > lastObserved) {
    row.sessions = cli.sessions;
    row.inputTokens = cli.totals.inputTokens;
    row.outputTokens = cli.totals.outputTokens;
    row.topModel = topByTokens(cli.byModel.map((m) => ({ model: m.model, tokens: m.inputTokens + m.outputTokens })));
    for (const model of cli.byModel) combinedModels?.set(model.model, (combinedModels.get(model.model) ?? 0) + model.inputTokens + model.outputTokens);
    return row;
  }

  // Complete local days in [from, to): start >= from and next midnight <= to.
  const fromDay = localDay(range.from);
  const firstDay = dayStart(fromDay) === range.from ? fromDay : addDays(fromDay, 1);
  const observedDay = localDay(lastObserved);
  const lastDay = addDays(localDay(range.to), -1);
  if (firstDay > lastDay) return row;

  const trackedDay = localDay(Date.parse(cli.trackingSince));
  const latestBucket = cli.daily.reduce<string | null>((max, b) => (max === null || b.date > max ? b.date : max), null);
  const windowStart = latestBucket ? addDays(latestBucket, -(ANTIGRAVITY_DAILY_DAYS - 1)) : trackedDay;
  // Tracked, but no longer in the exported series: summing would undercount.
  if (trackedDay < windowStart && firstDay < windowStart && lastDay >= trackedDay) return row;

  const buckets = cli.daily.filter((b) => b.date >= firstDay && b.date <= lastDay && b.date <= observedDay);
  if (buckets.length === 0) return row; // no observation in this slice

  const models = new Map<string, number>();
  row.inputTokens = 0;
  row.outputTokens = 0;
  for (const bucket of buckets) {
    row.inputTokens += bucket.inputTokens;
    row.outputTokens += bucket.outputTokens;
    for (const m of bucket.models) models.set(m.model, (models.get(m.model) ?? 0) + m.inputTokens + m.outputTokens);
  }
  row.topModel = topByTokens([...models].map(([model, tokens]) => ({ model, tokens })));
  for (const [model, tokens] of models) combinedModels?.set(model, (combinedModels.get(model) ?? 0) + tokens);
  return row;
}

// --- assembly -------------------------------------------------------------

export interface ProviderActivitySources {
  db: (range: ActivityRange, provider: DbProvider) => ProviderActivityRow;
  antigravity: () => AntigravityAnalytics | null;
  grok: (range: ActivityRange) => ProviderActivityRow;
}

const defaultSources: ProviderActivitySources = {
  db: dbProviderActivity,
  antigravity: readAntigravityAnalytics,
  grok: range => {
    let local: ReturnType<typeof loadGrokSessions> = null;
    try { local = loadGrokSessions(); } catch { /* Remote snapshots can still be read. */ }
    const remote = remoteGrokInputs();
    return local === null && remote.length === 0 ? emptyActivityRow() : readGrokActivityFrom([...(local ?? []), ...remote], range);
  },
};

function settle(provider: ActivityProvider, read: () => ProviderActivityRow): ProviderActivityRow {
  try {
    return read();
  } catch (error) {
    // One unavailable source must not hide the others.
    console.error(`[provider-activity] ${provider} unavailable:`, error instanceof Error ? error.message : error);
    return emptyActivityRow();
  }
}

/** One row per requested provider. A failing source yields an all-null row, never a thrown error. */
export function getProviderActivity(
  range: ActivityRange,
  providers: readonly ActivityProvider[],
  sources: ProviderActivitySources = defaultSources,
): ProviderActivityRows {
  const rows: ProviderActivityRows = {};
  for (const provider of providers) {
    rows[provider] = settle(provider, () => {
      switch (provider) {
        case "anthropic":
        case "openai":
          return sources.db(range, provider);
        case "antigravity":
          if (sources !== defaultSources) return antigravityActivity(range, sources.antigravity());
          {
            let local: AntigravityAnalytics | null = null;
            try { local = sources.antigravity(); } catch { /* Remote snapshots can still be read. */ }
            const remote = remoteAntigravity();
            const combinedModels = new Map<string, number>();
            const merged = [local, ...remote.map(row => row.analytics)]
              .filter((analytics): analytics is AntigravityAnalytics => analytics !== null)
              .map(analytics => antigravityActivity(range, analytics, combinedModels))
              .reduce(mergeActivityRows, emptyActivityRow());
            merged.topModel = topByTokens([...combinedModels].map(([model, tokens]) => ({ model, tokens })));
            return merged;
          }
        case "grok":
          // Grok Build's local session store (see grok-sessions.ts).
          return sources.grok(range);
      }
    });
  }
  return rows;
}
