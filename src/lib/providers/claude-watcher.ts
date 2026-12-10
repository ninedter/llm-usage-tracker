import { existsSync, readdirSync, statSync, type Dirent } from "node:fs";
import { join, relative, sep } from "node:path";
import { getSetting, setSetting } from "@/lib/db";
import { claudeProjectsRoot, drainNudgedTranscripts } from "@/lib/telemetry/claude-calls";
import { ingestClaudeFile, LIVE_WINDOW_MS, sessionGroupFiles, type IngestResult } from "@/lib/telemetry/claude-ingest";
import { getFileIngest } from "@/lib/telemetry/store";

const DAY_MS = 86_400_000;
const CUTOVER_KEY = "claude_calls_cutover_at";
// Same session-file shapes claude-ingest.ts resolves. A main transcript is
// `<slug>/<uuid>.jsonl`; subagent transcripts are `agent-*.jsonl` under `<slug>/<uuid>/`.
const SESSION_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
const UUID_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_FILE_RE = /^agent-.+\.jsonl$/;

export const TAIL_INTERVAL_MS = 2_000;
export const DISCOVERY_INTERVAL_MS = 60_000;
export const TICK_BYTE_BUDGET = 16 * 1024 * 1024; // every read in one tick
export const LIVE_RESERVE_BYTES = 4 * 1024 * 1024; // the share of a tick history may never use
export const LIVE_SLICE_BYTES = 1024 * 1024; // a live file further behind than this gets a provisional tail read and its backlog joins the history queue

// One reader per file per process. A route bundle and instrumentation can load
// separate copies of this module; concurrent readers would duplicate continued previews (ruling T5-c3/c5).
const readersKey = Symbol.for("llm-usage-tracker.claude-file-readers");
const readerGlobals = globalThis as typeof globalThis & Record<symbol, Set<string> | undefined>;
const readers = readerGlobals[readersKey] ??= new Set<string>();

export interface TranscriptFile {
  path: string;
  size: number;
  mtimeMs: number; // whole milliseconds, as stored in file_ingest.mtime_ms
}

export interface ClaudeTailer {
  discover(now: number): number;
  tick(now: number): { files: string[]; bytes: number };
}

/**
 * Claude Code's transcript root (CLAUDE_PROJECTS_DIR, else ~/.claude/projects).
 * Null when absent — the app runs without Claude token tracking, exactly like
 * codexHome() degrading when the user never ran `codex`. In Docker the host
 * dir is bind-mounted read-only; we never write to it.
 */
export function claudeProjectsDir(): string | null {
  const dir = claudeProjectsRoot();
  return existsSync(dir) ? dir : null;
}

function statTranscript(path: string): TranscriptFile | null {
  try {
    const st = statSync(path);
    return st.isFile() ? { path, size: st.size, mtimeMs: Math.floor(st.mtimeMs) } : null;
  } catch {
    return null; // deleted between readdir and stat — skip
  }
}

function collectAgentFiles(dir: string, out: TranscriptFile[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // unreadable dir — skip rather than fail the sweep
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectAgentFiles(full, out);
    else if (entry.isFile() && AGENT_FILE_RE.test(entry.name)) {
      const file = statTranscript(full);
      if (file) out.push(file);
    }
  }
}

