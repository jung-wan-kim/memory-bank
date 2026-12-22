import fs from 'node:fs';
import path from 'node:path';
import { fileIdentity, readJson, replaceFile } from './files.js';
import { getIndexDir, privateDir } from './paths.js';
import { messageOf } from './text.js';

/**
 * Work that is done again from time to time, and why it need not be done now. Every session asks when it starts, so the
 * answer takes a look at a few files and no database.
 */
const inIndex = (...names: string[]): string => path.join(getIndexDir(), ...names);
const minutes = (ms: number): string => `${Math.floor(ms / 60_000)}m`;

/** Whether `time` is less than `ms` ago. One ahead of the clock is not: believing it would keep the work away until then. */
export const isWithin = (ms: number, time: number, now: number): boolean => time <= now && now - time < ms;

/** Holds the moment at which the last whole sync of this index came to its end. */
export const lastSyncFile = (): string => inIndex('sync.last');

export function reasonNotToSync(now = Date.now()): string | null {
  const asked = Number(process.env.MEMORY_BANK_SYNC_MIN_INTERVAL_S?.trim() || 600);
  const seconds = Number.isInteger(asked) && asked >= 0 && asked <= 86_400 ? asked : 600;
  let last = NaN;
  try { last = Number(fs.readFileSync(lastSyncFile(), 'utf8') || NaN); } catch { /* none yet */ }
  return isWithin(seconds * 1000, last, now) ? `last sync finished ${Math.round((now - last) / 1000)}s ago (min interval ${seconds}s)` : null;
}

/** Of the files in sync/, which ones an import has read to the end, and when. */
interface FilesRead { files: string; at: number }
const filesRead = (): string => inIndex('state', 'sync-read.json');

/** The files other devices wrote are in sync/: this says which ones are there now. */
export function filesInSync(): string {
  const folder = inIndex('sync');
  const names = fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => /\.jsonl?$/.test(name)).sort() : [];
  return names.map((name) => `${name} ${fileIdentity(path.join(folder, name))?.whole}`).join('\n');
}
export function noteFilesRead(files: string): void {
  try {
    privateDir(path.dirname(filesRead()));
    replaceFile(filesRead(), JSON.stringify({ files, at: Date.now() } satisfies FilesRead));
  } catch (error) {
    console.error('sync: could not note that these files were read (the next session reads them again):', messageOf(error));
  }
}
/** The same files are read again after a day: what they are compared with changes too. */
export function reasonNotToImport(now = Date.now()): string | null {
  const files = filesInSync();
  if (files === '') return 'no files in sync/';
  let read: FilesRead | null = null;
  try { read = readJson<FilesRead>(filesRead()); } catch { /* then they are read */ }
  return read && read.files === files && isWithin(86_400_000, read.at, now) ? `the files were read ${minutes(now - read.at)} ago` : null;
}

const DEFAULT_INTERVAL_MIN = 360; // configurable-ok: MEMORY_BANK_MAINTENANCE_INTERVAL_MIN
/** After a run in which a step failed: what stopped it is often gone soon, and when it is not, the probes are read once an hour. */
export const PARTIAL_RETRY_MIN = 60; // configurable-ok
export const maintenanceStamp = (): string => inIndex('state', 'session-start-maintenance.stamp');

export function maintenanceInterval(): { minutes: number; warning?: string } {
  const said = process.env.MEMORY_BANK_MAINTENANCE_INTERVAL_MIN || DEFAULT_INTERVAL_MIN;
  if (Number(said) >= 0 && Number(said) < Infinity) return { minutes: Number(said) };
  return { minutes: DEFAULT_INTERVAL_MIN, warning: `invalid MEMORY_BANK_MAINTENANCE_INTERVAL_MIN=${said} — using ${DEFAULT_INTERVAL_MIN}` };
}

export function reasonNotToMaintain(now = Date.now()): string | null {
  let [last, isPartial] = [NaN, false];
  try {
    last = Math.floor(fs.statSync(maintenanceStamp()).mtimeMs); // the clock has whole milliseconds
    isPartial = readJson<{ action?: string }>(maintenanceStamp())?.action === 'partial';
  } catch { /* there is none, or an older version wrote a date */ }
  const { minutes: interval } = maintenanceInterval();
  const limit = isPartial ? Math.min(interval, PARTIAL_RETRY_MIN) : interval;
  if (!isWithin(limit * 60_000, last, now)) return null;
  return `last run ${minutes(now - last)} ago ${isPartial ? `was partial (retry after ${limit}m)` : `(interval ${interval}m, MEMORY_BANK_MAINTENANCE_INTERVAL_MIN)`}`;
}
