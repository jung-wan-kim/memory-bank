import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase, insertExchange } from '../src/db.js';
import {
  analyzeQuery, choosePassages, keywordTurns, lineToRead, lookupTerms, matchTurn, openingPassage, passagePlaces, passagesPending,
  TEXTS_MAX, wordsHeld, type PassageMatch,
} from '../src/passage-search.js';
import { passagesOfTurn } from '../src/passages.js';
import type { ConversationExchange } from '../src/types.js';
import { vecAt } from './helpers/search-seed.js';

let dir: string;
let db: Database.Database;
const before = process.env.MEMORY_BANK_DB_PATH;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-passage-search-'));
  process.env.MEMORY_BANK_DB_PATH = path.join(dir, 'db.sqlite');
  db = initDatabase();
});
afterEach(() => {
  db.close();
  if (before === undefined) delete process.env.MEMORY_BANK_DB_PATH; else process.env.MEMORY_BANK_DB_PATH = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

const turn = (id: string, userMessage: string, assistantMessage: string, over: Partial<ConversationExchange> = {}): ConversationExchange => ({
  id, project: 'p', timestamp: '2026-10-01T00:00:00.000Z', userMessage, assistantMessage,
  archivePath: `/archive/${id}.jsonl`, lineStart: 1, lineEnd: 2, ...over,
});
function store(...turns: ConversationExchange[]): void {
  db.transaction(() => {
    for (const t of turns) insertExchange(db, t, vecAt(0.5), undefined, passagesOfTurn({ ...t, userLine: t.lineStart }));
  })();
}
const find = (query: string, want = 10, ...filter: Parameters<typeof keywordTurns>[3][]) =>
  keywordTurns(db, analyzeQuery(db, query), want, ...filter).ids;

describe('analyzeQuery', () => {
  it('leaves English function words out, unless there is nothing else', () => {
    store(turn('a', 'the release', 'which one'));
    expect(analyzeQuery(db, 'which of the release notes is it').terms.map((t) => t.text)).toEqual(['release', 'notes']);
    expect(analyzeQuery(db, 'to be or not to be').terms.map((t) => t.text)).toEqual(['to', 'be', 'or', 'not']);
  });

  it('a rarer term weighs more', () => {
    store(...Array.from({ length: 20 }, (_, i) => turn(`t${i}`, `deploy number ${i}`, i === 0 ? 'quokka' : 'done')));
    const [common, rare] = analyzeQuery(db, 'deploy quokka').terms;
    expect(rare.weight).toBeGreaterThan(common.weight * 5);
  });

  it('sees turns another connection has added', () => {
    store(turn('a', 'first', 'x'));
    expect(analyzeQuery(db, 'quokka').terms[0].count).toBe(0);
    const other = initDatabase();
    insertExchange(other, turn('b', 'quokka', 'y'), vecAt(0.5), undefined, passagesOfTurn({ userMessage: 'quokka', assistantMessage: 'y' }));
    other.close();
    expect(analyzeQuery(db, 'quokka').terms[0].count).toBe(1);
    expect(find('quokka')).toEqual(['b']);
  });

  // Counts are remembered while the index stays about the same size. A word asked for before any turn had it was
  // remembered as absent, and a server that runs for days went on not looking it up.
  it('a word that was nowhere is found as soon as a turn has it, in an index that hardly grew', () => {
    store(...Array.from({ length: 200 }, (_, i) => turn(`t${i}`, `ordinary question ${i}`, `ordinary answer ${i}`)));
    expect(find('quokka')).toEqual([]);
    store(turn('late', 'a quokka', 'at last'));
    expect(find('quokka')).toEqual(['late']);
  });

  it('knows how fully the query names a project', () => {
    store(
      turn('a', 'q', 'a', { project: '-Users-me-Project-fde-maker' }),
      turn('b', 'q', 'a', { project: '-Users-me-Project-fde-reader' }),
      turn('c', 'q', 'a', { project: '-Users-me-Project-memory-bank' }),
    );
    const { projects } = analyzeQuery(db, 'fde-maker push blocked');
    expect(projects.get('-Users-me-Project-fde-maker')).toBeGreaterThan(0.6);
    expect(projects.get('-Users-me-Project-fde-reader')!).toBeLessThan(projects.get('-Users-me-Project-fde-maker')! / 3);
    expect(projects.has('-Users-me-Project-memory-bank')).toBe(false);
  });
});

describe('keywordTurns', () => {
  it('finds a Korean word whatever particle is attached to it, on either side', () => {
    store(turn('a', '권한설정이 풀렸다', '원인을 찾았다'), turn('b', '날씨', '맑음'));
    expect(find('권한 설정을')).toEqual(['a']);
  });

  it('finds what stands far beyond the start of a long turn', () => {
    const filler = Array.from({ length: 400 }, (_, i) => `line ${i} of the log says nothing`).join('\n');
    store(turn('long', 'run it', `${filler}\nthe culprit was a quokka in the cable`), turn('short', 'run it', 'nothing'));
    expect(find('quokka cable')).toEqual(['long']);
  });

  it('applies the date before the cut: an old turn behind many better matches is found', () => {
    store(
      ...Array.from({ length: 900 }, (_, i) => turn(`new${i}`, `quokka ${i}`, 'quokka quokka', { timestamp: '2026-11-01T00:00:00.000Z' })),
      turn('old', 'long ago', `a quokka among ${'many other words '.repeat(12)}`, { timestamp: '2026-01-01T00:00:00.000Z' }),
    );
    const filter = { clause: ' AND e.timestamp <= ?', params: ['2026-06-01'], exclude: '' };
    expect(find('quokka', 10, filter)).toEqual(['old']);
    expect(keywordTurns(db, analyzeQuery(db, 'quokka'), 10, filter).truncated).toBe(false);
  });

  it('a text several turns hold proposes the newest of them', () => {
    store(...['2026-10-01', '2026-10-03', '2026-10-02'].map((day) => turn(day, 'the quokka prompt', 'ok', { timestamp: `${day}T00:00:00.000Z` })));
    expect(find('quokka prompt')).toEqual(['2026-10-03']);
  });

  it('says that it stopped before it had enough turns', () => {
    // One turn with more matching passages than a lookup may read, and another one behind them.
    const text = Array.from({ length: TEXTS_MAX + 50 }, (_, i) => `quokka ${i} ${'x'.repeat(200)}`).join('\n\n');
    store(turn('huge', 'q', text), turn('other', 'q', `${'a word '.repeat(35)}quokka`));
    const found = keywordTurns(db, analyzeQuery(db, 'quokka'), 5);
    expect(found).toEqual({ ids: ['huge'], truncated: true });
  });

  it('a query whose words are nowhere finds nothing', () => {
    store(turn('a', 'one', 'two'));
    expect(find('quokka')).toEqual([]);
    expect(find('…')).toEqual([]);
  });

  it('looks the common terms up only when nothing rarer is left', () => {
    const term = (text: string, count: number) => ({ text, count, weight: 1, words: [] });
    const q = { terms: [term('common', 900), term('a', 3), term('b', 4), term('c', 5), term('absent', 0)], termTotal: 5, wordTotal: 5, words: [], texts: 5000, projects: new Map() };
    expect(lookupTerms(q)).toEqual(['a', 'b', 'c']);
    expect(lookupTerms({ ...q, terms: q.terms.slice(0, 2) })).toEqual(['a', 'common']);
  });
});

describe('matchTurn', () => {
  const query = (text: string) => {
    store(turn('seed', 'seed', 'seed'));
    return analyzeQuery(db, text);
  };

  it('a Latin word counts only as a whole word, a Korean one anywhere', () => {
    const q = query('port 설정');
    const held = (text: string) => matchTurn(q, turn('x', '', text)).passages.length;
    expect([held('the port'), held('a report'), held('portable'), held('port를 연다'), held('초기설정값')]).toEqual([1, 0, 0, 1, 1]);
  });

  it('all words in one passage beat the same words spread over a turn', () => {
    const q = query('cable quokka');
    const together = matchTurn(q, turn('x', '', `quokka cable ${'x '.repeat(30)}`));
    const apart = matchTurn(q, turn('y', '', `quokka ${'x '.repeat(600)} cable`));
    expect(together.words).toBeGreaterThan(apart.words);
  });

  it('gives the passages that hold the words, best first, as ranges of the messages', () => {
    const q = query('quokka cable');
    const t = turn('x', 'what about the cable', `${'nothing here. '.repeat(45)}\n\nthe quokka bit the cable`);
    const { passages } = matchTurn(q, t);
    const shown = passages.map((p) => (p.role === 'user' ? t.userMessage : t.assistantMessage).slice(p.start, p.end));
    expect(shown).toEqual([expect.stringMatching(/the quokka bit the cable$/), 'what about the cable']);
  });

  it('the similarity of the turn decides between turns that hold no word of the query', () => {
    const q = query('quokka');
    const none = turn('x', 'other', 'words');
    expect(matchTurn(q, none).passages).toEqual([]);
    expect(matchTurn(q, none, 0.9).score).toBeGreaterThan(matchTurn(q, none, 0.8).score);
    expect(matchTurn(q, none).words).toBe(0);
  });

  it('counts a word as often as the index does when lower-casing changes the length of the text', () => {
    // 'İ'.toLowerCase() is two code units: the ranges must still be those of the message as it is.
    const q = query('quokka');
    const text = `${'İ'.repeat(150)}\n\nquokka`;
    const [match] = matchTurn(q, turn('x', '', text)).passages;
    expect(text.slice(match.start, match.end)).toContain('quokka');
  });

  it('wordsHeld: the words of the query a turn or the name of its project has', () => {
    const q = query('release memory-bank 정책');
    expect(wordsHeld(q, turn('x', 'the release', '정책을 바꿨다', { project: '-Users-me-memory-bank' }))).toEqual(['release', 'memory', 'bank', '정책']);
    expect(wordsHeld(q, turn('x', 'releases', '정 책'))).toEqual([]);
  });
});

describe('what a result shows', () => {
  const passage = (role: 'user' | 'assistant', start: number, end: number, score: number): PassageMatch => ({ role, start, end, score });

  it('spends the budget on the best passages of all turns, in reading order', () => {
    const chosen = choosePassages([
      { score: 10, passages: [passage('assistant', 500, 600, 3), passage('user', 0, 100, 2)] },
      { score: 4, passages: [passage('assistant', 0, 100, 3)] },
    ], 200);
    expect(chosen).toEqual([[passage('user', 0, 100, 2), passage('assistant', 500, 600, 3)], []]);
  });

  it('shows the best passage even when it is larger than the budget', () => {
    expect(choosePassages([{ score: 1, passages: [passage('user', 0, 280, 1)] }], 100)[0]).toHaveLength(1);
    expect(choosePassages([], 100)).toEqual([]);
  });

  it('a turn without a word of the query shows how its answer starts', () => {
    expect(openingPassage(turn('x', 'q', '  The answer.'))).toMatchObject({ role: 'assistant', start: 2 });
    expect(openingPassage(turn('x', 'only a question', ''))).toMatchObject({ role: 'user', start: 0 });
    expect(openingPassage(turn('x', '', ''))).toBeUndefined();
  });

  it('sends the reader to a message short enough to read at once, before a better passage in a huge one', () => {
    const huge = Array.from({ length: 40 }, (_, i) => ({ role: 'user' as const, start: i * 280, end: i * 280 + 270, line: 3 }));
    const short = { role: 'assistant' as const, start: 0, end: 200, line: 8 };
    const inHuge = passage('user', 280, 550, 9);
    const inShort = passage('assistant', 0, 200, 2);
    expect(lineToRead([...huge, short], [inHuge, inShort])).toBe(8);
    expect(lineToRead(huge, [inHuge])).toBe(3);
    expect(lineToRead(huge.map((p) => ({ ...p, line: null })), [inHuge])).toBeNull();
  });
});

describe('turns that are not cut yet', () => {
  it('are pending until each has its passages', () => {
    store(turn('a', 'q', 'a'));
    expect(passagesPending(db)).toBe(false);
    insertExchange(db, turn('b', 'quokka', 'a'), vecAt(0.5)); // what a version without passages does
    expect(passagesPending(db)).toBe(true);
    expect(passagePlaces(db, 'b')).toEqual([]);
    store(turn('b', 'quokka', 'a'));
    expect(passagesPending(db)).toBe(false);
    expect(passagePlaces(db, 'b')).toHaveLength(2);
  });
});
