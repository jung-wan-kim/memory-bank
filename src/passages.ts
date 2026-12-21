import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

/**
 * Passage index over the conversations: every turn cut into short passages, each findable by its words.
 *
 * Why: a turn used to be found through ONE vector made from its first 2,000 characters (and of those the model
 * reads 512 tokens, about 1,000 Korean characters) and through a keyword index of whole words over the whole
 * turn. On the measured index 63% of the turns are longer than that window and in 43% of them the answer lay
 * outside it altogether; a Korean word with a particle attached was a different word; and the result showed the
 * first 200 characters of the question, so the answer itself was visible in 2% of the searches.
 *
 * What is stored:
 *  - `passage_owners`: one row per indexed turn (its exchange id under a small integer) with the version of the
 *    splitter that cut it. A turn without a row at PASSAGE_VERSION has not been cut yet; the search keeps using
 *    the whole-turn keyword index for it, so nothing is out of reach while a backfill runs.
 *  - `passages`: where each passage lies in the turn's stored messages (role + character range) and, when the
 *    transcript was read, the physical line of the message that holds it (`passage_owners.lines`: LINES_*).
 *  - `passage_texts`: one row per DISTINCT passage text. Skill bodies, pipeline prompts and pasted documents
 *    repeat across turns (a third of all passage text on the measured index), so a text is indexed once however
 *    many turns hold it - and a phrase of a prompt that was sent 134 times counts as one text in the ranking.
 *  - `passages_fts`: the keyword index over passageTerms(), keyed by passage_texts.id. No message text is
 *    copied: a passage is sliced out of `exchanges` when it is shown.
 *
 * Passages have no vectors of their own. That was built and measured first (docs/bench/2026-12-22-passages.md):
 * about an hour of CPU for this index and +3 points of Hit@10 over the ranking in passage-search.ts, which gets
 * more out of the one vector each turn already has.
 *
 * Consistency with code that does not know these tables (an older version sharing the database, a maintenance
 * command): deleting or replacing an `exchanges` row removes its passages through a trigger that touches
 * ordinary tables only. The index rows of a text no turn holds any more are removed by
 * collectUnusedPassageTexts().
 */

/** Whether the lines of a turn's passages are recorded: not looked up yet, recorded, or not to be had. */
export const LINES_PENDING = 0;
export const LINES_RECORDED = 1;
/** The transcript is gone or unreadable, or does not hold the stored text at that place. */
export const LINES_UNAVAILABLE = 2;

/** Bump when splitPassages or passageTerms change what they return: turns cut by an older version are cut again. */
export const PASSAGE_VERSION = 1;

/**
 * A passage ends at the first paragraph / line / sentence end after half of the target, never past the max.
 * Measured at 200/280, 300/420, 360/480 and 480/640: the ranking is the same within noise, and the short ones
 * put the answer on the screen with about half the characters.
 */
export const PASSAGE_TARGET_CHARS = 200; // configurable-ok: on-disk format, see PASSAGE_VERSION
export const PASSAGE_MAX_CHARS = 280; // configurable-ok: on-disk format, see PASSAGE_VERSION

export type PassageRole = 'user' | 'assistant';
const ROLE_CODE: Record<PassageRole, number> = { user: 0, assistant: 1 };
export const roleOfCode = (code: number): PassageRole => (code === 0 ? 'user' : 'assistant');

export interface PassageSpan {
  start: number;
  end: number;
}

