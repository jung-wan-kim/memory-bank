import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deleteExchanges, initDatabase, insertExchange } from '../src/db.js';
import {
  collectUnusedPassageTexts, ensurePassageTables, hasPassageTables, hasUnusedPassageTexts, LINES_PENDING, LINES_RECORDED,
  PASSAGE_MAX_CHARS, PASSAGE_VERSION, passageHash, passagesOfTurn, passageTerms, splitPassages, writePassages,
} from '../src/passages.js';
import type { ConversationExchange } from '../src/types.js';
import { vecAt } from './helpers/search-seed.js';

const texts = (message: string) => splitPassages(message).map(({ start, end }) => message.slice(start, end));
const bare = (text: string) => text.replace(/\s+/g, '');

describe('splitPassages', () => {
  it('keeps every character that is not white space, once and in order', () => {
    const messages = [
      '',
      '   \n\n  ',
      'one line',
      '첫 문단입니다. '.repeat(40) + '\n\n' + '둘째 문단입니다. '.repeat(40),
      'x'.repeat(5000),
      Array.from({ length: 300 }, (_, i) => `- item ${i}`).join('\n'),
      `\n\n${'a b '.repeat(500)}\t\n끝`,
    ];
    for (const message of messages) {
      const passages = texts(message);
      expect(bare(passages.join(''))).toBe(bare(message));
      for (const passage of passages) {
        expect(passage).toBe(passage.trim());
        expect(passage.length).toBeGreaterThan(0);
        expect(passage.length).toBeLessThanOrEqual(PASSAGE_MAX_CHARS);
      }
    }
  });

  it('ends a passage at a paragraph rather than in the middle of the next one', () => {
    const first = `${'가나다 '.repeat(35)}끝.`;
    const second = `다음 문단. ${'라마바 '.repeat(60)}`;
    expect(texts(`${first}\n\n${second}`)[0]).toBe(first);
  });

  it('does not cut a character of two code units in half', () => {
    for (let shift = 0; shift < 3; shift++) {
      const message = 'x'.repeat(shift) + '😀'.repeat(400);
      for (const passage of texts(message)) expect(passage).toBe(passage.toWellFormed());
    }
  });
});

describe('passageTerms', () => {
  it('a Korean word shares its terms with the same word and a particle after it', () => {
    const particle = passageTerms('설정을');
    expect(passageTerms('설정')).toEqual(['설정']);
    expect(particle).toEqual(['설정', '정을']);
    // A compound written with and without a space has the parts in common.
    expect(passageTerms('검색 순위')).toEqual(['검색', '순위']);
    expect(passageTerms('검색순위')).toEqual(expect.arrayContaining(['검색', '순위']));
  });

  it('Latin words and numbers stay whole; a word is cut where the script changes', () => {
    expect(passageTerms('sqlite-vec를 v0.1.7로')).toEqual(['sqlite', 'vec', '를', 'v0', '1', '7', '로']);
    expect(passageTerms('README_KR')).toEqual(['readme', 'kr']);
  });

  it('decomposed Hangul (file names on macOS) gives the same terms as composed', () => {
    expect(passageTerms('설정'.normalize('NFD'))).toEqual(['설정']);
  });

  it('a text without a letter or digit has no term', () => {
    expect(passageTerms('--- *** … ()')).toEqual([]);
  });
});

describe('passagesOfTurn', () => {
  it('gives each passage of the answer the line of the message it is in', () => {
    const first = '첫 답변. '.repeat(60).trim();
    const second = '둘째 답변. '.repeat(60).trim();
    const passages = passagesOfTurn({
      userMessage: '질문', assistantMessage: `${first}\n\n${second}`,
      userLine: 7, assistantLines: [{ start: 0, line: 9 }, { start: first.length + 2, line: 14 }],
    });
    expect(passages[0]).toMatchObject({ role: 'user', line: 7, text: '질문' });
    const lineOf = (word: string) => new Set(passages.filter((p) => p.role === 'assistant' && p.text.startsWith(word)).map((p) => p.line));
    expect(lineOf('첫')).toEqual(new Set([9]));
    expect(lineOf('둘째')).toEqual(new Set([14]));
  });

  it('leaves the line open when it is not known', () => {
    expect(passagesOfTurn({ userMessage: 'q', assistantMessage: 'a' }).map((p) => p.line)).toEqual([null, null]);
  });
});

