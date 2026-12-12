import { existsSync, readdirSync, statSync } from "fs";
import { homedir } from "os";
import { join, basename } from "path";
import { getSetting, setSetting } from "@/lib/db";
import { snapshotRollout, ingestArchivedRollout, ingestRolloutFile, closeIdleCodexSessions } from "@/lib/providers/codex-ingest";
import { broadcastEvent } from "@/lib/ws";
import { repairLegacyCodexTokenUsage } from "@/lib/providers/codex-legacy-tokens";

const DAY = 86400000;
const DEFAULT_INTERVAL_MS = 4000;
const FULL_SCAN_INTERVAL_MS = 60_000;
// Start the one-time legacy token repair after the startup backfill is under
// way, so it doesn't compete with it for the write lock.
const LEGACY_REPAIR_DELAY_MS = 60_000;

/**
 * Codex CLI's home (CODEX_HOME, else ~/.codex). Returns null when there are no
 * rollout logs to read — the app simply runs without Codex tracking, the same
 * way OpenAIClient.readCodexAuth() degrades when the user never ran `codex`.
 * In Docker the host's ~/.codex is bind-mounted read-only; we never write to it.
 */
export function codexHome(): string | null {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  return ["sessions", "archived_sessions"].some(dir => existsSync(join(home, dir))) ? home : null;
}

function walk(dir: string, suffix: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // unreadable dir — skip rather than fail the sweep
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full, suffix));
    else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(suffix)) out.push(full);
  }
  return out;
}

// rollout-2026-07-14T06-11-23-<uuid>.jsonl → epoch ms for 2026-07-14
function dateFromName(name: string): number | null {
  const m = name.match(/^rollout-(\d{4})-(\d{2})-(\d{2})T/);
  return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`) : null;
}

/**
 * Rollout files worth looking at: those dated within the window, plus any file
 * recently modified (an old-named session that is still being appended to).
 */
export function discoverRolloutFiles(sessionsDir: string, sinceMs: number): string[] {
  return discoverFiles(sessionsDir, sinceMs, ".jsonl");
}

function discoverFiles(dir: string, sinceMs: number, suffix: string) {
  return walk(dir, suffix)
    .filter((f) => {
      if (sinceMs === 0) return true;
      const named = dateFromName(basename(f));
      if (named !== null && named >= sinceMs - DAY) return true;
      try {
        return statSync(f).mtimeMs >= sinceMs;
      } catch {
        return false;
      }
    })
    .sort();
}

// Which directories does this tick need? New rollout files are always created
// under today's YYYY/MM/DD dir, so between full walks (every 60s, catching
// clock skew / unusual layouts) a tick only lists today — and yesterday for
// the first hour after midnight, when a pre-midnight session is still active.
export function scanDirsForTick(nowMs: number, lastFullScanMs: number): "full" | string[] {
  if (nowMs - lastFullScanMs >= FULL_SCAN_INTERVAL_MS) return "full";
  const dirs: string[] = [];
  const day = (d: Date) =>
    `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;
  const now = new Date(nowMs);
  dirs.push(day(now));
  if (now.getHours() === 0) dirs.push(day(new Date(nowMs - 86400000)));
  return dirs;
}

// Capture all discovery boundaries before scheduling any of their bytes. The
// home marker also distinguishes a restart from this machine's first scan.
function snapshot(files: string[], root: string, now: number) {
  const key = `codex_telemetry_cutover:${root}`;
  const previous = getSetting(key);
  const cutover = previous === null ? now : Number(previous);
  if (previous === null) setSetting(key, String(now));
  const ready = new Map<string, boolean>();
  for (const file of files) {
    try {
      ready.set(file, snapshotRollout(file, root, cutover, previous === null));
    } catch (err) {
      console.error(`[codex-watcher] snapshot failed for ${file}:`, err);
    }
  }
  return ready;
}

function readBatch(file: string, root: string, broadcast: boolean, untilByte?: number) {
  try {
    return ingestRolloutFile(file, broadcast ? e => broadcastEvent({ type: "event_created", data: e }) : undefined,
      { root, origin: "live", nowMs: Date.now(), singleBatch: true, untilByte });
  } catch (err) {
    console.error(`[codex-watcher] ingest failed for ${file}:`, err);
    return null;
  }
}

function closeIdle(broadcast: boolean) {
  try {
    const closed = closeIdleCodexSessions();
    if (closed > 0 && broadcast) broadcastEvent({ type: "stats_updated", data: { closed } });
  } catch (err) {
    console.error("[codex-watcher] closing idle sessions failed:", err);
  }
}