/** Where a passage may end, best first: a blank line, a line end, a sentence end, a space. */
const BREAKS = [/\n\s*\n/g, /\n/g, /[.!?。]["')\]]?\s/g, /\s/g];

/**
 * Cut a message into passages: consecutive, trimmed, non-empty character ranges that together hold every
 * non-space character of it exactly once.
 */
export function splitPassages(
  text: string,
  target: number = PASSAGE_TARGET_CHARS,
  max: number = PASSAGE_MAX_CHARS,
): PassageSpan[] {
  const spans: PassageSpan[] = [];
  let at = 0;
  while (at < text.length) {
    while (at < text.length && /\s/.test(text[at])) at++;
    if (at >= text.length) break;
    let end = Math.min(text.length, at + max);
    if (end < text.length) {
      const window = text.slice(at, end);
      let cut = 0;
      for (const pattern of BREAKS) {
        pattern.lastIndex = 0;
        for (let m = pattern.exec(window); m; m = pattern.exec(window)) {
          const after = m.index + m[0].length;
          if (after >= target / 2) cut = after;
          if (after >= target) break;
        }
        if (cut > 0) break;
      }
      if (cut > 0) end = at + cut;
      // A hard cut must not split a surrogate pair: half of one is not valid text.
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    let last = end;
    while (last > at && /\s/.test(text[last - 1])) last--;
    spans.push({ start: at, end: last });
    at = end;
  }
  return spans;
}

/** Scripts written without spaces between the parts of a word (Korean: between a word and its particles). */
const UNSPACED = '\\p{Script=Hangul}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}';
const UNSPACED_START = new RegExp(`^[${UNSPACED}]`, 'u');
const RUNS = new RegExp(`[${UNSPACED}]+|[^${UNSPACED}]+`, 'gu');

export const isUnspaced = (word: string): boolean => UNSPACED_START.test(word);

/** The words of a text: lower-cased runs of letters and digits, cut where an unspaced script begins or ends. */
export function passageWords(text: string): string[] {
  return text.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).flatMap((word) => word.match(RUNS) ?? []);
}

/**
 * The index terms of one word. A Latin word or a number is one term. A Hangul run becomes its overlapping
 * two-character pieces: Korean attaches particles to the word ("설정을", "설정이") and writes compounds with or
 * without spaces, so whole words miss; the pieces of "설정" are in every form, and the ranking discounts the
 * pieces that are in every sentence. Chinese and Japanese runs are cut the same way. A single character stays.
 */
export function termsOfWord(word: string): string[] {
  if (word.length === 1 || !isUnspaced(word)) return [word];
  return Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2));
}

/** The terms of a text, as the keyword index holds them and as a query is looked up. */
export function passageTerms(text: string): string[] {
  return passageWords(text).flatMap(termsOfWord);
}

/** Identity of a passage text: white space folded, so a re-wrapped copy is the same text. */
export function passageHash(text: string): Buffer {
  return createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest().subarray(0, 16);
}

export const PASSAGE_TABLES = ['passage_owners', 'passages', 'passage_texts', 'passages_fts'] as const;

const PASSAGE_TRIGGER_DDL = `
  CREATE TRIGGER IF NOT EXISTS exchanges_passages_ad AFTER DELETE ON exchanges BEGIN
    DELETE FROM passages WHERE owner IN (SELECT n FROM passage_owners WHERE exchange_id = old.id);
    DELETE FROM passage_owners WHERE exchange_id = old.id;
  END
`;