describe('the passage tables', () => {
  let dir: string;
  let db: Database.Database;
  const before = process.env.MEMORY_BANK_DB_PATH;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-passages-'));
    process.env.MEMORY_BANK_DB_PATH = path.join(dir, 'db.sqlite');
    db = initDatabase();
  });
  afterEach(() => {
    db.close();
    if (before === undefined) delete process.env.MEMORY_BANK_DB_PATH; else process.env.MEMORY_BANK_DB_PATH = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const turn = (id: string, userMessage: string, assistantMessage: string, line = 1): ConversationExchange => ({
    id, project: 'p', timestamp: '2026-10-01T00:00:00.000Z', userMessage, assistantMessage,
    archivePath: `/archive/${id}.jsonl`, lineStart: line, lineEnd: line + 1,
  });
  const store = (t: ConversationExchange) => insertExchange(db, t, vecAt(0.5), undefined, passagesOfTurn({ ...t, userLine: t.lineStart }));
  const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  const holding = (term: string) => (db.prepare('SELECT count(*) AS n FROM passages_fts WHERE passages_fts MATCH ?').get(`"${term}"`) as { n: number }).n;

  it('initDatabase creates them, and creating them again changes nothing', () => {
    expect(hasPassageTables(db)).toBe(true);
    store(turn('a', 'question', 'answer'));
    ensurePassageTables(db);
    expect(count('passages')).toBe(2);
  });

  it('a text that several turns hold is indexed once', () => {
    store(turn('a', '같은 지시문', 'first answer'));
    store(turn('b', '같은   지시문', 'second answer')); // white space does not make it another text
    expect(count('passages')).toBe(4);
    expect(count('passage_texts')).toBe(3);
    expect(holding('지시')).toBe(1);
  });

  it('writing a turn again replaces its passages', () => {
    const t = turn('a', 'question', 'old answer');
    store(t);
    writePassages(db, 'a', passagesOfTurn({ userMessage: 'question', assistantMessage: 'new reply' }));
    const rows = db.prepare(`
      SELECT o.version, o.lines, p.char_end FROM passages p JOIN passage_owners o ON o.n = p.owner WHERE o.exchange_id = 'a' ORDER BY p.seq
    `).all();
    expect(rows).toEqual([
      { version: PASSAGE_VERSION, lines: LINES_PENDING, char_end: 'question'.length },
      { version: PASSAGE_VERSION, lines: LINES_PENDING, char_end: 'new reply'.length },
    ]);
  });

  it('lines count as recorded only when every passage has one', () => {
    const lines = (id: string) => db.prepare('SELECT lines FROM passage_owners WHERE exchange_id = ?').pluck().get(id);
    store(turn('a', 'question', 'answer')); // the answer's line is not known
    store({ ...turn('b', 'question', 'answer'), assistantLines: [{ start: 0, line: 2 }] });
    expect([lines('a'), lines('b')]).toEqual([LINES_PENDING, LINES_RECORDED]);
  });

  it.each([
    ['a plain DELETE, as code that does not know these tables would do it', () => db.prepare(`DELETE FROM exchanges WHERE id = 'a'`).run()],
    ['deleteExchanges', () => deleteExchanges(db, ['a'])],
    ['INSERT OR REPLACE of the row', () => db.prepare('INSERT OR REPLACE INTO exchanges SELECT * FROM exchanges WHERE id = ?').run('a')],
  ])('a turn takes its passages along: %s', (_name, remove) => {
    store(turn('a', 'shared question', 'only here'));
    store(turn('b', 'shared question', 'stays'));
    remove();
    expect(db.prepare(`SELECT count(*) FROM passage_owners WHERE exchange_id = 'a'`).pluck().get()).toBe(0);
    expect(count('passages')).toBe(2);
    expect(count('passage_owners')).toBe(1);
  });

  it('the texts no turn holds any more are dropped from the index, the shared ones stay', () => {
    store(turn('a', 'shared question', 'only here'));
    store(turn('b', 'shared question', 'stays'));
    expect(hasUnusedPassageTexts(db)).toBe(false);
    db.prepare(`DELETE FROM exchanges WHERE id = 'a'`).run();

    expect(hasUnusedPassageTexts(db)).toBe(true);
    expect(collectUnusedPassageTexts(db)).toBe(1);
    expect(collectUnusedPassageTexts(db)).toBe(0);
    expect([holding('only'), holding('shared'), holding('stays')]).toEqual([0, 1, 1]);

    // A text that comes back is indexed again.
    store(turn('c', 'another', 'only here'));
    expect(holding('only')).toBe(1);
  });

  it('collects at most as many texts as it is told to', () => {
    store(turn('a', 'one', Array.from({ length: 6 }, (_, i) => `${`w${i} `.repeat(60)}`).join('\n\n')));
    db.prepare(`DELETE FROM exchanges WHERE id = 'a'`).run();
    const all = count('passage_texts');
    expect(collectUnusedPassageTexts(db, 3)).toBe(3);
    expect(count('passage_texts')).toBe(all - 3);
  });

  it('the hash is the same for a re-wrapped copy and another one for another text', () => {
    expect(passageHash('a b\n c')).toEqual(passageHash(' a  b c '));
    expect(passageHash('a b c')).not.toEqual(passageHash('a b d'));
  });
});
