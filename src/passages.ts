import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { hasTable } from './sql.js';

/**
 * The passage index: every turn cut into short passages, each found by its words, so that a search can answer with the
 * passage and not with the beginning of the turn. No text is copied - a passage is a range of a message in `exchanges`.
 *  - `passage_owners`: a turn that has been cut, by which version of the rules, and whether the lines are known;
 *  - `passages`: its passages, in order, with the line of the transcript that holds each;
 *  - `passage_texts`: one row for a text, however many turns repeat it (a third of all passages are repeated prompts);
 *  - `passages_fts`: the terms of each text, under the same id.
 */

/** Raise it when splitPassages or passageTerms return something else: every turn is cut again then. */
export const PASSAGE_VERSION = 1;
export const PASSAGE_TARGET_CHARS = 200; // configurable-ok: on-disk format, see PASSAGE_VERSION
export const PASSAGE_MAX_CHARS = 280; // configurable-ok: on-disk format, see PASSAGE_VERSION
/** What is known of the lines of a turn's passages: nothing yet, all, that they are not to be had, or that it has no passages. */
export const LINES_PENDING = 0;
export const LINES_RECORDED = 1;
export const LINES_UNAVAILABLE = 2;
export const LINES_NONE = 3;

const ROLES = ['user', 'assistant'] as const;
export type PassageRole = (typeof ROLES)[number];
export const roleOfCode = (code: number): PassageRole => ROLES[code];
export interface PassageSpan { start: number; end: number }

/** Where a passage may end, best first: a blank line, a line end, a sentence end, a space. */
const BREAKS = [/\n\s*\n/g, /\n/g, /[.!?。]["')\]]?\s/g, /\s/g];
/** How much of a full window becomes one passage: up to the first good break past the target, else to the last one before it. */
function lengthOfPassage(window: string, target: number): number {
  for (const kind of BREAKS) {
    const ends = Array.from(window.matchAll(kind), (found) => found.index + found[0].length).filter((end) => end >= target / 2);
    if (ends.length > 0) return ends.find((end) => end >= target) ?? ends[ends.length - 1];
  }
  return /[\uD800-\uDBFF]$/.test(window) ? window.length - 1 : window.length;
}

/** Cut a message: ranges in order that begin and end with a character that is no space, and together hold every such one. */
export function splitPassages(text: string, target: number = PASSAGE_TARGET_CHARS, max: number = PASSAGE_MAX_CHARS): PassageSpan[] {
  const spans: PassageSpan[] = [];
  const nextStart = (from: number): number => from + text.slice(from).search(/\S|$/);
  for (let start = nextStart(0); start < text.length;) {
    const window = text.slice(start, start + max);
    const end = start + (start + max < text.length ? lengthOfPassage(window, target) : window.length);
    spans.push({ start, end: start + text.slice(start, end).trimEnd().length });
    start = nextStart(end);
  }
  return spans;
}

/** Scripts written without spaces between the parts of a word (Korean: between a word and its particles). */
const UNSPACED = '\\p{Script=Hangul}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}';
const UNSPACED_START = new RegExp(`^[${UNSPACED}]`, 'u');
const RUNS = new RegExp(`[${UNSPACED}]+|[^${UNSPACED}]+`, 'gu');
/** All but letters and digits, and the letters that were marks in Unicode 6.1, by which the tokenizer of SQLite goes. */
export const BETWEEN_WORDS = /(?:[^\p{L}\p{N}]|[\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3])+/u;
export const isUnspaced = (word: string): boolean => UNSPACED_START.test(word);

/** The words of a text in lower case, cut where an unspaced script begins or ends. */
export const passageWords = (text: string): string[] =>
  text.normalize('NFC').toLowerCase().split(BETWEEN_WORDS).flatMap((word) => word.match(RUNS) ?? []);

/**
 * What a word is found by: itself, or its overlapping pairs of characters in an unspaced script. "설정을" and "설정이"
 * have the pair of "설정", and the ranking makes little of the pairs that are in every sentence.
 */
export function termsOfWord(word: string): string[] {
  if (word.length === 1 || !isUnspaced(word)) return [word];
  return Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2));
}

