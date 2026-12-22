/**
 * The passage index: how a turn is cut (src/passages.ts) and how what is missing gets into it (src/passage-backfill.ts).
 * monotonicity-ok: emptied tables, older rules, unused texts and stopped runs are inputs of one property now.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { deleteExchanges, insertExchange } from '../src/db.js';
import { isNoiseExchange } from '../src/noise.js';
import { parseConversation } from '../src/parser.js';
import { cutPendingTurns, dropUnusedPassageTexts, passageBackfillPending, recordPassageLines } from '../src/passage-backfill.js';
import {
  asStored, isUnspaced, LINES_UNAVAILABLE, NO_PASSAGES, PASSAGE_MAX_CHARS, PASSAGE_TARGET_CHARS, PASSAGE_VERSION, passageHash, passagesOfTurn,
  passageTerms, type PassageSpan, splitPassages, writePassages,
} from '../src/passages.js';
import { ensureSchema } from '../src/schema.js';
import type { Batches } from '../src/sql.js';
import type { ConversationExchange } from '../src/types.js';
import { explore, sharedDb } from './kit/interleave.js';
import { everyList, forAll } from './kit/property.js';
import { addTurn, one } from './kit/rows.js';
import { anyText, anyTranscript, turn as aTurn } from './kit/transcript.js';
import { emptyDb, tempDir } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));

type Db = Database.Database;

const anyPiece = fc.oneof(anyText, fc.string({ unit: 'binary', maxLength: 300 }),
  fc.constantFrom('\n\n', '. ', '😀'.repeat(150), '한'.repeat(400), `${'x'.repeat(279)}\uD83D ${'x'.repeat(279)}\uDE00`, '漢字を書く。'.repeat(60), 'a/b.c'.repeat(90), '\u{20000}'.repeat(200), `x${'\u{20000}'.repeat(200)}`));
/** Whether passages hold every character that is no space, once and in order, and none is too long, empty or cut within a character. */
const isCutWell = (text: string, passages: PassageSpan[], longest: number): boolean => [...passages, { start: text.length, end: text.length }].every(({ start, end }, i) => {
  const [passage, before] = [text.slice(start, end), passages[i - 1]?.end ?? 0];
  const isWhole = passage.length <= longest && passage === passage.trim() && !(/[\uD800-\uDBFF]$/.test(passage) && /^[\uDC00-\uDFFF]/.test(text.slice(end)));
  return start >= before && text.slice(before, start).trim() === '' && isWhole && (end > start || i === passages.length);
});
it('every text of up to six signs is cut well, and those that differ in white space only have the same hash and the same terms', () => {
  const termsUnder = new Map<string, string>();
  for (const signs of everyList(['a', '가', ' ', '\n', '\u0301', '\uD83D', '\uDE00'], 6)) {
    const text = signs.join('');
    const [hash, terms] = [passageHash(text).toString('hex'), passageTerms(text).join()];
    if (!isCutWell(text, splitPassages(text, 2, 3), 3) || (termsUnder.get(hash) ?? terms) !== terms) throw new Error(JSON.stringify(text));
    termsUnder.set(hash, terms);
  }
}, 60_000);
forAll('passages hold every character that is no space once and in order and every term, are not too long, and end where it is good', [
  fc.array(anyPiece, { maxLength: 8 }),
], (pieces) => {
  const whole = pieces.join('\n\n');
  const passages = passagesOfTurn({ userMessage: ' ', assistantMessage: whole });
  const text = asStored(whole);
  expect(isCutWell(text, passages, PASSAGE_MAX_CHARS)).toBe(true);
  for (const { start, end, text: passage } of passages) {
    expect(passage === text.slice(start, end) && passage.isWellFormed()).toBe(true);
    const later = text.slice(start + PASSAGE_TARGET_CHARS / 2, start + PASSAGE_MAX_CHARS); // where the end is looked for, when the rest is too long
    const best = [/\n\s*\n/, /\n/, /\s/].find((kind) => kind.test(later));
    if (best && start + PASSAGE_MAX_CHARS < text.length) expect(/^\s*/.exec(text.slice(end))![0]).toMatch(best);
  }
  // Only a run of letters that is longer than a passage may be is cut within a word.
  const isWhole = !text.split(/[^\p{L}\p{N}\p{M}]/u).some((run) => run.length > PASSAGE_TARGET_CHARS / 2);
  if (isWhole) expect(passages.flatMap(({ text: passage }) => passageTerms(passage))).toEqual(passageTerms(text));
  expect([asStored(text), Buffer.from(whole).toString()]).toEqual([text, text]);
}, { runs: 600 });

it('texts are cut as they were when the version of the rules got its number', () => {
  const texts = ['한 문장이다. '.repeat(60), `${'word '.repeat(90)}\n\n${'x'.repeat(700)}`, '漢字を書く。'.repeat(80), 'a/b.c?d=1&'.repeat(70), `line one\nline two\n${'긴 줄 '.repeat(120)}`, 'Don\'t "stop". Éa 7z R2D2'];
  const print = createHash('md5').update(JSON.stringify(texts.map((text) => [splitPassages(text), passageTerms(text)]))).digest('hex');
  expect(print, 'Texts are cut otherwise now. Raise PASSAGE_VERSION, so that all are cut again, and put this here for it').toBe({ 1: '79a3bc64f28a2076ed5f951d87b360e3' }[PASSAGE_VERSION]);
});

