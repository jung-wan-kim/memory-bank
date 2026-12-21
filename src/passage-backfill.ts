import type Database from 'better-sqlite3';
import { pauseForOtherWriters } from './db.js';
import { isNoiseExchange } from './noise.js';
import { parseConversation } from './parser.js';
import {
  collectUnusedPassageTexts, hasUnusedPassageTexts, LINES_PENDING, LINES_UNAVAILABLE, PASSAGE_VERSION, passagesOfTurn, writePassages,
} from './passages.js';
import type { ConversationExchange } from './types.js';

/**
 * Bring the passage index (passages.ts) up to the indexed turns: turns indexed before it existed, by an older
 * version, or cut by an older splitter.
 *
 * Two steps, because the first makes the index complete in seconds and the second has to read every transcript:
 *  1. cutPendingTurns - cut the stored text of every turn without passages. The search is on the passage index
 *     alone once this is done.
 *  2. recordPassageLines - read the transcripts, newest first, and write down the line each passage is on, so a
 *     result can point at the message instead of the whole turn.
 * Both are resumable (what is done is on the row) and write in short transactions with a pause between them.
 */

/** A batch ends after this long: other processes wait for the write lock (their busy_timeout is 5 s). */
const BATCH_MAX_MS = 200; // configurable-ok

export interface PassageBackfillOptions {
  /** Asked between two transactions; true ends the run (the rest is done by the next one). */
  stop?: () => boolean;
  /** Pause between two transactions (default: pauseForOtherWriters' own). */
  pauseMs?: number;
}

interface StoredTurn {
  id: string;
  line_start: number;
  user_message: string;
  assistant_message: string;
  is_sidechain: number | null;
}

const STORED_TURN = 'SELECT id, line_start, user_message, assistant_message, is_sidechain FROM exchanges WHERE id = ?';

/** Whether the worker would find something to do: a turn to cut, lines to look up, or texts no turn holds any more. */
export function passageBackfillPending(db: Database.Database): boolean {
  return hasUnusedPassageTexts(db) || db.prepare(`
    SELECT 1 FROM exchanges e LEFT JOIN passage_owners o ON o.exchange_id = e.id
    WHERE o.n IS NULL OR o.version <> ? OR o.lines = ? LIMIT 1
  `).get(PASSAGE_VERSION, LINES_PENDING) !== undefined;
}

/** Apply `write` to every item, in transactions of at most BATCH_MAX_MS. Returns how many were done. */
function inBatches<T>(db: Database.Database, items: readonly T[], write: (item: T) => void, opts: PassageBackfillOptions): number {
  let done = 0;
  const batch = db.transaction(() => {
    const started = Date.now();
    while (done < items.length && Date.now() - started < BATCH_MAX_MS) write(items[done++]);
  });
  while (done < items.length && !opts.stop?.()) {
    batch.immediate();
    if (done < items.length) pauseForOtherWriters(opts.pauseMs);
  }
  return done;
}

/** Step 1: cut the turns that have no passages of the current version. Returns how many were cut. */
export function cutPendingTurns(db: Database.Database, opts: PassageBackfillOptions = {}): number {
  const pending = db.prepare(`
    SELECT e.id FROM exchanges e
    WHERE NOT EXISTS (SELECT 1 FROM passage_owners o WHERE o.exchange_id = e.id AND o.version = ?)
    ORDER BY e.timestamp DESC
  `).pluck().all(PASSAGE_VERSION) as string[];
  const read = db.prepare(STORED_TURN);
  return inBatches(db, pending, (id) => {
    const turn = read.get(id) as StoredTurn | undefined;
    if (!turn) return; // deleted since it was listed
    // Machine noise is never an answer: it gets its row and no passages, so it is neither found nor pending.
    const noise = isNoiseExchange(turn.user_message, turn.is_sidechain);
    writePassages(db, id, noise ? [] : passagesOfTurn({
      userMessage: turn.user_message, assistantMessage: turn.assistant_message, userLine: turn.line_start,
    }));
  }, opts);
}

/** The parsed turn a stored one came from: same start line, same question, and an answer that begins with the stored one. */
function sourceOf(turn: StoredTurn, parsed: ReadonlyMap<number, ConversationExchange>): ConversationExchange | undefined {
  const source = parsed.get(turn.line_start);
  return source && source.userMessage === turn.user_message && source.assistantMessage.startsWith(turn.assistant_message)
    ? source : undefined;
}

export interface PassageLinesResult {
  files: number;
  /** Turns whose passages have their lines now. */
  recorded: number;
  /** Turns whose transcript is gone, unreadable, or holds another text at that place. */
  unavailable: number;
  /** Why transcripts could not be read, one entry per file. */
  errors: string[];
}

/** Step 2: look up the lines of the passages that have none, one transcript at a time, newest first. */
export async function recordPassageLines(db: Database.Database, opts: PassageBackfillOptions = {}): Promise<PassageLinesResult> {
  const result: PassageLinesResult = { files: 0, recorded: 0, unavailable: 0, errors: [] };
  const files = db.prepare(`
    SELECT e.archive_path AS path, e.project FROM passage_owners o JOIN exchanges e ON e.id = o.exchange_id
    WHERE o.lines = ? AND o.version = ? GROUP BY e.archive_path ORDER BY MAX(e.timestamp) DESC
  `).all(LINES_PENDING, PASSAGE_VERSION) as Array<{ path: string; project: string }>;
  const waiting = db.prepare(`
    SELECT e.id FROM exchanges e JOIN passage_owners o ON o.exchange_id = e.id
    WHERE e.archive_path = ? AND o.lines = ? AND o.version = ?
  `).pluck();
  const read = db.prepare(STORED_TURN);
  const giveUp = db.prepare('UPDATE passage_owners SET lines = ? WHERE exchange_id = ?');
  for (const { path, project } of files) {
    if (opts.stop?.()) break;
    let parsed = new Map<number, ConversationExchange>();
    try {
      parsed = new Map((await parseConversation(path, project, path)).map((exchange) => [exchange.lineStart, exchange]));
    } catch (error) {
      result.errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    result.files++;
    inBatches(db, waiting.all(path, LINES_PENDING, PASSAGE_VERSION) as string[], (id) => {
      const turn = read.get(id) as StoredTurn | undefined;
      if (!turn) return;
      const source = sourceOf(turn, parsed);
      if (!source) {
        giveUp.run(LINES_UNAVAILABLE, id);
        result.unavailable++;
        return;
      }
      writePassages(db, id, passagesOfTurn({
        userMessage: turn.user_message, assistantMessage: turn.assistant_message,
        userLine: turn.line_start, assistantLines: source.assistantLines,
      }));
      result.recorded++;
    }, opts);
  }
  return result;
}

/** Drop the index rows of texts no turn holds any more, a batch at a time. Returns how many went. */
export function dropUnusedPassageTexts(db: Database.Database, opts: PassageBackfillOptions = {}): number {
  let dropped = 0;
  for (;;) {
    const n = opts.stop?.() ? 0 : collectUnusedPassageTexts(db);
    if (n === 0) return dropped;
    dropped += n;
    pauseForOtherWriters(opts.pauseMs);
  }
}
