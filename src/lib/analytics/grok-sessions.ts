import { createHash } from "node:crypto";
import { lstatSync, opendirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { readBoundedSnapshot } from "@/lib/providers/antigravity-analytics";
import { remoteGrokInputs } from "@/lib/sync/snapshots";
import type { ActivityRange, ProviderActivityRow } from "./provider-activity";
import {
  compareSessionRecords,
  emptySessionSource,
  type SessionDay,
  type SessionModel,
  type SessionQuery,
  type SessionRecord,
  type SessionSource,
  type SessionTool,
} from "./session-types";

/**
 * Historical Grok Build activity from the local, read-only session store
 * (`GROK_SESSIONS_DIR`, default `~/.grok/sessions`). Each
 * `<project>/<session>/` directory is one session. A single bounded pass
 * feeds both the comparison row (readGrokActivity) and the session analysis
 * (readGrokSessionSource).
 *
 * Reads only structural keys and numbers from three files:
 * - `summary.json` `created_at`: the session start, counted when it is in
 *   `[from, to)`.
 * - `usage.json` `turns[]`: per-turn deltas (each turn has `turnCount` 1,
 *   and the turns sum to the `session` aggregate). Tokens and the per-model
 *   split come from turns whose `endedAt` is in the range, so an older
 *   session's in-range turns count. Input is fresh input,
 *   `inputTokens - cachedReadTokens`, because the hub keeps cache reads
 *   separate for every provider. The cumulative aggregate is used only as a
 *   consistency check, never added. No `usage.json` means no completed turn,
 *   which is a recorded zero.
 * - `events.jsonl` `tool_started`/`tool_completed` markers: tool calls by
 *   safe tool name, recorded `success`/`error` outcomes, and `duration_ms`.
 *
 * Never returned: session ids, paths, prompts, summaries or other free text.
 * Records are keyed by a digest; labels are model names or fixed wording.
 * Cost is null: `costUsdTicks` is Grok's own price under a subscription, in
 * an unverified unit. Session duration and per-call latency are null: there
 * is no session end and no per-call timing. A session whose data can't be
 * read makes the affected metric null, unless its timestamps prove it lies
 * outside the range.
 */

const MAX_PROJECTS = 512;
const MAX_SESSIONS = 5000;
const MAX_SUMMARY_BYTES = 256 * 1024;
const MAX_USAGE_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS_BYTES = 32 * 1024 * 1024;
const MAX_TURNS = 100_000;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9 ._:/()+-]{0,63}$/;
const TOOL = /^[a-z\d][a-z\d_.:-]{0,95}$/i; // same rule as the live Grok reader
const OTHER_TOOL = "other";
const UNREADABLE = "Grok session data is unreadable";
const TOO_MANY = "Too many Grok sessions to summarize";

const grokRoot = () => process.env.GROK_SESSIONS_DIR || join(homedir(), ".grok", "sessions");
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";
const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);

function time(value: unknown): number | null {
  if (typeof value !== "string" || value.length > 64) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const latest = (...values: Array<number | null>) =>
  values.reduce<number | null>((max, v) => (v === null ? max : max === null || v > max ? v : max), null);

/** Host-local calendar day, YYYY-MM-DD (the same day key as the other session sources). */
function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

/** Real subdirectories only (symlinks are skipped). Past the limit the totals would be partial, so fail. */
function subdirectories(path: string, limit: number): string[] {
  const dir = opendirSync(path);
  const names: string[] = [];
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (!entry.isDirectory()) continue;
      if (names.length >= limit) throw new Error(TOO_MANY);
      names.push(entry.name);
    }
  } finally {
    dir.closeSync();
  }
  return names;
}

/** mtime of a regular file, or null if absent. Anything else is unreadable. */
function modified(path: string): number | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) throw new Error(UNREADABLE);
    return stat.mtimeMs;
  } catch (e) {
    if (missing(e)) return null;
    throw new Error(UNREADABLE);
  }
}

/** Parsed JSON of a bounded regular file; undefined when the file is absent. */
function json(path: string, maxBytes: number): unknown {
  const raw = readBoundedSnapshot(path, maxBytes, UNREADABLE);
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(UNREADABLE);
  }
}

interface ModelUse {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number | null;
  calls: number | null;
}

