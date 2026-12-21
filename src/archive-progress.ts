import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { LinePosition } from './archive-lines.js';
import { resolveArchiveFile } from './archive-io.js';
import { shouldIndexExchange } from './noise.js';
import type { ConversationExchange } from './types.js';

/**
 * Where the next indexing run can begin in a conversation that has been indexed.
 *
 * A session is indexed again every time it has grown, and every time its transcript was parsed from its first
 * line: 1.9 s and 980 MB of memory for one more turn of a 356 MB session. A transcript is only appended to, and
 * nothing the parser keeps goes over from one turn to the next, so a run can begin at the last turn the previous
 * one saw (that turn may have grown) and get the same exchanges from there on.
 *
 * The recorded place is used only while it is certain that everything before it is unchanged and indexed;
 * otherwise the file is parsed from its first line, as before:
 *  - the file is plain and still has the same bytes at its beginning and right before the place (`anchor`);
 *  - the index holds exactly the turns before the place that were indexed then (`turns`) - a rebuild, a purge or
 *    a deleted row changes that number, and the next run then brings the rows back.
 * What cannot be seen this way is an edit in place, far from both, that keeps the file's length up to the place.
 * Nothing that writes transcripts does that; `memory-bank index --repair` reads every file whole and finds it.
 */

/** Bump when the parser would return other exchanges for the same bytes. */
const PROGRESS_VERSION = 1;

const HEAD_BYTES = 4 * 1024;
const TAIL_BYTES = 64 * 1024;

export function ensureArchiveProgressTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS archive_progress (
      archive_path TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      line INTEGER NOT NULL,
      offset INTEGER NOT NULL,
      anchor BLOB NOT NULL,
      turns INTEGER NOT NULL
    ) WITHOUT ROWID
  `);
}

/** Digest of the file's first bytes and of the bytes right before `offset`; undefined when no line begins there. */
function anchorAt(file: string, offset: number): Buffer | undefined {
  const fd = fs.openSync(file, 'r');
  try {
    const read = (from: number, to: number): Buffer => {
      const bytes = Buffer.alloc(to - from);
      return bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, from));
    };
    const tail = read(Math.max(0, offset - TAIL_BYTES), offset);
    if (offset > 0 && tail[tail.length - 1] !== 0x0a) return undefined;
    return createHash('sha256').update(read(0, Math.min(offset, HEAD_BYTES))).update(tail).digest();
  } finally {
    fs.closeSync(fd);
  }
}

/** Turns of a conversation the index holds before a line. */
function turnsBefore(db: Database.Database, archivePath: string, line: number): number {
  return (db.prepare('SELECT COUNT(DISTINCT line_start) AS n FROM exchanges WHERE archive_path = ? AND line_start < ?')
    .get(archivePath, line) as { n: number }).n;
}

/** A place to begin at, with the number of indexed turns before it. */
export interface ResumePoint extends LinePosition {
  turns: number;
}

/** Where to begin in this file, or undefined: from its first line. */
export function resumePoint(db: Database.Database, archivePath: string): ResumePoint | undefined {
  const row = db.prepare('SELECT line, offset, anchor, turns FROM archive_progress WHERE archive_path = ? AND version = ?')
    .get(archivePath, PROGRESS_VERSION) as (ResumePoint & { anchor: Buffer }) | undefined;
  if (!row || turnsBefore(db, archivePath, row.line) !== row.turns) return undefined;
  // A compressed archive has no place to begin at but its first byte.
  if (resolveArchiveFile(archivePath) !== archivePath) return undefined;
  if (!anchorAt(archivePath, row.offset)?.equals(row.anchor)) return undefined;
  return { line: row.line, offset: row.offset, turns: row.turns };
}

/**
 * Record how far a conversation is indexed, after its exchanges were written.
 * `from`: where the parse began (resumePoint; absent: at the first line), `lastTurn`: where its last turn begins.
 */
export function recordProgress(
  db: Database.Database,
  archivePath: string,
  { exchanges, lastTurn, from }: { exchanges: readonly ConversationExchange[]; lastTurn?: LinePosition; from?: ResumePoint },
): void {
  if (!lastTurn || resolveArchiveFile(archivePath) !== archivePath) return;
  const anchor = anchorAt(archivePath, lastTurn.offset);
  if (!anchor) return;
  // Counted from what was parsed, not from the index: rows another process removes meanwhile must be missed next time.
  const turns = (from?.turns ?? 0) + exchanges.filter((e) => e.lineStart < lastTurn.line && shouldIndexExchange(e)).length;
  db.prepare(`
    INSERT OR REPLACE INTO archive_progress (archive_path, version, line, offset, anchor, turns) VALUES (?, ?, ?, ?, ?, ?)
  `).run(archivePath, PROGRESS_VERSION, lastTurn.line, lastTurn.offset, anchor, turns);
}