export function pollOnce(sessionsDir: string, sinceMs = 0, opts?: { broadcast?: boolean; files?: string[] }): number {
  const files = opts?.files ?? discoverRolloutFiles(sessionsDir, sinceMs);
  const root = process.env.CODEX_HOME || join(homedir(), ".codex");
  let inserted = 0;
  const pending = new Map<string, number>();
  for (const file of snapshot(files, root, Date.now()).keys()) {
    try { pending.set(file, statSync(file).size); }
    catch (err) { console.error(`[codex-watcher] stat failed for ${file}:`, err); }
  }
  for (const [file, end] of pending) {
    pending.delete(file);
    const result = readBatch(file, root, opts?.broadcast ?? false, end);
    inserted += result?.inserted ?? 0;
    if (result?.hasMore) pending.set(file, end);
  }
  closeIdle(opts?.broadcast ?? false);
  return inserted;
}

export function startCodexWatcher(opts?: { intervalMs?: number; backfillDays?: number }): () => void {
  const home = codexHome();
  if (!home) {
    console.log("[codex-watcher] no Codex rollout directories — tracking disabled");
    return () => {};
  }
  const root = home;
  const sessionsDir = join(root, "sessions");
  const since = opts?.backfillDays === undefined ? 0 : Date.now() - opts.backfillDays * DAY;
  let lastFullScan = Date.now();
  const controller = new AbortController();
  const knownFiles = new Set<string>();
  const pending = new Set<string>();
  let scheduled: NodeJS.Immediate | undefined;

  const settledSizes = new Map<string, number>();
  function service(file: string) {
    // Reading the size before ingest avoids losing an append racing this pass.
    // Quiescent history requires only a stat between the minute-long scans.
    try {
      const size = statSync(file).size;
      if (settledSizes.get(file) === size) return;
      const result = readBatch(file, root, true);
      if (!result) return;
      if (result.hasMore) pending.add(file);
      else settledSizes.set(file, size);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[codex-watcher] stat failed for ${file}:`, err);
    }
  }

  function advanceQueue() {
    const file = pending.values().next().value;
    if (!file) return;
    pending.delete(file);
    service(file);
  }

  // One transaction per turn of the event loop. Requeue a long file behind
  // its peers so live polls and other sessions can run between its batches.
  function schedule() {
    if (controller.signal.aborted || scheduled || !pending.size) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      advanceQueue();
      schedule();
    });
    scheduled.unref();
  }

  const archives = new Set<string>();
  let drainingArchives = false;
  async function drainArchives() {
    if (drainingArchives) return;
    drainingArchives = true;
    try {
      for (const path of archives) {
        if (controller.signal.aborted) break;
        try { await ingestArchivedRollout(path, root, Date.now(), controller.signal); }
        catch (err) {
          if (!controller.signal.aborted) console.error(`[codex-watcher] archive ingest failed for ${path}:`, err);
        }
        archives.delete(path);
      }
    } finally { drainingArchives = false; }
  }

  function discover(full: boolean, files: string[]) {
    const added = files.filter(file => !knownFiles.has(file));
    const ready = snapshot(added, root, Date.now());
    if (full) {
      const present = new Set(files);
      for (const file of knownFiles) {
        if (present.has(file)) continue;
        knownFiles.delete(file);
        settledSizes.delete(file);
        pending.delete(file);
      }
      for (const path of discoverFiles(join(root, "archived_sessions"), since, ".jsonl.zst")) archives.add(path);
      void drainArchives();
    }
    for (const [file, hasHistory] of ready) {
      settledSizes.delete(file);
      knownFiles.add(file);
      if (hasHistory) pending.add(file);
    }
  }

  discover(true, discoverRolloutFiles(sessionsDir, since));
  schedule();
  closeIdle(false);
  const startedAt = Date.now();
  let repairStarted = false;
  function maybeRepair() {
    if (repairStarted || Date.now() - startedAt < LEGACY_REPAIR_DELAY_MS) return;
    repairStarted = true;
    repairLegacyCodexTokenUsage(root, { signal: controller.signal })
      .then(summary => { if (summary) console.log("[codex-repair] legacy token usage:", JSON.stringify(summary)); })
      .catch(err => console.error("[codex-repair] failed:", err));
  }
  const timer = setInterval(() => {
    try {
      const plan = scanDirsForTick(Date.now(), lastFullScan);
      if (plan === "full") {
        lastFullScan = Date.now();
        discover(true, discoverRolloutFiles(sessionsDir, since));
      } else {
        discover(false, plan.flatMap(dir => discoverRolloutFiles(join(sessionsDir, dir), since)));
      }
      for (const file of knownFiles) if (!pending.has(file)) service(file);
      advanceQueue();
      schedule();
      closeIdle(true);
      maybeRepair();
    } catch (err) {
      console.error("[codex-watcher] poll failed:", err);
    }
  }, opts?.intervalMs ?? DEFAULT_INTERVAL_MS);
  timer.unref?.();
  return () => {
    controller.abort();
    clearInterval(timer);
    if (scheduled) clearImmediate(scheduled);
  };
}
