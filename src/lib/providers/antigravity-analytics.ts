import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AntigravityHistorySource } from "@/types";

/**
 * Antigravity analytics, normalized server-side from the collector's
 * `analytics.json` (integrations/antigravity/collector.py).
 *
 * Every number here is either read from Antigravity's own local data or is a
 * de-duplicated delta of a counter Antigravity reports. Nothing is inferred:
 * there is no cost (except the CLI's own estimate), throughput, latency or
 * TTFT field by design. Identifiers, titles, prompts and paths never reach
 * this file, and the reader re-validates everything anyway.
 */

export interface AntigravityTokenCount {
  inputTokens: number;
  outputTokens: number;
}

export interface AntigravityModelTokens extends AntigravityTokenCount {
  model: string;
  /** Number of CLI sessions that contributed attributed tokens to this model. */
  sessions: number;
}

export type AntigravitySurface = AntigravityHistorySource["surface"];
export type AntigravitySourceState = AntigravityHistorySource["state"];

export interface AntigravityHistoryDay {
  /** Host-local calendar date, YYYY-MM-DD. */
  date: string;
  /** Step deltas the watcher observed, dated by the conversation's last-modified time. */
  observedSteps: number;
  /** Pre-tracking steps, all placed on the conversation's last-activity day (estimate). */
  baselineSteps: number;
  activeConversations: number;
}

export interface AntigravityCliDay extends AntigravityTokenCount {
  date: string;
  unattributed: AntigravityTokenCount;
  models: Array<{ model: string } & AntigravityTokenCount>;
}

export interface AntigravityAnalytics {
  source?: { machineId: string; label: string | null };
  schemaVersion: 1;
  generatedAt: string;
  dayBoundary: "host-local";
  /** Conversation/step analytics from App + IDE + CLI summary databases. Desktop-only users get this. */
  history: {
    trackingSince: string | null;
    lastActivity: string | null;
    conversations: number;
    steps: number;
    surfaces: AntigravityHistorySource[];
    /** Sparse, ascending, at most 90 days ending at the latest recorded day. */
    daily: AntigravityHistoryDay[];
  } | null;
  /** Token analytics from the CLI statusLine bridge; null until it has recorded something. */
  cli: {
    trackingSince: string;
    lastObservedAt: string;
    sessions: number;
    totals: AntigravityTokenCount;
    /** Only deltas whose interval began and ended on the same model. */
    byModel: AntigravityModelTokens[];
    /** Model switched inside an interval, or a session first seen mid-way. */
    unattributed: AntigravityTokenCount;
    daily: AntigravityCliDay[];
    /** From the statusLine's `context_window.current_usage`; fields are null when not reported. */
    lastCall: {
      model: string | null;
      inputTokens: number | null;
      outputTokens: number | null;
      cacheReadTokens: number | null;
      cacheWriteTokens: number | null;
      observedAt: string;
    } | null;
    context: { usedPercent: number | null; windowSize: number | null; observedAt: string } | null;
    /** The CLI's own `cost.total_usd` estimate for the latest session, when it reports one. Not billing. */
    estimatedCostUsd: number | null;
    quality: {
      statuslinesProcessed: number;
      duplicatesIgnored: number;
      replaysIgnored: number;
      resetsDetected: number;
      untrackedPayloads: number;
    };
  } | null;
  limitations: string[];
  warnings: string[];
}

const FILE_NAME = "analytics.json";
const MAX_FILE_BYTES = 512 * 1024;
const MAX_COUNT = 1_000_000_000_000;
const MAX_COST_USD = 1_000_000;
const MAX_DAYS = 400;
const MAX_MODELS = 64;
const MAX_DAY_MODELS = 32;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._:/()+-]{0,63}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SURFACES: readonly AntigravitySurface[] = ["app", "ide", "cli"];
const STATES: readonly AntigravitySourceState[] = ["ok", "empty", "unreadable"];
const QUALITY_KEYS = ["statuslinesProcessed", "duplicatesIgnored", "replaysIgnored", "resetsDetected", "untrackedPayloads"] as const;

/** Collector warning codes → fixed public sentences. Unknown codes are dropped. */
const WARNING_MESSAGES: Record<string, string> = {
  "source_unreadable:app": "The Antigravity App conversation history could not be read, so its counts are left out.",
  "source_unreadable:ide": "The Antigravity IDE conversation history could not be read, so its counts are left out.",
  "source_unreadable:cli": "The Antigravity CLI conversation history could not be read, so its counts are left out.",
  models_truncated: "More models were used than the snapshot can list, so the smallest were left out.",
};
const SECTION_WARNING = {
  history: "The Antigravity history analytics were malformed and were ignored.",
  cli: "The Antigravity CLI token analytics were malformed and were ignored.",
};
const NEWER_COLLECTOR = "This analytics snapshot came from a newer collector, so only the known fields are shown.";