/** Whether the passage tables are in this database (an older database gets them on its next writable open). */
export function hasPassageTables(db: Database.Database): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'passages_fts'`).get() !== undefined;
}

/** Create the passage tables. Idempotent; creates nothing that has to read existing rows. */
export function ensurePassageTables(db: Database.Database): void {
  if (hasPassageTables(db)) return;
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS passage_owners (
        n INTEGER PRIMARY KEY,
        exchange_id TEXT NOT NULL UNIQUE,
        version INTEGER NOT NULL,
        lines INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS passages (
        owner INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        role INTEGER NOT NULL,
        char_start INTEGER NOT NULL,
        char_end INTEGER NOT NULL,
        line INTEGER,
        text_id INTEGER NOT NULL,
        PRIMARY KEY (owner, seq)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_passages_text ON passages(text_id);
      CREATE TABLE IF NOT EXISTS passage_texts (
        id INTEGER PRIMARY KEY,
        hash BLOB NOT NULL UNIQUE
      );
    `);
    db.exec(PASSAGE_TRIGGER_DDL);
    // Last: hasPassageTables() looks for this one, so a half-made set is made again.
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS passages_fts USING fts5(terms, content='', contentless_delete=1, tokenize='unicode61')`);
  }).immediate();
}

/** The messages of one turn, with the physical line each part of them came from when that is known. */
export interface TurnText {
  userMessage: string;
  assistantMessage: string;
  /** Line of the user message in the transcript. */
  userLine?: number;
  /** Where each assistant message starts in `assistantMessage`, and its line in the transcript, in order. */
  assistantLines?: ReadonlyArray<{ start: number; line: number }>;
}

export interface PreparedPassage extends PassageSpan {
  role: PassageRole;
  line: number | null;
  text: string;
  hash: Buffer;
}

/** Cut one turn: its user message, then its answer. */
export function passagesOfTurn(turn: TurnText): PreparedPassage[] {
  const out: PreparedPassage[] = [];
  const add = (role: PassageRole, message: string, lineAt: (start: number) => number | null): void => {
    for (const span of splitPassages(message)) {
      const text = message.slice(span.start, span.end);
      out.push({ ...span, role, line: lineAt(span.start), text, hash: passageHash(text) });
    }
  };
  add('user', turn.userMessage, () => turn.userLine ?? null);
  const lines = turn.assistantLines ?? [];
  let i = 0;
  add('assistant', turn.assistantMessage, (start) => {
    while (i + 1 < lines.length && lines[i + 1].start <= start) i++;
    return lines[i]?.line ?? null;
  });
  return out;
}

/**
 * Store the passages of one indexed turn, replacing what was stored for it. Call inside the transaction that
 * writes (or has just read) the exchange row, so a turn and its passages are never seen apart.
 * `lines`: left out, it follows from the passages - recorded when each of them has its line.
 */
export function writePassages(
  db: Database.Database,
  exchangeId: string,
  passages: readonly PreparedPassage[],
  lines: number = passages.every((p) => p.line !== null) ? LINES_RECORDED : LINES_PENDING,
): void {
  const owner = (db.prepare(`
    INSERT INTO passage_owners (exchange_id, version, lines) VALUES (?, ?, ?)
    ON CONFLICT(exchange_id) DO UPDATE SET version = excluded.version, lines = excluded.lines
    RETURNING n
  `).get(exchangeId, PASSAGE_VERSION, lines) as { n: number }).n;
  db.prepare('DELETE FROM passages WHERE owner = ?').run(owner);

  const findText = db.prepare('SELECT id FROM passage_texts WHERE hash = ?');
  const addText = db.prepare('INSERT INTO passage_texts (hash) VALUES (?)');
  const addTerms = db.prepare('INSERT INTO passages_fts (rowid, terms) VALUES (?, ?)');
  const addPassage = db.prepare(
    'INSERT INTO passages (owner, seq, role, char_start, char_end, line, text_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  passages.forEach((p, seq) => {
    let id = (findText.get(p.hash) as { id: number } | undefined)?.id;
    if (id === undefined) {
      id = Number(addText.run(p.hash).lastInsertRowid);
      addTerms.run(id, passageTerms(p.text).join(' '));
    }
    addPassage.run(owner, seq, ROLE_CODE[p.role], p.start, p.end, p.line, id);
  });
}

const UNUSED_TEXTS = 'SELECT t.id FROM passage_texts t WHERE NOT EXISTS (SELECT 1 FROM passages p WHERE p.text_id = t.id)';

/** Whether the index holds a text no turn holds any more. */
export function hasUnusedPassageTexts(db: Database.Database): boolean {
  return db.prepare(`${UNUSED_TEXTS} LIMIT 1`).get() !== undefined;
}

/**
 * Remove the index rows of texts no turn holds any more (their turns were deleted, replaced by a longer
 * snapshot, or cut again). At most `max` per call, in one short transaction; returns how many went.
 */
export function collectUnusedPassageTexts(db: Database.Database, max = 2000): number {
  if (!hasPassageTables(db)) return 0;
  if (!hasUnusedPassageTexts(db)) return 0;
  const unused = db.prepare(`${UNUSED_TEXTS} LIMIT ?`);
  return db.transaction(() => {
    // Selected again under the write lock: a turn indexed meanwhile may hold the text by now.
    const ids = unused.all(max) as Array<{ id: number }>;
    const terms = db.prepare('DELETE FROM passages_fts WHERE rowid = ?');
    const text = db.prepare('DELETE FROM passage_texts WHERE id = ?');
    for (const { id } of ids) {
      terms.run(id);
      text.run(id);
    }
    return ids.length;
  }).immediate();
}
