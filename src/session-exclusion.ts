import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FILE_START, type LinePosition } from './archive-lines.js';
import { placeToBegin } from './archive-progress.js';
import { parseGuarded, type GuardedConversation } from './conversation-guard.js';
import { getDbPath } from './paths.js';
import { EXTRACTION_STATE } from './pending-extraction.js';

/**
 * Sessions that the user has taken out (conversation-guard.ts). It is written down in the extraction log, so it holds
 * when an older copy without the marker is read again, and stops an extraction that is under way.
 */

export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An empty file with this name next to the database says the same while the database cannot be written. */
function noteFiles(dbPath: string, sessionId: string): string[] {
  if (!dbPath || dbPath === ':memory:') return [];
  let real = dbPath;
  try { real = fs.realpathSync(dbPath); } catch { /* there is no database yet */ }
  // Under the name of the file itself, whatever link leads to it; up to 1.10.0 it was the name the database was opened by.
  return [...new Set([real, dbPath])].map((name) => `${name}.excluded-${createHash('sha256').update(sessionId).digest('hex')}`);
}

export function stageSessionExclusion(sessionId: string, dbPath = getDbPath()): void {
  const [file] = noteFiles(dbPath, sessionId);
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, '', { flag: 'a', mode: 0o600 });
}

/** `recover`: write what only the file says into the database. Without it this changes nothing. */
export function isSessionExcluded(db: Database.Database, sessionId: string | undefined, { recover = false } = {}): boolean {
  if (!sessionId) return false;
  if (noteFiles(db.name, sessionId).some((file) => fs.existsSync(file))) {
    if (recover) markSessionExcluded(db, sessionId);
    return true;
  }
  try {
    return db.prepare('SELECT 1 FROM extraction_log WHERE session_id = ? AND extracted = ?').get(sessionId, EXTRACTION_STATE.EXCLUDED) !== undefined;
  } catch (error) {
    // A database from before there was a log. Any other failure must not pass for "not excluded".
    if (/no such table: extraction_log\b/.test(String(error))) return false;
    throw error;
  }
}

/** For good, and against an extraction that is under way: it loses its claim. */
export function markSessionExcluded(db: Database.Database, sessionId: string): void {
  try {
    db.prepare(`
      INSERT INTO extraction_log (session_id, processed_at, extracted, saved) VALUES (?, ?, ?, 0)
      ON CONFLICT(session_id) DO UPDATE SET processed_at = excluded.processed_at, extracted = excluded.extracted, claim_owner = NULL
      WHERE extraction_log.extracted <> excluded.extracted
    `).run(sessionId, new Date().toISOString(), EXTRACTION_STATE.EXCLUDED);
  } catch (error) {
    stageSessionExclusion(sessionId, db.name); // another process may hold the write lock
    throw error;
  }
  if (!db.inTransaction) for (const file of noteFiles(db.name, sessionId)) fs.rmSync(file, { force: true });
}

export interface IndexableConversation extends GuardedConversation {
  /** The session the conversation belongs to. */
  sessionId?: string;
  /** Where the parse began: `exchanges` are the turns from there on. */
  from: LinePosition;
}

/**
 * Parse an archived conversation for the index or a summary. `excluded` when it says so, and when its session is
 * excluded already - for a sub-agent that is the session that started it, but a marker in its own file does not
 * exclude that one. `readOnly`: do not write that down. `before`: only the turns that may have changed since the
 * file was that one (archive-progress.ts).
 */
export async function parseForIndex(
  db: Database.Database, file: string, project: string, { readOnly = false, before }: { readOnly?: boolean; before?: string } = {},
): Promise<IndexableConversation> {
  const parent = /([^/\\]+)[/\\]subagents[/\\]/.exec(file)?.[1];
  const ownName = path.basename(file, '.jsonl').replace(/\.\d+$/, ''); // `x.2.jsonl` is another state of `x` (archive-copy.ts)
  const named = [parent ?? ownName].find((name) => SESSION_ID.test(name));
  const from = before && named ? placeToBegin(db, file, before) : FILE_START; // without a name the session is looked for in all of the turns
  const parsed = await parseGuarded(file, project, file, from);
  const sessionId = named ?? parsed.exchanges.find((turn) => turn.sessionId && (parent || !turn.isSidechain))?.sessionId;
  if (parsed.excluded && sessionId && !parent && !readOnly) markSessionExcluded(db, sessionId);
  return { ...parsed, sessionId, from, excluded: parsed.excluded || isSessionExcluded(db, sessionId) };
}
