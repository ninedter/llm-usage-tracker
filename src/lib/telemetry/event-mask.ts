import type Database from "better-sqlite3";
import { maskSecrets } from "./redact";

function maskFiles(raw: string | null): string | null {
  if (raw === null) return null;
  let files: unknown;
  try {
    files = JSON.parse(raw);
  } catch {
    return maskSecrets(raw);
  }
  if (!Array.isArray(files) || !files.every(file => typeof file === "string")) return maskSecrets(raw);
  const masked = files.map(maskSecrets);
  return masked.some((file, i) => file !== files[i]) ? JSON.stringify(masked) : raw;
}

type LegacyEvent = { id: number; summary: string | null; content: string | null; files_affected: string | null };

export function maskLegacyEvents(db: Database.Database): number {
  // Bump the version when the secret patterns widen, so every database re-runs the pass once.
  const key = "telemetry_events_masked_v2";
  if (db.prepare("SELECT value FROM app_settings WHERE key = ?").pluck().get(key) === "1") return 0;

  const page = db.prepare("SELECT id,summary,content,files_affected FROM agent_events WHERE id > ? ORDER BY id LIMIT 500");
  const update = db.prepare("UPDATE agent_events SET summary = ?, content = ?, files_affected = ? WHERE id = ?");
  const markDone = db.prepare(`INSERT INTO app_settings (key,value,updated_at) VALUES (?, '1', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  const scrubPage = db.transaction((after: number) => {
    const events = page.all(after) as LegacyEvent[];
    let changed = 0;
    for (const event of events) {
      const summary = event.summary === null ? null : maskSecrets(event.summary);
      const content = event.content === null ? null : maskSecrets(event.content);
      const files = maskFiles(event.files_affected);
      if (summary !== event.summary || content !== event.content || files !== event.files_affected) {
        changed += update.run(summary, content, files, event.id).changes;
      }
    }
    if (!events.length) markDone.run(key, Date.now());
    return { changed, lastId: events.at(-1)?.id };
  });

  let count = 0;
  let after = 0;
  for (;;) {
    const { changed, lastId } = scrubPage.immediate(after);
    if (lastId === undefined) return count;
    count += changed;
    after = lastId;
  }
}