/** Main transcripts and `agent-*.jsonl` files under `projectsDir`, oldest mtime first. Nothing else. */
export function discoverTranscriptFiles(projectsDir: string): TranscriptFile[] {
  const found: TranscriptFile[] = [];
  let projects: Dirent[];
  try {
    projects = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectPath = join(projectsDir, project.name);
    let entries: Dirent[];
    try {
      entries = readdirSync(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(projectPath, entry.name);
      if (entry.isFile() && SESSION_FILE_RE.test(entry.name)) {
        const file = statTranscript(full);
        if (file) found.push(file);
      } else if (entry.isDirectory() && UUID_DIR_RE.test(entry.name)) {
        collectAgentFiles(full, found);
      }
    }
  }
  found.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return found;
}

/** The cutover instant, stored once. Later calls keep the first value. */
export function claudeCutoverAt(now: number): number {
  const stored = getSetting(CUTOVER_KEY);
  if (stored !== null) {
    const parsed = Number(stored);
    if (Number.isFinite(parsed)) return parsed;
  }
  setSetting(CUTOVER_KEY, String(now));
  return now;
}

function isMainTranscript(projectsDir: string, filePath: string): boolean {
  const rel = relative(projectsDir, filePath);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) return false;
  const parts = rel.split(sep);
  return parts.length === 2 && SESSION_FILE_RE.test(parts[1]);
}

/** `retention_days` defaults to 30, same as runRetentionIfDue. Null when retention is off or the day count is unusable. */
function retentionFloorAt(now: number): number | null {
  if (getSetting("retention_enabled") !== "1") return null;
  const days = parseInt(getSetting("retention_days") || "30", 10);
  if (!Number.isFinite(days) || days <= 0) return null;
  return now - days * DAY_MS;
}

/** Ingest error results are logged by status only — never the path or the message (ruling T5-c5). */
function logIngestError(): void {
  console.error("[claude-watcher] error");
}

function logThrown(err: unknown): void {
  const code = typeof err === "object" && err !== null && "code" in err && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : "error";
  console.error(`[claude-watcher] ${code}`);
}

export function createClaudeTailer(
  projectsDir: string,
  opts: { cutoverAt: number; budgetBytes?: number; liveReserveBytes?: number; liveSliceBytes?: number },
): ClaudeTailer {
  const budgetBytes = opts.budgetBytes ?? TICK_BYTE_BUDGET;
  const reserveBytes = opts.liveReserveBytes ?? LIVE_RESERVE_BYTES;
  const sliceBytes = opts.liveSliceBytes ?? LIVE_SLICE_BYTES;
  const active = new Map<string, number>();
  const history: string[] = [];
  let liveStart = 0;

  const enqueue = (path: string, front: boolean): void => {
    const at = history.indexOf(path);
    if (!front) {
      if (at === -1) history.push(path);
      return;
    }
    if (at === 0) return;
    if (at > 0) history.splice(at, 1);
    history.unshift(path);
  };

  const read = (
    path: string,
    now: number,
    limits: { maxBytes: number; tailBytes?: number },
    retentionFloor: number | null,
  ): IngestResult | "busy" => {
    if (readers.has(path)) return "busy";
    readers.add(path);
    try {
      const result = ingestClaudeFile(path, {
        projectsDir,
        cutoverAt: opts.cutoverAt,
        now,
        maxBytes: limits.maxBytes,
        tailBytes: limits.tailBytes,
        retentionFloor,
      });
      if (result.status === "error") logIngestError();
      return result;
    } finally {
      readers.delete(path);
    }
  };

  return {
    discover(now: number): number {
      // File age never decides retention: every read passes retentionFloor and Task 9 decides per session.
      for (const entry of discoverTranscriptFiles(projectsDir)) {
        if (now - entry.mtimeMs < LIVE_WINDOW_MS) {
          if (!active.has(entry.path)) active.set(entry.path, now); // an existing entry keeps its time
          continue;
        }
        const cursor = getFileIngest("anthropic", entry.path);
        const dirty = cursor === null
          || cursor.status === "active"
          || cursor.file_size !== entry.size
          || cursor.mtime_ms !== entry.mtimeMs;
        if (dirty) enqueue(entry.path, false);
      }
      return active.size + history.length;
    },

    tick(now: number): { files: string[]; bytes: number } {
      const budget = budgetBytes;
      const reserve = reserveBytes;
      const slice = sliceBytes;
      const retentionFloor = retentionFloorAt(now);
      const files: string[] = [];
      let used = 0;

      for (const path of drainNudgedTranscripts()) active.set(path, now);

      // A new subagent of an active main transcript is tailed within this tick.
      for (const path of [...active.keys()]) {
        if (!isMainTranscript(projectsDir, path)) continue;
        for (const file of sessionGroupFiles(path)) {
          if (active.has(file)) continue;
          const stat = statTranscript(file);
          if (stat && now - stat.mtimeMs < LIVE_WINDOW_MS) active.set(file, now);
        }
      }

      const paths = [...active.keys()];
      const count = paths.length;
      if (count > 0) {
        const start = liveStart % count;
        liveStart++;
        for (let i = 0; i < count && used < budget; i++) {
          const path = paths[(start + i) % count];
          const seen = active.get(path);
          if (seen === undefined || now - seen >= LIVE_WINDOW_MS) continue;
          const stat = statTranscript(path);
          const cursor = getFileIngest("anthropic", path);
          const unread = stat === null ? 0 : stat.size - (cursor?.byte_offset ?? 0);
          const result = unread <= slice
            ? read(path, now, { maxBytes: slice }, retentionFloor)
            : read(path, now, { maxBytes: 0, tailBytes: slice }, retentionFloor);
          if (unread > slice) enqueue(path, true);
          if (result === "busy") continue;
          used += result.bytesRead;
          if (result.bytesRead > 0) files.push(path);
          if (result.progressed) active.set(path, now);
        }
      }
      for (const [path, seen] of [...active]) {
        if (now - seen >= LIVE_WINDOW_MS) active.delete(path);
      }

      let left = budget - Math.max(used, reserve);
      while (left > 0 && history.length > 0) {
        const head = history[0];
        const result = read(head, now, { maxBytes: left }, retentionFloor);
        if (result === "busy") break;
        used += result.bytesRead;
        left -= result.bytesRead;
        if (result.bytesRead > 0) files.push(head);
        if (result.remaining === 0 || result.status !== "ok" || result.bytesRead === 0) history.shift();
      }

      return { files, bytes: used };
    },
  };
}

