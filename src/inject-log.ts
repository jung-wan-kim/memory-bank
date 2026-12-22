import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { appendJsonLog } from './files.js';
import { getIndexDir } from './paths.js';
import { takeLock } from './pid-lock.js';
import { ownVersion } from './proc.js';

type Label = 'project' | 'client' | 'entrypoint' | 'req_id' | 'session_key' | 'plugin_version' | 'source' | 'reason' | 'fallback_reason' | 'error';
type Amount = 'prompt_len' | 'query_len' | 'candidates' | 'injected' | 'deduped' | 'text_deduped' | 'from_vec' | 'from_rel' | 'chars'
  | 'ledger_cleared' | 'embed_ms' | 'search_ms' | 'related_ms' | 'repeat_ms' | 'duration_ms';

/**
 * A line of <index>/logs/inject-context.jsonl. Every run of a hook that puts something into a session leaves one,
 * whatever came of it: from outside, a hook that fails looks like one that has nothing to say.
 */
export interface InjectLogEntry extends Partial<Record<Label, string>>, Partial<Record<Amount, number>> {
  /** 'deduped': all that was found is known to the session. 'ledger-reset': its ledger was emptied after a compaction. */
  status: 'injected' | 'no-match' | 'deduped' | 'skipped' | 'error' | 'ledger-reset';
  /** 'client': not worth a search. 'fallback': computed without the daemon, `fallback_reason` says why. */
  via?: 'daemon' | 'fallback' | 'client' | 'session-start';
  client_impl?: 'native' | 'node';
  has_session?: boolean;
  /** There may be nearer facts than the ones that were looked at. */
  search_truncated?: boolean;
  /** How far each candidate is above the baseline, nearest first. */
  top_margins?: number[];
  /** What was near enough, before the ledger was asked, and what the block held. */
  gated_ids?: string[];
  injected_ids?: string[];
}

export const shortId = (id: string): string => id.slice(0, 12);

/** Tells the lines of one session from another's without naming it. */
export const sessionKey = (sessionId: unknown): string | undefined =>
  typeof sessionId === 'string' && sessionId ? createHash('sha256').update(sessionId).digest('hex').slice(0, 12) : undefined;

export const pluginVersion = (): string | undefined => ownVersion() ?? undefined;

export const getInjectLogPath = (): string => path.join(getIndexDir(), 'logs', 'inject-context.jsonl');

const MAX_LOG_BYTES = 5 * 1024 * 1024; // configurable-ok: the established size of this log

/** Add a line; a full log becomes `.old` first. Never throws: the log must not cost a prompt its block. */
export function appendInjectLog(entry: InjectLogEntry): void {
  try {
    const file = getInjectLogPath();
    const isFull = (): boolean => (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES;
    if (isFull()) {
      // Of two runs that find it full one moves it: the other would put a log of one line over the old one.
      const lock = takeLock(`${file}.lock`);
      try {
        if (lock.acquired && isFull()) fs.renameSync(file, `${file}.old`);
      } finally {
        if (lock.acquired) lock.release();
      }
    }
    appendJsonLog('inject-context', entry, { maxBytes: Infinity });
  } catch { /* see above */ }
}