export interface Turn {
  at: number;
  /** Fresh input: Grok's inputTokens includes cachedReadTokens, which the hub keeps separate (see codex-rollout.ts). */
  input: number;
  output: number;
  /** As reported, for the consistency check against the session aggregate. */
  reportedInput: number;
  models: ModelUse[];
}

/** Fresh input of a Grok token block, or null when it can't be derived. */
function freshInput(block: Record<string, unknown> | null): number | null {
  const input = count(block?.inputTokens);
  const cached = count(block?.cachedReadTokens);
  return input === null || cached === null || cached > input ? null : input - cached;
}

/** Completed turns, or [] without usage.json. Throws when the file is malformed or inconsistent. */
function readTurns(path: string): Turn[] {
  const parsed = json(path, MAX_USAGE_BYTES);
  if (parsed === undefined) return [];
  const doc = record(parsed);
  if (!doc) throw new Error(UNREADABLE);
  const raw = doc.turns ?? [];
  if (!Array.isArray(raw) || raw.length > MAX_TURNS) throw new Error(UNREADABLE);
  const numbers = new Set<number>();
  const turns = raw.map((entry): Turn => {
    const turn = record(entry);
    const at = time(turn?.endedAt);
    const input = freshInput(turn);
    const reportedInput = count(turn?.inputTokens);
    const output = count(turn?.outputTokens);
    const number = count(turn?.turnNumber);
    // A repeated turn number would be counted twice.
    if (!turn || at === null || input === null || reportedInput === null || output === null || number === null || numbers.has(number)) {
      throw new Error(UNREADABLE);
    }
    numbers.add(number);
    const models: ModelUse[] = [];
    for (const [model, usage] of Object.entries(record(turn.modelUsage) ?? {})) {
      const split = record(usage);
      const modelIn = freshInput(split);
      const modelOut = count(split?.outputTokens);
      if (!MODEL.test(model) || modelIn === null || modelOut === null) continue;
      models.push({
        model, input: modelIn, output: modelOut, cacheRead: count(split?.cachedReadTokens) ?? 0,
        cacheWrite: count(split?.cacheCreationTokens), calls: count(split?.modelCalls),
      });
    }
    return { at, input, output, reportedInput, models };
  });
  // The aggregate may run ahead while a turn is in flight, but completed
  // turns can never exceed it.
  const session = record(doc.session);
  if (session) {
    const totalIn = count(session.inputTokens);
    const totalOut = count(session.outputTokens);
    const sumIn = turns.reduce((acc, t) => acc + t.reportedInput, 0);
    const sumOut = turns.reduce((acc, t) => acc + t.output, 0);
    if (totalIn === null || totalOut === null || sumIn > totalIn || sumOut > totalOut) throw new Error(UNREADABLE);
  }
  return turns;
}

export interface ToolMarker {
  at: number;
  kind: "call" | "success" | "error" | "other";
  /** A safe tool name, or "other". */
  name: string;
  durationMs: number | null;
}

/** Tool markers from events.jsonl, or [] when absent. A malformed tool line (other than a half-written last line) throws. */
function readToolMarkers(path: string): ToolMarker[] {
  const raw = readBoundedSnapshot(path, MAX_EVENTS_BYTES, UNREADABLE);
  if (raw === null) return [];
  const lines = raw.split("\n");
  const markers: ToolMarker[] = [];
  const completed = new Set<string>();
  lines.forEach((line, index) => {
    if (!line.includes('"tool_started"') && !line.includes('"tool_completed"')) return;
    let event: Record<string, unknown> | null;
    try {
      event = record(JSON.parse(line));
    } catch {
      if (index === lines.length - 1) return; // still being appended
      throw new Error(UNREADABLE);
    }
    if (event?.type !== "tool_started" && event?.type !== "tool_completed") return;
    const at = time(event.ts);
    if (at === null) throw new Error(UNREADABLE);
    const name = typeof event.tool_name === "string" && TOOL.test(event.tool_name) ? event.tool_name : OTHER_TOOL;
    if (event.type === "tool_started") {
      markers.push({ at, kind: "call", name, durationMs: null });
      return;
    }
    const id = typeof event.tool_call_id === "string" ? event.tool_call_id : null;
    if (id !== null) {
      if (completed.has(id)) return; // replayed completion
      completed.add(id);
    }
    const kind = event.outcome === "success" ? "success" : event.outcome === "error" ? "error" : "other";
    markers.push({ at, kind, name, durationMs: count(event.duration_ms) });
  });
  return markers;
}

