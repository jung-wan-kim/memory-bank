import type Database from 'better-sqlite3';
import { isNoiseExchange } from './noise.js';
import { parseConversation } from './parser.js';
import { asStored, LINES_NONE, LINES_PENDING, LINES_UNAVAILABLE, PASSAGE_VERSION, passagesOfTurn, writePassages } from './passages.js';
import { type Batches, inBatches } from './sql.js';
import { messageOf } from './text.js';
import type { ConversationExchange } from './types.js';

/**
 * What the passage index (passages.ts) lacks of the indexed turns: those an older version has indexed, or cut by older
 * rules. First all of them are cut, which takes seconds and makes the index complete; then the transcripts are read
 * for the lines of the passages. Every run goes on where the last one ended.
 */
/** Turns that are not cut. What a later version has cut stays; one that has lost its passages is cut again. */
const TO_CUT = `FROM exchanges e LEFT JOIN passage_owners o ON o.exchange_id = e.id WHERE o.n IS NULL OR o.version < ${PASSAGE_VERSION}
  OR (o.lines <> ${LINES_NONE} AND NOT EXISTS (SELECT 1 FROM passages p WHERE p.owner = o.n))`;
const WITHOUT_LINES = `FROM passage_owners o JOIN exchanges e ON e.id = o.exchange_id WHERE o.lines = ${LINES_PENDING} AND o.version = ${PASSAGE_VERSION}`;
/** Their turns were deleted, have grown, or were cut again. */
const UNUSED_TEXTS = 'FROM passage_texts t WHERE NOT EXISTS (SELECT 1 FROM passages p WHERE p.text_id = t.id)';

/**
 * Whether one of the tables was emptied, which leaves the others about things that are gone: every text has its terms,
 * and no passage names a text or a turn beyond the last one.
 */
const isDamaged = (db: Database.Database): boolean => db.prepare(`SELECT
    (SELECT count(*) FROM passage_texts) <> (SELECT count(*) FROM passages_fts_docsize)
    OR (SELECT max(text_id) FROM passages) > (SELECT coalesce(max(id), 0) FROM passage_texts)
    OR (SELECT max(owner) FROM passages) > (SELECT coalesce(max(n), 0) FROM passage_owners)`).pluck().get() === 1;

export const passageBackfillPending = (db: Database.Database): boolean =>
  isDamaged(db) || [TO_CUT, WITHOUT_LINES, UNUSED_TEXTS].some((rows) => db.prepare(`SELECT 1 ${rows} LIMIT 1`).get() !== undefined);
interface StoredTurn { id: string; line_start: number; user_message: string; assistant_message: string; is_sidechain: number | null }
const textOf = (turn: StoredTurn): { userMessage: string; assistantMessage: string; userLine: number } =>
  ({ userMessage: turn.user_message, assistantMessage: turn.assistant_message, userLine: turn.line_start });

/** `write` for each of the turns that is still there. */
function forEachTurn(db: Database.Database, ids: string[], write: (turn: StoredTurn) => void, batches: Batches): number {
  const read = db.prepare('SELECT id, line_start, user_message, assistant_message, is_sidechain FROM exchanges WHERE id = ?');
  return inBatches(db, ids, (id) => {
    const turn = read.get(id) as StoredTurn | undefined;
    if (turn) write(turn);
  }, batches);
}

/** Cut the turns that wait for it, newest first. Returns how many there were. */
export function cutPendingTurns(db: Database.Database, batches: Batches = {}): number {
  if (isDamaged(db)) {
    db.transaction(() => db.exec(`DELETE FROM passages; DELETE FROM passage_owners; DELETE FROM passage_texts;
      INSERT INTO passages_fts(passages_fts) VALUES('delete-all')`)).immediate();
  }
  const waiting = db.prepare(`SELECT e.id ${TO_CUT} ORDER BY e.timestamp DESC`).pluck().all() as string[];
  // Noise is no answer to anything: it counts as cut and has no passages.
  return forEachTurn(db, waiting, (turn) => writePassages(db, turn.id,
    isNoiseExchange(turn.user_message, turn.is_sidechain) ? [] : passagesOfTurn(textOf(turn))), batches);
}

export interface PassageLinesResult {
  files: number;
  recorded: number;
  /** Turns whose transcript is gone or has another text in their place. */
  unavailable: number;
  /** One for each transcript that could not be read. */
  errors: string[];
}

/** Look up the lines of the passages that have none, one transcript at a time, newest first. */
export async function recordPassageLines(db: Database.Database, batches: Batches = {}): Promise<PassageLinesResult> {
  const result: PassageLinesResult = { files: 0, recorded: 0, unavailable: 0, errors: [] };
  const files = db.prepare(`SELECT e.archive_path AS path, e.project ${WITHOUT_LINES} GROUP BY e.archive_path ORDER BY MAX(e.timestamp) DESC`)
    .all() as Array<{ path: string; project: string }>;
  const waiting = db.prepare(`SELECT e.id ${WITHOUT_LINES} AND e.archive_path = ?`).pluck();
  const giveUp = db.prepare('UPDATE passage_owners SET lines = ? WHERE exchange_id = ?');
  for (const { path, project } of files) {
    if (batches.stop?.()) break;
    result.files++;
    let parsed: ConversationExchange[] = [];
    try {
      parsed = await parseConversation(path, project, path);
    } catch (error) {
      result.errors.push(`${path}: ${messageOf(error)}`);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue; // it can be there the next time
    }
    const byLine = new Map(parsed.map((turn) => [turn.lineStart, turn]));
    forEachTurn(db, waiting.all(path) as string[], (turn) => {
      const source = byLine.get(turn.line_start);
      if (source && asStored(source.userMessage) === turn.user_message && asStored(source.assistantMessage).startsWith(turn.assistant_message)) {
        writePassages(db, turn.id, passagesOfTurn({ ...textOf(turn), assistantLines: source.assistantLines }));
        result.recorded++;
      } else {
        giveUp.run(LINES_UNAVAILABLE, turn.id);
        result.unavailable++;
      }
    }, batches);
  }
  return result;
}

/** Take the texts that no turn has any more out of the index. Returns how many. */
export function dropUnusedPassageTexts(db: Database.Database, batches: Batches = {}): number {
  const drop = db.prepare('DELETE FROM passage_texts WHERE id = ? AND NOT EXISTS (SELECT 1 FROM passages WHERE text_id = ?)');
  const dropTerms = db.prepare('DELETE FROM passages_fts WHERE rowid = ?');
  let dropped = 0;
  inBatches(db, db.prepare(`SELECT t.id ${UNUSED_TEXTS}`).pluck().all() as number[], (id) => {
    if (drop.run(id, id).changes === 0) return; // a turn that came since has it
    dropTerms.run(id);
    dropped++;
  }, batches);
  return dropped;
}