export const ANTIGRAVITY_LIMITATIONS = {
  noInferredMetrics:
    "Antigravity does not record billing, throughput, latency or time-to-first-token locally, so none of these are shown.",
  historyStepsOnly: "Desktop and IDE conversations expose step counts only, not tokens or models.",
  historyBaseline:
    "Steps from before tracking began are all placed on each conversation's last-activity day. Steps seen afterwards are dated when the collector saw them change.",
  dayWindow: "Days follow the collector host's local calendar. Each series covers at most 90 days, ending at its latest recorded day.",
  cliScope:
    "Token totals cover only Antigravity CLI sessions seen by the statusLine bridge since tracking began. Each total is dated when its status update arrived, not per request.",
  cliAttribution:
    "Tokens are assigned to a model only when an interval started and ended on that model. Everything else is listed as unattributed.",
  cliCache: "Cache read and write tokens are available only for the most recent call.",
  cliCost: "Estimated cost is the CLI's own estimate for its latest session. It is not billing.",
  cliMissing:
    "Token and model metrics need the Antigravity CLI statusLine bridge. Without it, only conversation and step activity is shown.",
} as const;

/** Map a collector warning code to its fixed public sentence; unknown or legacy free-text entries yield null. */
export function antigravityWarningMessage(code: unknown): string | null {
  return typeof code === "string" && Object.hasOwn(WARNING_MESSAGES, code) ? WARNING_MESSAGES[code] : null;
}

class Invalid extends Error {}

export function antigravityUsageDirectory(): string {
  return process.env.ANTIGRAVITY_USAGE_DIR || join(homedir(), ".llm-usage-tracker", "antigravity");
}

/**
 * Read a published snapshot without trusting the file.
 *
 * - Missing (ENOENT, including a missing directory) → null.
 * - Anything else that is not a small regular file → throws `new Error(unreadable)`:
 *   permission errors, directories, FIFOs/sockets/devices (O_NONBLOCK keeps a
 *   named pipe from blocking the open), symlinked final components
 *   (O_NOFOLLOW), and files over `maxBytes`. The size comes from fstat on the
 *   open descriptor and at most `maxBytes + 1` bytes are ever allocated, so a
 *   file that grows after fstat cannot exhaust memory.
 */
export function readBoundedSnapshot(path: string, maxBytes: number, unreadable: string): string | null {
  let fd: number;
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
  try {
    fd = openSync(path, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(unreadable);
    // VirtioFS can retain a stale entry after the host atomically replaces the file.
    try {
      readdirSync(dirname(path));
    } catch {
      // The retry still determines whether the snapshot is missing or unreadable.
    }
    try {
      fd = openSync(path, flags);
    } catch (retryError) {
      if ((retryError as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(unreadable);
    }
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error(unreadable);
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes) + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytes = readSync(fd, buffer, length, buffer.length - length, length);
      if (bytes === 0) break;
      length += bytes;
    }
    if (length > maxBytes) throw new Error(unreadable);
    return buffer.toString("utf8", 0, length);
  } catch {
    throw new Error(unreadable);
  } finally {
    closeSync(fd);
  }
}

function record(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new Invalid();
}

function count(value: unknown, maximum = MAX_COUNT): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maximum) return value;
  throw new Invalid();
}

function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null || value === undefined ? null : parse(value);
}

function percent(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100) return value;
  throw new Invalid();
}

function cost(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_COST_USD) return value;
  throw new Invalid();
}

function timestamp(value: unknown): string {
  if (typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value))) return value;
  throw new Invalid();
}