function attempt<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function emptyRow(): ProviderActivityRow {
  return {
    sessions: null, inputTokens: null, outputTokens: null, costUsd: null,
    toolCalls: null, toolSuccessPercent: null, avgSessionMs: null, topModel: null,
  };
}

/** Highest token count first, ties by name; null when nothing is positive. */
function topModel(tokens: Iterable<[string, number]>): string | null {
  let best: [string, number] | null = null;
  for (const entry of tokens) {
    if (entry[1] > 0 && (!best || entry[1] > best[1] || (entry[1] === best[1] && entry[0] < best[0]))) best = entry;
  }
  return best?.[0] ?? null;
}

interface ModelTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number | null;
  calls: number | null;
  /** Fresh input and output by local day of the turn's end. */
  daily: Map<string, { input: number; output: number }>;
}

interface ToolTotals {
  calls: number;
  success: number;
  failed: number;
  durationSum: number;
  durationCount: number;
}

export interface GrokScan {
  activity: ProviderActivityRow;
  /** Sparse, ascending: days with a session start or a completed turn in the range. */
  days: SessionDay[];
  models: SessionModel[];
  /** Unsorted; one per session with a start, turn or tool marker in the range. */
  records: SessionRecord[];
  tools: SessionTool[];
}

/** Digested, structural data only. Null turns/tools mean an unreadable relevant file. */
export interface GrokSessionInput {
  machine: string;
  key: string;
  startedAt: number | null;
  lastActivityAt: number | null;
  headless: boolean;
  turns: Turn[] | null;
  tools: ToolMarker[] | null;
}

/** One bounded filesystem pass. Missing root is distinct from an empty store. */
export function loadGrokSessions(machine = LOCAL_MACHINE_ID): GrokSessionInput[] | null {
  const root = grokRoot();
  let projects: string[];
  try {
    if (!lstatSync(root).isDirectory()) throw new Error(UNREADABLE);
    projects = subdirectories(root, MAX_PROJECTS);
  } catch (e) {
    if (missing(e)) return null;
    throw new Error(e instanceof Error && e.message === TOO_MANY ? TOO_MANY : UNREADABLE);
  }

  const inputs: GrokSessionInput[] = [];
  let budget = MAX_SESSIONS;
  for (const project of projects) {
    let names: string[];
    try {
      names = subdirectories(join(root, project), budget);
    } catch (e) {
      if (missing(e)) continue; // removed while scanning
      throw new Error(e instanceof Error && e.message === TOO_MANY ? TOO_MANY : UNREADABLE);
    }
    budget -= names.length;
    for (const name of names) {
      const dir = join(root, project, name);
      const summary = record(attempt(() => json(join(dir, "summary.json"), MAX_SUMMARY_BYTES)));
      const usagePath = join(dir, "usage.json");
      const eventsPath = join(dir, "events.jsonl");
      const lastActivityAt = latest(
        time(summary?.updated_at), time(summary?.last_active_at),
        attempt(() => modified(usagePath)), attempt(() => modified(eventsPath)),
      );
      inputs.push({
        machine, key: `grok:session:${digest(`${project}\0${name}`)}`,
        startedAt: time(summary?.created_at), lastActivityAt,
        headless: summary?.session_kind === "headless",
        turns: attempt(() => readTurns(usagePath)),
        tools: attempt(() => readToolMarkers(eventsPath)),
      });
    }
  }
  return inputs;
}

