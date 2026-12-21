import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseGuarded, type GuardedConversation } from './conversation-guard.js';
import { resumePoint, type ResumePoint } from './archive-progress.js';
import { EXTRACTION_STATE } from './pending-extraction.js';
import { getDbPath } from './paths.js';

export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pendingPath(dbPath: string, sid: string): string | undefined {
  if (!dbPath || dbPath === ':memory:') return undefined;
  return `${dbPath}.excluded-${createHash('sha256').update(sid).digest('hex')}`;
}

/** Keep the opt-out through a DB-open failure or a crash before the SQL commit.
 * Only the existence of a private, empty file matters. No raw session id or text. */
export function stageSessionExclusion(sessionId: string, dbPath = getDbPath()): void {
  const file = pendingPath(dbPath, sessionId);
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** Inspection never writes. Extraction can recover an interrupted exclusion
 * before claiming the session, removing it from both backfill selectors. */
export function isSessionExcluded(
  db: Database.Database, sessionId: string | undefined, options: { recover?: boolean } = {},
): boolean {
  if (!sessionId) return false;
  const file = pendingPath(db.name, sessionId);
  if (file && fs.lstatSync(file, { throwIfNoEntry: false })) {
    if (options.recover) markSessionExcluded(db, sessionId);
    return true;
  }
  try {
    return !!db.prepare('SELECT 1 FROM extraction_log WHERE session_id = ? AND extracted = ?')
      .get(sessionId, EXTRACTION_STATE.EXCLUDED);
  } catch (error) {
    // Do not hide a locked or unreadable index. Only pre-log databases lack this table.
    if (error instanceof Error && /no such table: extraction_log\b/.test(error.message)) return false;
    throw error;
  }
}

/** Revoke a current claim too. Its heartbeat, completion and rollback must all lose ownership. */
export function markSessionExcluded(db: Database.Database, sessionId: string): void {
  try {
    persistExclusion(db, sessionId);
  } catch (error) {
    // The indexing paths already hold a DB handle but can still hit a write lock.
    stageSessionExclusion(sessionId, db.name);
    throw error;
  }
  const file = pendingPath(db.name, sessionId);
  if (!file || db.inTransaction) return;
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st?.isFile() && st.size === 0 && st.nlink === 1) fs.unlinkSync(file);
  } catch (error) {
    // A concurrent hook may already have committed and cleared the same marker.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function persistExclusion(db: Database.Database, sessionId: string): void {
  const columns = db.prepare("SELECT name FROM pragma_table_info('extraction_log')").all() as { name: string }[];
  if (!columns.length) {
    db.exec(`CREATE TABLE IF NOT EXISTS extraction_log (
      session_id TEXT PRIMARY KEY, processed_at TEXT NOT NULL,
      extracted INTEGER NOT NULL DEFAULT 0, saved INTEGER NOT NULL DEFAULT 0
    )`);
  }
  const revoke = columns.some(c => c.name === 'claim_owner') ? ', claim_owner = NULL' : '';
  db.prepare(`INSERT INTO extraction_log (session_id, processed_at, extracted, saved)
    VALUES (?, ?, ?, 0)
    ON CONFLICT(session_id) DO UPDATE SET processed_at = excluded.processed_at,
      extracted = excluded.extracted${revoke}
    WHERE extraction_log.extracted IS NOT excluded.extracted`)
    .run(sessionId, new Date().toISOString(), EXTRACTION_STATE.EXCLUDED);
}

export interface IndexableConversation extends GuardedConversation {
  sessionId?: string;
  /** Where the parse began, when that was not the first line: `exchanges` are the turns from there on. */
  from?: ResumePoint;
}

/**
 * Exclusion survives re-indexing an older copy from which the marker is absent.
 * `resume`: only the turns that may have changed since the file was last indexed are wanted
 * (archive-progress.ts) - for a caller that indexes them and records how far it got (recordProgress).
 */
export async function parseForIndex(
  db: Database.Database, file: string, project: string, options: { readOnly?: boolean; resume?: boolean } = {},
): Promise<IndexableConversation> {
  // Subagent transcripts may carry their parent's session id. A marker in a
  // separate agent file must not opt its parent out of future extraction.
  const name = path.basename(file, '.jsonl');
  // Only where the file's name is the session: elsewhere the session id is looked for in all of its exchanges.
  const from = options.resume && SESSION_ID.test(name) ? resumePoint(db, file) : undefined;
  const parsed: IndexableConversation = { ...await parseGuarded(file, project, file, from), from };
  const sid = SESSION_ID.test(name) ? name : parsed.exchanges.find(e => !e.isSidechain && e.sessionId)?.sessionId;
  if (!sid) return parsed;
  if (parsed.excluded) {
    if (!options.readOnly && path.basename(path.dirname(file)) !== 'subagents') markSessionExcluded(db, sid);
  } else if (isSessionExcluded(db, sid)) {
    parsed.excluded = true;
  }
  return { ...parsed, sessionId: sid };
}
