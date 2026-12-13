import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

interface Exchange {
  id: string;
  user_message: string;
  assistant_message: string;
}

export interface ExtractionInput {
  rows: Array<Exchange & { version: string }>;
  /** Digests only. Do not put conversation text or model replies in extraction_log. */
  done: Set<string>;
  deferred: Set<string>;
  unchanged: boolean;
}

/** Match the lazy migration of seen_exchanges, including concurrent first use. */
function ensureVersions(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM pragma_table_info('extraction_log') WHERE name='seen_versions'").get()) return;
  try {
    db.prepare('ALTER TABLE extraction_log ADD COLUMN seen_versions TEXT').run();
  } catch (error) {
    if (!(error instanceof Error && /duplicate column name/i.test(error.message))) throw error;
  }
}

export function readExtractionInput(
  db: Database.Database, sessionId: string, withHistory: boolean,
): ExtractionInput {
  const rows = db.prepare(`SELECT id, user_message, assistant_message FROM exchanges
    WHERE session_id = ? ORDER BY timestamp, id`).all(sessionId) as Exchange[];
  const input: ExtractionInput = {
    rows: rows.map(row => ({
      ...row,
      version: createHash('sha256').update(JSON.stringify([row.id, row.user_message, row.assistant_message])).digest('base64url'),
    })),
    done: new Set(), deferred: new Set(), unchanged: false,
  };
  if (!withHistory || !rows.length) return input;
  ensureVersions(db);
  const prior = db.prepare('SELECT extracted, seen_exchanges, seen_versions FROM extraction_log WHERE session_id=?')
    .get(sessionId) as { extracted: number; seen_exchanges: number | null; seen_versions: string | null } | undefined;
  if (!prior) return input;
  const sameCount = prior.extracted >= 0 && prior.seen_exchanges === rows.length;
  if (prior.seen_versions == null) {
    // Preserve the old count-only decision once, then detect replacements from now on.
    if (sameCount) {
      input.done = new Set(input.rows.map(row => row.version));
      db.prepare(`UPDATE extraction_log SET seen_versions=?
        WHERE session_id=? AND extracted>=0 AND seen_exchanges=? AND seen_versions IS NULL`)
        .run(encodeProgress(input), sessionId, rows.length);
      input.unchanged = true;
    }
    return input;
  }
  const stored = JSON.parse(prior.seen_versions) as { done: string[]; deferred: string[] };
  const done = new Set(stored.done);
  const deferred = new Set(stored.deferred);
  for (const { version } of input.rows) {
    if (done.has(version)) input.done.add(version);
    else if (deferred.has(version)) input.deferred.add(version);
  }
  // Repeated SessionEnd must not multiply the per-session model budget. Unsent
  // rows are separate from successful rows and can compete again on resume.
  input.unchanged = sameCount && input.done.size + input.deferred.size === rows.length;
  return input;
}

export function encodeProgress(input: ExtractionInput): string {
  return JSON.stringify({ done: [...input.done], deferred: [...input.deferred] });
}
