import fs from 'fs';
import path from 'path';
import { getIndexDir } from './paths.js';

/**
 * One line per sync run in `<index dir>/logs/sync.jsonl`.
 *
 * The SessionStart hook starts the sync detached with stdio ignored, so what
 * it printed — counts and per-file errors — went nowhere: a conversation that
 * was copied but could not be read or indexed left no trace anywhere (measured
 * 2026-11-10: 7 archived conversations with an exchange and no row, cause
 * unknown for lack of any log).
 */

const LOG_MAX_BYTES = 1024 * 1024; // configurable-ok: preserve the existing one-MiB rotation boundary
/** Per-file errors kept per line; the count is always the full number. */
export const SYNC_LOG_ERROR_SAMPLES = 20; // configurable-ok: bounded log sample, independent of the full error count

export interface SyncLogEntry {
  /** ran = finished; failed = threw or returned per-file errors; terminated = stopped by a signal. */
  action: 'ran' | 'failed' | 'terminated';
  version: string;
  duration_ms: number;
  copied?: number;
  skipped?: number;
  indexed?: number;
  summarized?: number;
  errors?: Array<{ file: string; error: string }>;
  error?: string;
  signal?: string;
}

export function syncLogPath(): string {
  return path.join(getIndexDir(), 'logs', 'sync.jsonl');
}

/** Append one line. A log that cannot be written is reported on stderr and never fails the sync. */
export function appendSyncLog(entry: SyncLogEntry): void {
  const file = syncLogPath();
  const { errors, ...rest } = entry;
  const line: Record<string, unknown> = { ts: new Date().toISOString(), pid: process.pid, ...rest };
  if (errors) {
    line.errors = errors.length;
    if (errors.length > 0) line.error_samples = errors.slice(0, SYNC_LOG_ERROR_SAMPLES);
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`); } catch { /* no file yet */ }
    fs.appendFileSync(file, JSON.stringify(line) + '\n');
  } catch (e) {
    console.error('sync: cannot write the sync log:', e instanceof Error ? e.message : e);
  }
}
