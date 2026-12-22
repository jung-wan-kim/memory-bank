import { appendJsonLog } from './files.js';
/**
 * One line per sync run in `<index dir>/logs/sync.jsonl`.
 *
 * The SessionStart hook starts the sync detached with stdio ignored, so what
 * it printed — counts and per-file errors — went nowhere: a conversation that
 * was copied but could not be read or indexed left no trace anywhere (measured
 * 2026-11-10: 7 archived conversations with an exchange and no row, cause
 * unknown for lack of any log).
 */
/** Per-file errors kept per line; the count is always the full number. */
export const SYNC_LOG_ERROR_SAMPLES = 20; // configurable-ok: bounded log sample, independent of the full error count
/** Append one line. A log that cannot be written is reported on stderr and never fails the sync. */
export function appendSyncLog({ errors, ...rest }) {
    try {
        appendJsonLog('sync', {
            pid: process.pid, ...rest,
            ...(errors && { errors: errors.length }),
            ...(errors?.length && { error_samples: errors.slice(0, SYNC_LOG_ERROR_SAMPLES) }),
        });
    }
    catch (e) {
        console.error('sync: cannot write the sync log:', e instanceof Error ? e.message : e);
    }
}