/** Compute the same range totals from structural inputs, without filesystem access. */
export function scanGrokInputs(inputs: GrokSessionInput[], range: ActivityRange): GrokScan {

  // null once any relevant session makes the metric unknown.
  let sessions: number | null = 0;
  let input: number | null = 0;
  let output: number | null = 0;
  let calls: number | null = 0;
  let results = 0;
  let failures = 0;
  const models = new Map<string, ModelTotals>();
  const days = new Map<string, { input: number; output: number; sessions: number }>();
  const tools = new Map<string, ToolTotals>();
  const records: SessionRecord[] = [];
  const inRange = (at: number) => at >= range.from && at < range.to;
  const day = (ms: number) => {
    const key = localDay(ms);
    let bucket = days.get(key);
    if (!bucket) days.set(key, (bucket = { input: 0, output: 0, sessions: 0 }));
    return bucket;
  };
  for (const sessionInput of inputs) {
    const created = sessionInput.startedAt;
    const last = sessionInput.lastActivityAt;
    if ((last !== null && last < range.from) || (created !== null && created >= range.to)) continue;

    const startsHere = created !== null && inRange(created);
    if (created === null) sessions = null;
    else if (startsHere) {
      if (sessions !== null) sessions++;
      day(created).sessions++;
    }
    let firstSeen: number | null = null;
    const seen = (at: number) => { if (firstSeen === null || at < firstSeen) firstSeen = at; };

    // Tokens: completed turns that ended in the range.
    const turns = sessionInput.turns;
    let sessionIn: number | null = turns ? 0 : null;
    let sessionOut: number | null = turns ? 0 : null;
    let turnsInRange = 0;
    const sessionModels = new Map<string, number>();
    for (const turn of turns ?? []) {
      if (!inRange(turn.at)) continue;
      turnsInRange++;
      seen(turn.at);
      sessionIn! += turn.input;
      sessionOut! += turn.output;
      const bucket = day(turn.at);
      bucket.input += turn.input;
      bucket.output += turn.output;
      const turnDay = localDay(turn.at);
      for (const use of turn.models) {
        const totals = models.get(use.model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, daily: new Map() };
        totals.input += use.input;
        totals.output += use.output;
        const modelDay = totals.daily.get(turnDay) ?? { input: 0, output: 0 };
        modelDay.input += use.input;
        modelDay.output += use.output;
        totals.daily.set(turnDay, modelDay);
        totals.cacheRead += use.cacheRead;
        totals.cacheWrite = totals.cacheWrite === null || use.cacheWrite === null ? null : totals.cacheWrite + use.cacheWrite;
        totals.calls = totals.calls === null || use.calls === null ? null : totals.calls + use.calls;
        models.set(use.model, totals);
        sessionModels.set(use.model, (sessionModels.get(use.model) ?? 0) + use.input + use.output);
      }
    }
    if (sessionIn === null || sessionOut === null) input = output = null;
    else if (input !== null && output !== null) {
      input += sessionIn;
      output += sessionOut;
    }

    // Tools: calls started and outcomes recorded in the range.
    const markers = sessionInput.tools;
    let sessionCalls: number | null = markers ? 0 : null;
    let markersInRange = 0;
    for (const marker of markers ?? []) {
      if (!inRange(marker.at)) continue;
      markersInRange++;
      seen(marker.at);
      const tool = tools.get(marker.name) ?? { calls: 0, success: 0, failed: 0, durationSum: 0, durationCount: 0 };
      tools.set(marker.name, tool);
      if (marker.kind === "call") {
        sessionCalls!++;
        tool.calls++;
        continue;
      }
      if (marker.durationMs !== null) {
        tool.durationSum += marker.durationMs;
        tool.durationCount++;
      }
      if (marker.kind === "success") { results++; tool.success++; }
      else if (marker.kind === "error") { results++; failures++; tool.failed++; }
    }
    if (sessionCalls === null) calls = null;
    else if (calls !== null) calls += sessionCalls;

    if (!startsHere && turnsInRange === 0 && markersInRange === 0) continue;
    const headless = sessionInput.headless;
    const detail = [
      headless ? "Headless" : null,
      created === null ? "Start time not recorded" : created < range.from ? "Started before this range" : null,
      turnsInRange ? `${plural(turnsInRange, "completed turn")} in range` : null,
    ].filter(Boolean).join(" · ");
    records.push({
      key: sessionInput.key,
      // Inside the date filter: the start when it is in range, otherwise the
      // first in-range activity, so older sessions interleave by when they were active.
      at: startsHere ? created! : firstSeen ?? range.from,
      kind: headless ? "headless_session" : "session",
      label: topModel(sessionModels) ?? "Grok session",
      input: sessionIn,
      output: sessionOut,
      durationMs: null,
      tools: sessionCalls,
      status: null,
      machine: sessionInput.machine,
      detail: detail || undefined,
    });
  }

  const tokensKnown = input !== null;
  const activity: ProviderActivityRow = {
    ...emptyRow(),
    sessions,
    inputTokens: input,
    outputTokens: output,
    toolCalls: calls,
    toolSuccessPercent: calls && results > 0 ? Math.round(((results - failures) / results) * 1000) / 10 : null,
    topModel: tokensKnown ? topModel([...models].map(([model, m]) => [model, m.input + m.output])) : null,
  };

  const tokens = (m: SessionModel) => (m.input ?? 0) + (m.output ?? 0);
  return {
    activity,
    days: [...days]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([date, d]) => ({
        date,
        input: tokensKnown ? d.input : null,
        output: tokensKnown ? d.output : null,
        sessions: sessions === null ? null : d.sessions,
      })),
    models: [...models]
      .map(([model, m]): SessionModel => ({
        model,
        // Daily values can't be null, so an incomplete picture omits them.
        ...(tokensKnown && {
          daily: [...m.daily]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([date, d]) => ({ date, input: d.input, output: d.output })),
        }),
        input: tokensKnown ? m.input : null,
        output: tokensKnown ? m.output : null,
        calls: tokensKnown ? m.calls : null,
        medianMs: null,
        p95Ms: null,
        cacheRead: tokensKnown ? m.cacheRead : null,
        cacheWrite: tokensKnown ? m.cacheWrite : null,
        cost: null,
      }))
      .sort((a, b) => tokens(b) - tokens(a) || (b.calls ?? 0) - (a.calls ?? 0) || a.model.localeCompare(b.model)),
    records,
    // Tool totals would undercount if any relevant event log was unreadable.
    tools: calls === null ? [] : [...tools]
      .map(([toolName, t]): SessionTool => {
        const verified = t.success + t.failed > 0;
        return {
          name: toolName,
          calls: t.calls,
          success: verified ? t.success : null,
          failed: verified ? t.failed : null,
          averageMs: t.durationCount ? Math.round(t.durationSum / t.durationCount) : null,
        };
      })
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
  };
}

