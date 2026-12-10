import { getDb, getSession, updateSession } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { maskSecrets } from "@/lib/telemetry/redact";
import type { DbProvider, LaunchInfo } from "@/types";

export const LINK_SKEW_MS = 2_000;
export const MAX_RESUMES = 8;
export type LaunchResult = "stored" | "unchanged" | "parked" | "conflict";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sanitizeLaunch(raw: unknown): LaunchInfo | null {
  if (!isObject(raw)) return null;
  const start = raw.started_at;
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 1e12 || start >= 1e14) return null;

  const launch: LaunchInfo = { started_at: start };
  for (const key of ["claude_pid", "claude_ancestor_pid"] as const) {
    const pid = raw[key];
    if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) launch[key] = pid;
  }
  for (const key of ["claude_code_session_id", "hc_terminal_id", "hc_parent_terminal", "entrypoint", "host", "cwd"] as const) {
    const value = raw[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const text = key === "entrypoint" || key === "host" || key === "cwd" ? maskSecrets(trimmed) : trimmed;
    launch[key] = text.slice(0, 256).trimEnd();
  }
  return launch;
}

function parseMetadata(metadata: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(metadata ?? "null");
    if (isObject(parsed)) return parsed;
  } catch { /* Some older session metadata is not JSON. */ }
  return {};
}

function retainLaunches(launches: LaunchInfo[]): LaunchInfo[] {
  const byTime = new Map<number, LaunchInfo>();
  for (const launch of launches) {
    if (!byTime.has(launch.started_at)) byTime.set(launch.started_at, launch);
  }
  const sorted = [...byTime.values()].sort((a, b) => a.started_at - b.started_at);
  return sorted.length <= 1 + MAX_RESUMES ? sorted : [sorted[0], ...sorted.slice(-MAX_RESUMES)];
}

function readLaunches(meta: Record<string, unknown>): LaunchInfo[] {
  const resumes = Array.isArray(meta.launch_resumes) ? meta.launch_resumes : [];
  return retainLaunches([meta.launch, ...resumes].map(sanitizeLaunch).filter((item): item is LaunchInfo => item !== null));
}

export function launchObservations(metadata: string | null): LaunchInfo[] {
  return readLaunches(parseMetadata(metadata));
}

function ensureLaunchPending() {
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS launch_pending (
    machine_id TEXT NOT NULL, session_id TEXT NOT NULL, provider TEXT NOT NULL,
    launches TEXT NOT NULL, received_at INTEGER NOT NULL,
    PRIMARY KEY (machine_id, session_id)
  )`);
  return db;
}

type Pending = { session_id: string; provider: DbProvider; launches: string };

export function recordLaunch(provider: DbProvider, sessionId: string, launch: LaunchInfo, machineId: string = LOCAL_MACHINE_ID): LaunchResult {
  const clean = sanitizeLaunch(launch);
  if (!clean || machineId !== LOCAL_MACHINE_ID) return "unchanged";

  const db = getDb();
  return db.transaction((): LaunchResult => {
    const session = getSession(sessionId, machineId);
    if (session) {
      if (session.provider !== provider) return "conflict";
      const meta = parseMetadata(session.metadata);
      const retained = retainLaunches([...readLaunches(meta), clean]);
      if (!retained.includes(clean)) return "unchanged";
      const [first, ...resumes] = retained;
      meta.launch = first;
      if (resumes.length || "launch_resumes" in meta) meta.launch_resumes = resumes;
      updateSession(sessionId, { metadata: JSON.stringify(meta) }, machineId);
      return "stored";
    }

    ensureLaunchPending();
    const pending = db.prepare("SELECT provider, launches FROM launch_pending WHERE machine_id = ? AND session_id = ?")
      .get(machineId, sessionId) as Pick<Pending, "provider" | "launches"> | undefined;
    if (pending && pending.provider !== provider) return "conflict";
    const existing: LaunchInfo[] = pending ? JSON.parse(pending.launches) : [];
    const retained = retainLaunches([...existing, clean]);
    if (retained.includes(clean)) {
      db.prepare(`INSERT INTO launch_pending (machine_id, session_id, provider, launches, received_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (machine_id, session_id) DO UPDATE SET
        launches = excluded.launches, received_at = excluded.received_at`)
        .run(machineId, sessionId, provider, JSON.stringify(retained), Date.now());
    }
    return "parked";
  }).immediate();
}

export function drainPendingLaunches(nowMs: number, machineId: string = LOCAL_MACHINE_ID): number {
  if (machineId !== LOCAL_MACHINE_ID) return 0;
  const db = ensureLaunchPending();
  return db.transaction(() => {
    db.prepare("DELETE FROM launch_pending WHERE machine_id = ? AND received_at < ?")
      .run(machineId, nowMs - 24 * 60 * 60 * 1000);
    const ready = db.prepare(`SELECT p.session_id, p.provider, p.launches, s.provider AS session_provider
      FROM launch_pending p JOIN sessions s ON s.machine_id = p.machine_id AND s.id = p.session_id
      WHERE p.machine_id = ?`).all(machineId) as (Pending & { session_provider: DbProvider })[];
    const remove = db.prepare("DELETE FROM launch_pending WHERE machine_id = ? AND session_id = ?");
    let count = 0;
    for (const row of ready) {
      if (row.provider === row.session_provider) {
        let stored = false;
        for (const launch of JSON.parse(row.launches) as LaunchInfo[]) {
          if (recordLaunch(row.provider, row.session_id, launch, machineId) === "stored") stored = true;
        }
        if (stored) count++;
      }
      remove.run(machineId, row.session_id);
    }
    return count;
  }).immediate();
}

export function clearPendingLaunches(): void {
  ensureLaunchPending().prepare("DELETE FROM launch_pending WHERE machine_id = ?").run(LOCAL_MACHINE_ID);
}