it('the tokenizer of SQLite finds every letter and digit there is as the term it was given', () => {
  const db = emptyDb();
  db.exec(`CREATE VIRTUAL TABLE t USING fts5(x, content='', tokenize='unicode61'); CREATE VIRTUAL TABLE temp.found USING fts5vocab(main, t, 'instance')`);
  const given = Array.from({ length: 0x110000 }, (_, code) => ({ doc: code + 1, terms: passageTerms(String.fromCodePoint(code)) }))
    .filter(({ terms }) => terms.length > 0);
  expect(given.length).toBeGreaterThan(130_000);
  const add = db.prepare('INSERT INTO t (rowid, x) VALUES (?, ?)');
  db.transaction(() => { for (const { doc, terms } of given) add.run(doc, terms.join(' ')); })();
  const found = new Map(db.prepare('SELECT doc, count(*) FROM temp.found GROUP BY doc').raw().all() as Array<[number, number]>);
  expect(given.filter(({ doc, terms }) => found.get(doc) !== terms.length)).toEqual([]);
}, 60_000);

const spaces = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter((c) => /\s/.test(c)); // all 25
const anyWord = fc.oneof(anyText, fc.constantFrom('e', '\u0301', '한', '\u1100', '\u1161', 'İ'));
forAll('texts that differ in white space have the same terms and the same hash, and others another', [
  fc.array(anyWord, { maxLength: 6 }), fc.constantFrom(...spaces), fc.constantFrom(...spaces),
], (words, a, b) => {
  const [text, other] = [words.join(a + b), b + words.join(b) + a];
  const terms = passageTerms(text);
  expect(terms).toEqual(passageTerms(other));
  expect(passageHash(text)).toEqual(passageHash(other));
  for (const another of [passageHash(`${text}x`), passageHash(text, PASSAGE_VERSION + 1)]) expect(another).not.toEqual(passageHash(text));
  expect(terms.filter((term) => (isUnspaced(term) ? [...term].length > 2 : /\s/.test(term)))).toEqual([]);
  const pairs = Array.from(text.matchAll(/(?=([가-힣]{2}))/g), ([, pair]) => pair); // so a word is found with any ending
  expect(pairs.filter((pair) => !terms.includes(pair))).toEqual([]);
}, { runs: 300 });