/** The terms of a text, for the index and for a query. */
export const passageTerms = (text: string): string[] => passageWords(text).flatMap(termsOfWord);
/** The same for texts that differ in white space only, which have the same terms; another one in each version. */
export const passageHash = (text: string, version: number = PASSAGE_VERSION): Buffer =>
  createHash('sha256').update(`${version} ${text.replace(/\s+/g, ' ').trim()}`).digest().subarray(0, 16);

/** An older database that is only read has none. */
export const hasPassageTables = (db: Database.Database): boolean => hasTable(db, 'passages_fts');
/** A text as it comes back from the database: half of a character is stored as U+FFFD. */
export const asStored = (text: string): string => text.replace(/\p{Surrogate}/gu, '\uFFFD');

/** The messages of a turn, with the lines of the transcript they came from when those are known. */
export interface TurnText {
  userMessage: string;
  assistantMessage: string;
  userLine?: number;
  /** Where in `assistantMessage` each message of the answer starts, and its line, in order. */
  assistantLines?: ReadonlyArray<{ start: number; line: number }>;
}
export interface PreparedPassage extends PassageSpan {
  role: PassageRole;
  line: number | null;
  text: string;
}

/** Cut a turn: the question, then the answer. */
export function passagesOfTurn({ userMessage, assistantMessage, userLine, assistantLines = [] }: TurnText): PreparedPassage[] {
  const cut = (role: PassageRole, message: string, lineAt: (start: number) => number | undefined): PreparedPassage[] => {
    const text = asStored(message);
    return splitPassages(text).map((span) => ({ ...span, role, line: lineAt(span.start) ?? null, text: text.slice(span.start, span.end) }));
  };
  return [
    ...cut('user', userMessage, () => userLine),
    ...cut('assistant', assistantMessage, (start) => assistantLines.filter((message) => message.start <= start).at(-1)?.line),
  ];
}

/** What follows from the passages: a turn whose lines were looked for in vain says so itself. */
function linesOf(passages: readonly PreparedPassage[]): number {
  if (passages.length === 0) return LINES_NONE;
  return passages.every((passage) => passage.line !== null) ? LINES_RECORDED : LINES_PENDING;
}

/** Store the passages of a turn in the place of those it had, in the transaction that writes or has just read the turn. */
export function writePassages(db: Database.Database, exchangeId: string, passages: readonly PreparedPassage[]): void {
  const owner = db.prepare(`
    INSERT INTO passage_owners (exchange_id, version, lines) VALUES (?, ?, ?)
    ON CONFLICT(exchange_id) DO UPDATE SET version = excluded.version, lines = excluded.lines RETURNING n
  `).pluck().get(exchangeId, PASSAGE_VERSION, linesOf(passages)) as number;
  db.prepare('DELETE FROM passages WHERE owner = ?').run(owner);
  const idOfText = db.prepare('SELECT id FROM passage_texts WHERE hash = ?').pluck();
  const addText = db.prepare('INSERT INTO passage_texts (hash) VALUES (?)');
  const addTerms = db.prepare('INSERT INTO passages_fts (rowid, terms) VALUES (?, ?)');
  const addPassage = db.prepare('INSERT INTO passages (owner, seq, role, char_start, char_end, line, text_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const [seq, { role, start, end, line, text }] of passages.entries()) {
    const hash = passageHash(text);
    let id = idOfText.get(hash) as number | undefined;
    if (id === undefined) {
      id = Number(addText.run(hash).lastInsertRowid);
      addTerms.run(id, passageTerms(text).join(' '));
    }
    addPassage.run(owner, seq, ROLES.indexOf(role), start, end, line, id);
  }
}