/**
 * Grok Build activity for `[from, to)`, on the shared comparison row. All
 * null when the session store doesn't exist. Throws a sanitized error when
 * the store itself can't be read in full.
 */
export function readGrokActivity(range: ActivityRange): ProviderActivityRow {
  const inputs = loadGrokSessions();
  return inputs === null ? emptyRow() : readGrokActivityFrom(inputs, range);
}

export function readGrokActivityFrom(inputs: GrokSessionInput[], range: ActivityRange): ProviderActivityRow {
  return scanGrokInputs(inputs, range).activity;
}

/**
 * Grok Build session analysis for `[query.from, query.to)`, from the same
 * single pass. The activity row is always filled. Each tab gets its own part:
 * - sessions: the top `limit` records by compareSessionRecords, with
 *   `recordCount` as the total before the limit;
 * - tools: per-tool calls and outcomes;
 * - insights and models: days and models.
 *
 * Local files and stored collector snapshots share one bounded compute pass.
 */
export function readGrokSessionSource(query: SessionQuery): SessionSource {
  const source = emptySessionSource("grok");
  const local = !query.machine || query.machine === LOCAL_MACHINE_ID ? attempt(loadGrokSessions) : null;
  const remote = query.machine === LOCAL_MACHINE_ID ? [] : remoteGrokInputs(query.machine);
  return local !== null || remote.length ? readGrokSessionSourceFrom([...(local ?? []), ...remote], query) : source;
}

export function readGrokSessionSourceFrom(inputs: GrokSessionInput[], query: SessionQuery): SessionSource {
  const source = emptySessionSource("grok");
  const scoped = query.machine ? inputs.filter((input) => input.machine === query.machine) : inputs;
  const scan = scanGrokInputs(scoped, { from: query.from, to: query.to });
  source.activity = scan.activity;
  const successful = scan.tools.reduce((sum, tool) => sum + (tool.success ?? 0), 0);
  const failed = scan.tools.reduce((sum, tool) => sum + (tool.failed ?? 0), 0);
  if (successful + failed > 0) source.outcomes = { successful, total: successful + failed };
  if (query.tab === "insights" || query.tab === "models") {
    source.days = scan.days;
    source.models = scan.models;
  }
  if (query.tab === "tools") source.tools = scan.tools;
  if (query.tab === "sessions") {
    const records = scan.records.sort((a, b) => compareSessionRecords(a, b, query.sort, query.order));
    source.recordCount = records.length;
    source.records = records.slice(0, Math.max(0, query.limit));
  }
  return source;
}