/**
 * Backfill recent transcript history, then tail growth.
 *
 * Polling (not fs.watch) is deliberate, same as the codex watcher: fs.watch
 * doesn't reliably deliver events for Docker bind-mounts of macOS host dirs.
 * The backfill is deferred off the boot path so /api/live health probes never
 * wait on a first-run parse of months of transcripts.
 */
export function startClaudeUsageWatcher(opts?: { tailMs?: number; discoveryMs?: number }): () => void {
  const dir = claudeProjectsDir();
  if (!dir) {
    console.log("[claude-watcher] no Claude projects dir — Claude token tracking disabled");
    return () => {};
  }

  const tailMs = opts?.tailMs ?? TAIL_INTERVAL_MS;
  const discoveryMs = opts?.discoveryMs ?? DISCOVERY_INTERVAL_MS;
  const tailer = createClaudeTailer(dir, { cutoverAt: claudeCutoverAt(Date.now()) });
  let running = false;
  let discoverTimer: ReturnType<typeof setInterval> | null = null;

  const run = (fn: () => void): void => {
    if (running) return; // a slow sweep must not overlap itself
    running = true;
    try {
      fn();
    } catch (err) {
      logThrown(err);
    } finally {
      running = false;
    }
  };

  const firstDiscover = setTimeout(() => {
    run(() => { tailer.discover(Date.now()); });
    discoverTimer = setInterval(() => run(() => { tailer.discover(Date.now()); }), discoveryMs);
    discoverTimer.unref?.();
  }, 2_000);
  firstDiscover.unref?.();

  const tickTimer = setInterval(() => run(() => { tailer.tick(Date.now()); }), tailMs);
  tickTimer.unref?.();

  return () => {
    clearTimeout(firstDiscover);
    if (discoverTimer) clearInterval(discoverTimer);
    clearInterval(tickTimer);
  };
}