function day(value: unknown): string {
  if (typeof value === "string" && DATE_PATTERN.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`))) return value;
  throw new Invalid();
}

function model(value: unknown): string {
  if (typeof value === "string" && MODEL_PATTERN.test(value)) return value;
  throw new Invalid();
}

function list<T>(value: unknown, maximum: number, parse: (value: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > maximum) throw new Invalid();
  return value.map(parse);
}

function oneOf<T extends string>(value: unknown, options: readonly T[]): T {
  if (typeof value === "string" && (options as readonly string[]).includes(value)) return value as T;
  throw new Invalid();
}

function tokens(value: unknown): AntigravityTokenCount {
  const source = record(value);
  return { inputTokens: count(source.inputTokens), outputTokens: count(source.outputTokens) };
}

export function parseAntigravitySurfaces(value: unknown): AntigravityHistorySource[] {
  return list(value, SURFACES.length, (entry) => {
    const source = record(entry);
    return {
      surface: oneOf(source.surface, SURFACES),
      state: oneOf(source.state, STATES),
      conversations: count(source.conversations),
      steps: count(source.steps),
    };
  });
}

function parseHistory(value: unknown): NonNullable<AntigravityAnalytics["history"]> {
  const source = record(value);
  return {
    trackingSince: nullable(source.trackingSince, timestamp),
    lastActivity: nullable(source.lastActivity, timestamp),
    conversations: count(source.conversations),
    steps: count(source.steps),
    surfaces: parseAntigravitySurfaces(source.surfaces),
    daily: list(source.daily, MAX_DAYS, (entry) => {
      const bucket = record(entry);
      return {
        date: day(bucket.date),
        observedSteps: count(bucket.observedSteps),
        baselineSteps: count(bucket.baselineSteps),
        activeConversations: count(bucket.activeConversations),
      };
    }),
  };
}

function parseCli(value: unknown): NonNullable<AntigravityAnalytics["cli"]> {
  const source = record(value);
  const quality = record(source.quality);
  return {
    trackingSince: timestamp(source.trackingSince),
    lastObservedAt: timestamp(source.lastObservedAt),
    sessions: count(source.sessions),
    totals: tokens(source.totals),
    byModel: list(source.byModel, MAX_MODELS, (entry) => {
      const row = record(entry);
      return { model: model(row.model), ...tokens(row), sessions: count(row.sessions) };
    }),
    unattributed: tokens(source.unattributed),
    daily: list(source.daily, MAX_DAYS, (entry) => {
      const bucket = record(entry);
      return {
        date: day(bucket.date),
        ...tokens(bucket),
        unattributed: tokens(bucket.unattributed),
        models: list(bucket.models, MAX_DAY_MODELS, (item) => ({ model: model(record(item).model), ...tokens(item) })),
      };
    }),
    lastCall: nullable(source.lastCall, (raw) => {
      const call = record(raw);
      return {
        model: nullable(call.model, model),
        inputTokens: nullable(call.inputTokens, count),
        outputTokens: nullable(call.outputTokens, count),
        cacheReadTokens: nullable(call.cacheReadTokens, count),
        cacheWriteTokens: nullable(call.cacheWriteTokens, count),
        observedAt: timestamp(call.observedAt),
      };
    }),
    context: nullable(source.context, (raw) => {
      const context = record(raw);
      return {
        usedPercent: nullable(context.usedPercent, percent),
        windowSize: nullable(context.windowSize, count),
        observedAt: timestamp(context.observedAt),
      };
    }),
    // Absent in snapshots written before the field existed: treat as not reported.
    estimatedCostUsd: nullable(source.estimatedCostUsd, cost),
    quality: Object.fromEntries(
      QUALITY_KEYS.map((key) => [key, quality[key] === undefined ? 0 : count(quality[key])])
    ) as NonNullable<AntigravityAnalytics["cli"]>["quality"],
  };
}

function section<T>(value: unknown, parse: (value: unknown) => T, warning: string, warnings: string[]): T | null {
  if (value === null || value === undefined) return null;
  try {
    return parse(value);
  } catch {
    warnings.push(warning);
    return null;
  }
}

function limitations(history: AntigravityAnalytics["history"], cli: AntigravityAnalytics["cli"]): string[] {
  const items: string[] = [ANTIGRAVITY_LIMITATIONS.noInferredMetrics];
  if (history) items.push(ANTIGRAVITY_LIMITATIONS.historyStepsOnly, ANTIGRAVITY_LIMITATIONS.historyBaseline);
  if (history || cli) items.push(ANTIGRAVITY_LIMITATIONS.dayWindow);
  if (cli) {
    items.push(ANTIGRAVITY_LIMITATIONS.cliScope, ANTIGRAVITY_LIMITATIONS.cliAttribution, ANTIGRAVITY_LIMITATIONS.cliCache);
    if (cli.estimatedCostUsd !== null) items.push(ANTIGRAVITY_LIMITATIONS.cliCost);
  } else {
    items.push(ANTIGRAVITY_LIMITATIONS.cliMissing);
  }
  return items;
}

/** Validate an already-parsed analytics document. Exported for tests and callers holding JSON. */
export function normalizeAntigravityAnalytics(raw: unknown): AntigravityAnalytics {
  let source: Record<string, unknown>;
  let version: number;
  let generatedAt: string;
  try {
    source = record(raw);
    version = count(source.schemaVersion, 1_000);
    generatedAt = timestamp(source.generatedAt);
    if (version < 1 || source.dayBoundary !== "host-local") throw new Invalid();
  } catch {
    throw new Error("Antigravity analytics snapshot is invalid");
  }
  const warnings: string[] = [];
  if (version > 1) warnings.push(NEWER_COLLECTOR);
  const history = section(source.history, parseHistory, SECTION_WARNING.history, warnings);
  const cli = section(source.cli, parseCli, SECTION_WARNING.cli, warnings);
  const codes = Array.isArray(source.warnings) ? source.warnings.slice(0, 32) : [];
  for (const code of codes) {
    const message = antigravityWarningMessage(code);
    if (message && !warnings.includes(message)) warnings.push(message);
  }
  return { schemaVersion: 1, generatedAt, dayBoundary: "host-local", history, cli, limitations: limitations(history, cli), warnings };
}

/**
 * Read `<ANTIGRAVITY_USAGE_DIR>/analytics.json`.
 * Returns null when the collector has not written it yet. Throws a sanitized
 * error when the file is unreadable, oversized, not JSON or structurally
 * invalid at the top level. A malformed section is dropped with a warning
 * instead of failing the whole response.
 */
export function readAntigravityAnalytics(): AntigravityAnalytics | null {
  const unreadable = "Antigravity analytics snapshot is unreadable";
  const raw = readBoundedSnapshot(join(antigravityUsageDirectory(), FILE_NAME), MAX_FILE_BYTES, unreadable);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(unreadable);
  }
  return normalizeAntigravityAnalytics(parsed);
}