/** The passages of every turn, with `what` else is known of them, and the texts there are with the terms each is found by. */
const indexOf = (db: Db, what = 'o.answers'): unknown => {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.terms USING fts5vocab(main, passages_fts, 'instance')`);
  return {
    passages: db.prepare(`SELECT o.exchange_id, o.version, p.seq, p.role, p.char_start, p.char_end, hex(t.hash), ${what} FROM passage_owners o
      LEFT JOIN passages p ON p.owner = o.n LEFT JOIN passage_texts t ON t.id = p.text_id ORDER BY 1, 3`).raw().all(),
    texts: db.prepare(`SELECT hex(hash), words FROM passage_texts LEFT JOIN (SELECT doc, group_concat(term, ' ' ORDER BY "offset") AS words
      FROM temp.terms GROUP BY doc) ON doc = id ORDER BY 1`).raw().all(),
    documents: one(db, 'SELECT count(*) FROM passages_fts_docsize'),
  };
};
const backfill = async (db: Db, batches: Batches = { pauseMs: 0 }): Promise<void> => {
  cutPendingTurns(db, batches);
  await recordPassageLines(db, batches);
  dropUnusedPassageTexts(db, batches);
};

const TABLES = ['passage_owners', 'passages', 'passage_texts', 'passages_fts'];
const anyLack = fc.record({
  ways: fc.array(fc.constantFrom('cut', 'not cut', 'cut by older rules', 'cut by later rules'), { minLength: 1, maxLength: 5 }),
  lost: fc.oneof(fc.subarray(TABLES), fc.subarray(TABLES, { minLength: 1, maxLength: 1 })), how: fc.constantFrom('DELETE FROM', 'DROP TABLE'),
  lostBefore: fc.integer({ min: 1, max: 6 }), deleted: fc.nat(9), batches: fc.nat(9),
});
forAll('whatever the index lacks, the next runs make it whole', [
  fc.array(anyTranscript, { minLength: 1, maxLength: 2 }), fc.constantFrom('there', 'gone', 'closed', 'another'), anyLack,
], async (transcripts, state, { ways, lost, how, lostBefore, deleted, batches }) => {
  const [db, fresh, dir] = [emptyDb(), emptyDb(), tempDir('archive')];
  const files = transcripts.map((_, n) => path.join(dir, `${n}.jsonl`));
  files.forEach((file, n) => fs.writeFileSync(file, transcripts[n].join('')));
  const turns = (await Promise.all(files.map((file) => parseConversation(file, '-p', file)))).flat();

  const index = (turn: ConversationExchange, n: number): void => {
    const way = ways[n % ways.length];
    const isLater = way === 'cut by later rules' && lost.length === 0;
    const passages = isNoiseExchange(turn.userMessage, turn.isSidechain ? 1 : 0) ? [] : passagesOfTurn(turn);
    for (const at of n === deleted ? [db] : [db, fresh]) {
      insertExchange(at, turn, null, undefined, way === 'not cut' && at === db ? undefined : passages);
      if (!isLater && !(way === 'cut by older rules' && at === db)) continue;
      writePassages(at, turn.id, passages.map((passage) => ({ ...passage, text: `${way} ${passage.text}` })), turn.assistantLines); // another hash, other terms
      at.prepare('UPDATE passage_owners SET version = version + ? WHERE exchange_id = ?').run(isLater ? 1 : -1, turn.id);
    }
  };
  const lose = (): void => {
    for (const table of lost) db.exec(`${how} ${table}`.replace('DELETE FROM passages_fts', `INSERT INTO passages_fts(passages_fts) VALUES('delete-all')`));
    db.pragma('user_version = 0');
    ensureSchema(db);
  };
  for (const [n, turn] of [...turns.slice(0, lostBefore), null, ...turns.slice(lostBefore)].entries()) {
    if (turn) index(turn, n);
    else lose();
  }
  deleteExchanges(db, turns.filter((_, n) => n + Number(n >= lostBefore) === deleted).map((turn) => turn.id), 1, { pauseMs: 0 });
  for (const file of state === 'there' ? [] : files) {
    fs.renameSync(file, `${file}.away`);
    if (state === 'closed') fs.mkdirSync(file);
    if (state === 'another') fs.writeFileSync(file, aTurn('another question', 'another answer').repeat(30));
  }

  let left = batches;
  if (passageBackfillPending(db)) await backfill(db, { pauseMs: 0, maxItems: 1, stop: () => left-- <= 0 });
  if (passageBackfillPending(db)) await backfill(db);
  await backfill(fresh);
  expect(indexOf(db, '0')).toEqual(indexOf(fresh, '0'));
  const known = db.prepare(`SELECT DISTINCT CASE WHEN answers LIKE '[[%' THEN 'lines' ELSE answers END FROM passage_owners`).pluck().all();
  expect([NO_PASSAGES, LINES_UNAVAILABLE, 'lines', ...(state === 'closed' ? [null] : [])]).toEqual(expect.arrayContaining(known));
  expect(passageBackfillPending(db)).toBe(known.includes(null));
  for (const file of state === 'closed' ? files : []) { // it can be read again
    fs.rmdirSync(file);
    fs.renameSync(`${file}.away`, file);
  }
  await backfill(db);
  if (state === 'there' || state === 'closed') expect(indexOf(db)).toEqual(indexOf(fresh));
}, { runs: 250, examples: [[[[aTurn('a', 'x')], [aTurn('b', 'y')]], 'there', { ways: ['cut'], lost: ['passage_texts'], how: 'DELETE FROM', lostBefore: 1, deleted: 0, batches: 0 }]] });

it('a turn that comes with a text while it is taken out has it in the index', async () => {
  const db = emptyDb();
  const add = (to: Db): string => addTurn(to, { id: 'x', archivePath: '/f', userMessage: 'same', assistantMessage: 'text' });
  deleteExchanges(db, [add(db)]);
  const LOST = 'SELECT count(*) FROM passages WHERE text_id NOT IN (SELECT id FROM passage_texts) OR text_id NOT IN (SELECT id FROM passages_fts_docsize)';
  const { states } = await explore({
    processes: [{ pid: 1, run: () => dropUnusedPassageTexts(sharedDb(), { pauseMs: 0 }) }, { pid: 2, run: () => add(sharedDb()) }],
    db: db.serialize(), check: (view) => view.db((d) => expect(one(d, LOST)).toBe(0)),
  });
  expect(states).toBeGreaterThan(5);
});

const anyQuery = fc.array(fc.constantFrom('배포', '설정을', 'index', 'the', 'x', '검색'), { minLength: 1, maxLength: 5 });
forAll('no share of the query is over one, and what is shown of the turns fits', [
  fc.array(anyText, { minLength: 1, maxLength: 4 }), anyQuery, fc.integer({ min: 300, max: 2500 }),
], async (texts, words, budget) => {
  const { analyzeQuery, choosePassages, matchTurn } = await import('../src/passage-search.js');
  const db = emptyDb();
  const turns = texts.map((userMessage, i) => ({ project: '-p', userMessage, assistantMessage: texts[texts.length - 1 - i] }));
  for (const turn of turns) addTurn(db, turn);
  const query = analyzeQuery(db, words.join(' '));
  const matched = turns.map((turn) => matchTurn(query, turn, 0));
  expect(matched.every(({ words: score }) => score >= 0 && score <= 7.3 + 1e-9)).toBe(true); // the weights of the words add up to 7.3
  expect(choosePassages(matched, budget).flat().reduce((sum, { start, end }) => sum + end - start, 0)).toBeLessThanOrEqual(budget);
}, { runs: 100 });
