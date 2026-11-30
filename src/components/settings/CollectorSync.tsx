"use client";

import { useState } from "react";
import useSWR from "swr";
import type { ApiResponse, MachineSummary } from "@/types";
import type { CollectorStatus } from "@/lib/sync/forwarder";

interface SyncSettings { sync_interval_minutes: number; live_monitor_enabled: boolean; presets: number[] }

async function read<T>(url: string): Promise<T> {
  const response = await fetch(url);
  const json: ApiResponse<T> = await response.json();
  if (!response.ok || !json.success || !json.data) throw new Error(json.error?.message ?? "Request failed");
  return json.data;
}

async function write<T>(url: string, method: "POST" | "PUT", body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const json: ApiResponse<T> = await response.json();
  if (!response.ok || !json.success || !json.data) throw new Error(json.error?.message ?? "Request failed");
  return json.data;
}

function localTime(value: number | null): string {
  return value === null ? "Never" : new Date(value).toLocaleString();
}

const card = "mb-6 rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900";

export function CollectorSync({ collector, onRefresh }: { collector: CollectorStatus | null; onRefresh: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const { data: settings, error: settingsError, mutate: refreshSettings } = useSWR<SyncSettings>(collector ? null : "/api/sync/settings", read);
  const { data: machines, error: machinesError } = useSWR<MachineSummary[]>(collector ? null : "/api/machines", read, { refreshInterval: 30_000 });

  async function syncNow() {
    setBusy(true);
    setActionError(null);
    try {
      await write<CollectorStatus>("/api/sync/run", "POST");
      await onRefresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Sync failed");
    } finally {
      setBusy(false);
    }
  }

  async function changeInterval(minutes: number) {
    setBusy(true);
    setActionError(null);
    try {
      await write<SyncSettings>("/api/sync/settings", "PUT", { sync_interval_minutes: minutes });
      await refreshSettings();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not update interval");
    } finally {
      setBusy(false);
    }
  }

  async function changeLiveMonitor(enabled: boolean) {
    setBusy(true);
    setActionError(null);
    try {
      await write<SyncSettings>("/api/sync/settings", "PUT", { live_monitor_enabled: enabled });
      await refreshSettings();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not update live Monitor setting");
    } finally {
      setBusy(false);
    }
  }

  if (collector) return (
    <section className={card}>
      <h3 className="mb-3 text-sm font-semibold text-zinc-800 dark:text-zinc-200">Collector sync</h3>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs text-zinc-600 dark:text-zinc-400">
        <dt>State</dt><dd className={collector.state === "ok" ? "text-emerald-600 dark:text-emerald-400" : collector.state === "halted" ? "text-amber-600 dark:text-amber-400" : "text-zinc-800 dark:text-zinc-200"}>{collector.state}</dd>
        <dt>Last sync</dt><dd>{localTime(collector.last_success_at)}</dd>
        <dt>Next sync</dt><dd>{localTime(collector.next_sync_at)}</dd>
        <dt>Live Monitor</dt><dd>{collector.live_enabled ? "on" : "off"}</dd>
        <dt>Last live update</dt><dd>{localTime(collector.last_live_at)}</dd>
        <dt>Live requests</dt><dd>{collector.live_requests_total}</dd>
        <dt>Interval</dt><dd>{collector.interval_minutes} minutes <span className="text-zinc-500">(set on the hub)</span></dd>
        <dt>Rejected rows</dt><dd>{collector.rejected_total}</dd>
      </dl>
      {collector.last_error && <p role="alert" className="mt-3 text-xs text-amber-600 dark:text-amber-400">{collector.last_error}</p>}
      {collector.snapshot_warnings.length > 0 && <div role="alert" className="mt-3 text-xs text-amber-600 dark:text-amber-400"><p>Snapshot warnings</p><ul className="list-disc pl-4">{collector.snapshot_warnings.map(warning => <li key={warning}>{warning}</li>)}</ul></div>}
      {actionError && <p role="alert" className="mt-3 text-xs text-amber-600 dark:text-amber-400">{actionError}</p>}
      <button type="button" disabled={busy} onClick={syncNow} className="mt-4 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50">
        {busy ? "Syncing…" : "Sync now"}
      </button>
    </section>
  );

  return (
    <section className={card}>
      <h3 className="mb-1 text-sm font-semibold text-zinc-800 dark:text-zinc-200">Collector sync</h3>
      <p className="mb-4 text-xs text-zinc-500 dark:text-zinc-400">Set how often collectors report to this hub.</p>
      <label className="flex items-center gap-3 text-xs text-zinc-600 dark:text-zinc-400">
        <span>Interval</span>
        <select aria-label="Collector sync interval" value={settings?.sync_interval_minutes ?? 10} disabled={busy || !settings} onChange={event => void changeInterval(Number(event.target.value))} className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs text-zinc-800 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
          {(settings?.presets ?? [10]).map(minutes => <option key={minutes} value={minutes}>{minutes} minutes</option>)}
        </select>
      </label>
      <div className="mt-4">
        <label className="flex items-center gap-3 text-xs text-zinc-600 dark:text-zinc-400">
          <input type="checkbox" aria-label="Live Monitor from other machines" checked={settings?.live_monitor_enabled ?? false} disabled={busy || !settings} onChange={event => void changeLiveMonitor(event.target.checked)} className="accent-emerald-600" />
          <span>Live Monitor from other machines</span>
        </label>
        <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">Collectors send agent activity within seconds while they&apos;re busy, and nothing while idle.</p>
      </div>
      {settingsError && <p role="alert" className="mt-2 text-xs text-amber-600 dark:text-amber-400">Could not load sync settings.</p>}
      {actionError && <p role="alert" className="mt-2 text-xs text-amber-600 dark:text-amber-400">{actionError}</p>}
      <h4 className="mb-2 mt-5 text-xs font-semibold text-zinc-700 dark:text-zinc-300">Machines</h4>
      {machinesError ? <p role="alert" className="text-xs text-amber-600 dark:text-amber-400">Could not load machines.</p> :
        !machines ? <p className="text-xs text-zinc-500">Loading…</p> :
        machines.filter(machine => machine.id !== "local").length === 0 ? <p className="text-xs text-zinc-500">No collectors have synced yet.</p> :
        <ul className="space-y-2">{machines.filter(machine => machine.id !== "local").map(machine => (
          <li key={machine.id} className="flex justify-between gap-3 text-xs text-zinc-600 dark:text-zinc-400">
            <span className="truncate text-zinc-800 dark:text-zinc-200">{machine.label || machine.id}</span>
            <span className="shrink-0">Last sync: {localTime(machine.last_sync_at)}</span>
          </li>
        ))}</ul>}
    </section>
  );
}
