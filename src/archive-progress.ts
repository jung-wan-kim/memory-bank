import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { archivedIdentity, resolveArchiveFile } from './archive-io.js';
import { FILE_START, type LinePosition } from './archive-lines.js';
import { replaceFile } from './files.js';
import { columnsOf } from './sql.js';
import type { ConversationExchange } from './types.js';

/**
 * What the index says about each archived conversation: which state of its source it holds in full, and where the next
 * run can begin when it has grown. A transcript is only appended to and its turns do not depend on each other, so that
 * is the last turn seen (it may have grown too): one more turn of a session of 356 MB is read in milliseconds.
 *
 * A record is true or it is not there. It is written after the turns, in one transaction that looks whether they are
 * all there and whether the place that was gone on from still counts; and a turn that is deleted, by whomever, takes
 * back what the record says (FORGET_PROGRESS). A conversation without a true record is read again.
 */

/**
 * Raise it when other turns are taken from the same bytes, be it by the parser or by the rules for what is left out
 * (test/noise.test.ts knows when). Then no record counts, and every conversation is read again.
 */
export const RECORD_VERSION = 2;

const TABLE = `
  CREATE TABLE archive_progress (
    archive_path TEXT PRIMARY KEY,
    source TEXT,
    archived TEXT,
    version INTEGER NOT NULL DEFAULT 0,
    line INTEGER NOT NULL DEFAULT 1,
    offset INTEGER NOT NULL DEFAULT 0,
    summary_failures INTEGER NOT NULL DEFAULT 0,
    summary_retry_at INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;`;
/** What a trigger of `exchanges` does when a turn is deleted (schema.ts). */
export const FORGET_PROGRESS = `
  UPDATE archive_progress SET source = NULL, version = CASE WHEN old.line_start < line THEN 0 ELSE version END
  WHERE archive_path = old.archive_path;`;

export function ensureArchiveProgressTable(db: Database.Database): void {
  const isThere = (): boolean => columnsOf(db, 'archive_progress').includes('source');
  if (isThere()) return;
  db.transaction(() => {
    if (!isThere()) db.exec(`DROP TABLE IF EXISTS archive_progress; ${TABLE}`);
  }).immediate();
}

export interface Records {
  /** The states of sources that are indexed in full, with where they are archived. */
  sources: Map<string, string>;
  /** The archived files of which all is indexed, with what they were then. */
  files: Map<string, string | null>;
  /** When the archive was looked through, if every conversation in it has a true record since then; or 0. */
  lookedAt: number;
}

const markIn = (archive: string): string => path.join(archive, '.indexed');

export function recordsOf(db: Database.Database, archive: string): Records {
  const rows = db.prepare('SELECT archive_path, source, archived, version FROM archive_progress').raw().all() as Array<[string, string, string, number]>;
  const indexed = rows.filter(([, source, , version]) => source !== null && version === RECORD_VERSION);
  let mark = '';
  try { mark = fs.readFileSync(markIn(archive), 'utf8'); } catch { /* a run was interrupted, or there was none */ }
  const sources = new Map(indexed.map(([file, source]) => [source, file]));
  const isWhole = sources.get(mark) === archive && indexed.length === rows.length;
  return { sources, files: new Map(indexed.map(([file, , archived]) => [file, archived])), lookedAt: isWhole ? parseInt(mark) : 0 };
}

/**
 * Whether the records are whole is said by one mark in the archive and in the index. It is taken out of the archive
 * before anything there is changed and made anew after a run that left nothing undone. So it is not the same after a
 * run that was interrupted, and when the index was lost, emptied or comes from a backup.
 */
export const removeMark = (archive: string): void => fs.rmSync(markIn(archive), { force: true });
export function setMark(db: Database.Database, archive: string, lookedAt: number): void {
  const mark = `${lookedAt} ${randomUUID()}`;
  db.prepare('DELETE FROM archive_progress WHERE source IS NULL OR version <> ?').run(RECORD_VERSION); // their files are gone
  db.prepare('INSERT OR REPLACE INTO archive_progress (archive_path, source, version) VALUES (?, ?, ?)').run(archive, mark, RECORD_VERSION);
  replaceFile(markIn(archive), mark);
}

/**
 * Where to begin in a conversation: at the first line, unless there is a place before which all is indexed. That is so
 * when the file is the one that is recorded, or was when more was appended to it: `before`.
 */
export function placeToBegin(db: Database.Database, file: string, before: string): LinePosition {
  const place = db.prepare('SELECT line, offset FROM archive_progress WHERE archive_path = ? AND version = ? AND archived = ?');
  return place.get(file, RECORD_VERSION, before) as LinePosition | undefined ?? FILE_START;
}

export interface Indexed {
  file: string;
  /** What the source and the archived file were before it was read; no source when something of it is still to do. */
  source: string | null;
  archived: string;
  /** Where it was read from. */
  from: LinePosition;
  /** The turns there that belong into the index. */
  turns: ReadonlyArray<Pick<ConversationExchange, 'id' | 'lineStart' | 'lineEnd'>>;
  /** Where the next run can begin; absent: at the first line. */
  lastTurn?: LinePosition;
}

/** Record that this state of a conversation is indexed. False, with nothing written, when it is not (any more). */
export function recordIndexed(db: Database.Database, { file, source, archived, from, turns, lastTurn }: Indexed): boolean {
  const { line, offset } = (resolveArchiveFile(file) === file && lastTurn) || FILE_START; // a compressed file is read from its first byte only
  const counts = db.prepare('SELECT 1 FROM archive_progress WHERE archive_path = ? AND version = ? AND line = ?');
  const isIndexed = db.prepare('SELECT 1 FROM exchanges WHERE archive_path = ? AND line_start = ? AND line_end >= ?');
  return db.transaction(() => {
    if (archivedIdentity(file) !== archived) return false;
    if (from.line > 1 && !counts.get(file, RECORD_VERSION, from.line)) return false;
    if (!turns.every((turn) => isIndexed.get(file, turn.lineStart, turn.lineEnd))) return false;
    db.prepare(`
      INSERT INTO archive_progress (archive_path, source, archived, version, line, offset) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(archive_path) DO UPDATE SET source = excluded.source, archived = excluded.archived, version = excluded.version,
        line = excluded.line, offset = excluded.offset
    `).run(file, source, archived, RECORD_VERSION, line, offset);
    return true;
  }).immediate();
}
