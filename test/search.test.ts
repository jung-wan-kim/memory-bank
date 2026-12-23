/**
 * Searching conversations (src/search.ts, src/passage-search.ts, src/text-match.ts): every kind of search against the same
 * one written down without its shortcuts, on random indexes, questions and filters.
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { beforeEach, expect, it, vi } from 'vitest';
import { initDatabase, insertExchange } from '../src/db.js';
import { isNoiseExchange, OBSERVER_PROMPT_PREFIX } from '../src/noise.js';
import { isUnspaced, PASSAGE_VERSION, passagesOfTurn, passageTerms, passageWords, splitPassages, termsOfWord } from '../src/passages.js';
import { analyzeQuery, ENTRY_BUDGET, lookupTerms, matchTurn, MIN_LOOKUP_TERMS, outlineTurns, wordsHeld } from '../src/passage-search.js';
import {
  closestToConcepts, fuse, getSearchDb, knnK, nextK, NOISE_EXCHANGE_SQL, searchConversationsDetailed, searchMultipleConcepts, searchNotes, type SearchOptions,
} from '../src/search.js';
import { foldTerm, heldIn, needlesOf, WORD_BREAK } from '../src/text-match.js';
import { l2DistanceToSimilarity, nearest, putVector, storedVector, VEC0_KNN_K_MAX } from '../src/vectors.js';
import { during, embedded, placed, unit } from './kit/embeddings.js';
import { everyList, forAll } from './kit/property.js';
import { proves } from './kit/prove.js';
import { addTurn, day, vecAt } from './kit/rows.js';
import { watched } from './kit/steps.js';
import { emptyDb, machine, tempDir } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
const { dbFile } = machine();
initDatabase().close();

/** A row of the index. */
interface Row {
  id: string; file: string; line: number; end: number; project: string; timestamp: string; agent: string;
  user: string; assistant: string; sidechain: boolean;
  /** Radians from the question; null: it has no vector. */
  angle: number | null;
  cut: boolean;
}
const isNoise = (row: Row): boolean => (row.sidechain && row.user === 'Warmup') || row.user.startsWith(OBSERVER_PROMPT_PREFIX);
const turnOf = (row: Row): string => `${row.line}:${row.file}`;

const WORDS = ['배포', '배포를', '설정이', '정책과', '책', 'zebra', 'zebrafish', 'id7', 'R8', 'AS', 'café', 'MCP서버를', '한글을'.normalize('NFD'), 'sqlite-vec', 'the', '%', '😀'];
const someWords = fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 5 }).map((words) => words.join(' '));
/** Words, and words so far from them that they are in another passage. */
const anyMessage = fc.array(someWords, { minLength: 1, maxLength: 3 }).map((parts) => parts.join(` ${'filler '.repeat(45)}`));
const PROJECTS = ['-w-zebra', '-w-배포-tool', '-w-plain'];
const KINDS = ['turn', 'turn', 'turn', 'grown', 'recut', 'copy', 'warmup', 'observer', 'says Warmup'] as const;
/** The fewer the messages the more turns have the same one. */
const anyRows = fc.tuple(fc.array(anyMessage, { minLength: 1, maxLength: 20 }), fc.array(fc.record({
  file: fc.nat(3), day: fc.nat(3), agent: fc.constantFrom('claude-code', 'codex'), asked: fc.nat(40), answered: fc.nat(40),
  angle: fc.oneof(fc.constant(null), fc.nat(30)), kind: fc.constantFrom(...KINDS),
}), { minLength: 1, maxLength: 12 }), fc.boolean()).map(([messages, seeds, somePending]) => {
  const rows: Row[] = [];
  seeds.forEach(({ file, day: at, agent, asked, answered, angle, kind }, n) => {
    const [user, assistant] = [asked, answered].map((pick) => messages[pick % messages.length]);
    const last = rows.at(-1);
    const row: Row = {
      id: `row-${n}`, file: `/archive/${PROJECTS[file % 3]}/${file}.jsonl`, line: n * 10 + 1, end: n * 10 + 8, project: PROJECTS[file % 3],
      timestamp: day(at), agent, user, assistant, sidechain: kind === 'warmup', angle, cut: !somePending || user.length % 3 > 0,
    };
    if (kind === 'copy' && last) Object.assign(row, { user: last.user, assistant: last.assistant, sidechain: last.sidechain, cut: last.cut });
    if (kind === 'recut' && last) Object.assign(row, { file: last.file, project: last.project, line: last.line + 2, end: last.end + 5 });
    if (kind === 'warmup' || kind === 'says Warmup') row.user = 'Warmup';
    if (kind === 'observer') row.user = `${OBSERVER_PROMPT_PREFIX} ${user}`;
    // The same turn as it was indexed while its answer was still being written.
    if (kind === 'grown') rows.push({ ...row, id: `${row.id}-before`, end: row.end - 4, assistant: assistant.slice(0, assistant.length / 2), angle: 30 - (angle ?? 0) });
    rows.push(row);
  });
  return rows;
});

const TABLES = ['exchanges', 'vec_exchanges', 'passages', 'passage_owners', 'passage_texts'];
/** An index with these rows and no others, on the connection the searches use. */
function indexOf(rows: readonly Row[], isBuilt = true, leftovers = 0): Database.Database {
  const db = getSearchDb();
  db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS temp.exchanges_fts');
    for (const table of TABLES) db.exec(`DELETE FROM ${table}`);
    db.exec(`INSERT INTO passages_fts(passages_fts) VALUES('delete-all'); INSERT INTO exchanges_fts(exchanges_fts) VALUES('delete-all')`);
    db.prepare(`UPDATE fts_meta SET value = ? WHERE key = 'exchanges_fts_built'`).run(isBuilt ? '1' : '0');
    // What programs of other versions leave: a text that is gone, so ids that are missing, and turns the indexes still have.
    db.exec(`INSERT INTO passage_texts (id, hash) VALUES (${rows.length * 7}, x'00')`);
    rows.forEach((row, n) => {
      const exchange = {
        id: row.id, project: row.project, timestamp: row.timestamp, userMessage: row.user, assistantMessage: row.assistant,
        archivePath: row.file, lineStart: 1e6 + n, lineEnd: row.end, isSidechain: row.sidechain, codingAgent: row.agent,
      };
      const passages = isNoise(row) ? [] : passagesOfTurn(exchange);
      insertExchange(db, exchange, row.angle === null ? null : vecAt(row.angle / 20), [], row.cut ? passages : undefined);
      db.prepare('UPDATE exchanges SET line_start = ? WHERE id = ?').run(row.line, row.id); // an insert would have replaced its other snapshots
    });
    db.exec(`DELETE FROM passage_texts WHERE hash = x'00'`);
    const [ownerless, unknownText] = [
      db.prepare('INSERT INTO passage_owners (exchange_id, version) VALUES (?, ?)'), db.prepare('INSERT INTO exchanges_fts (rowid, user_message, assistant_message) VALUES (?, ?, ?)'),
    ];
    for (let n = 0; n < leftovers; n++) {
      ownerless.run(`gone-${n}`, PASSAGE_VERSION);
      unknownText.run(900_000 + n, ASKED.join(' '), '');
    }
  })();
  return db;
}

const rarity = (total: number, holding: number): number => Math.log(1 + (total - holding + 0.5) / (holding + 0.5));
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
const cut = new Map<string, Array<{ text: string; terms: string[] }>>();
/** The passages of a message, and the terms of each. */
function passagesOf(message: string): Array<{ text: string; terms: string[] }> {
  const known = cut.get(message) ?? splitPassages(message).map(({ start, end }) => message.slice(start, end)).map((text) => ({ text, terms: passageTerms(text) }));
  cut.set(message, known);
  return known;
}

/** The words of a score by the description in passage-search.ts, for any turn of an index, with nothing looked up. */
function judgeOf(rows: readonly Row[], query: string): ((row: Row) => { words: number; isFound: boolean }) & { asked: string[] } {
  const texts = [...new Set(rows.filter((row) => row.cut && !isNoise(row)).flatMap((row) => [row.user, row.assistant].flatMap(passagesOf)).map(({ text }) => text))]
    .map((text) => new Set(passageTerms(text)));
  const asked = [...new Set(passageTerms(query))];
  const telling = asked.filter((term) => !['the', 'or', 'as'].includes(term) || (term === 'as' && /[a-z]|[^\x00-\x7F]/.test(query))); // AS is asked for in capitals only
  const terms = telling.length > 0 ? telling : asked;
  const weights = new Map(terms.map((term) => [term, rarity(texts.length, texts.filter((own) => own.has(term)).length)]));
  const termTotal = sum([...weights.values()]) || 1;
  const words = [...new Set(passageWords(query))].filter((word) => weights.has(termsOfWord(word)[0]))
    .map((word) => ({ word, weight: sum([...new Set(termsOfWord(word))].map((term) => weights.get(term) ?? 0)) }));
  const wordTotal = sum(words.map(({ weight }) => weight)) || 1;

  const names = new Map([...new Set(rows.map((row) => row.project))].map((project) => [project, new Set(passageTerms(project))]));
  const nameWeight = (some: Iterable<string>): number =>
    sum([...some].map((term) => rarity(names.size, [...names.values()].filter((name) => name.has(term)).length)));
  const said = terms.filter((term) => [...names.values()].some((name) => name.has(term)));

  /** How much of a word a passage has: a Korean one can have another ending there. */
  const partOf = (word: string, passage: string): number => {
    const there = passageWords(passage);
    if (!isUnspaced(word) || word.length === 1) return Number(there.includes(word));
    const longest = Array.from(word, (_, n) => word.length - n).find((n) => n > 1 && there.some((run) => run.includes(word.slice(0, n))));
    return (longest ?? 0) / word.length;
  };
  const judged = new Map(rows.map((row) => {
    const shares = [row.user, row.assistant].flatMap((message) => {
      const passages = passagesOf(message);
      return passages.filter((passage) => passage.terms.some((term) => weights.has(term))).map((passage) => {
        const p = passages.indexOf(passage);
        const around = passages.slice(Math.max(0, p - 1), p + 2).flatMap((other) => other.terms);
        const length = 1.2 * (0.6 + (0.4 * passage.text.length) / 200);
        const count = (term: string): number => passage.terms.filter((own) => own === term).length;
        return {
          keyword: sum([...weights].map(([term, weight]) => (weight * count(term)) / (count(term) + length))) / termTotal,
          window: sum([...weights].map(([term, weight]) => (around.includes(term) ? weight : 0))) / termTotal,
          word: sum(words.map(({ word, weight }) => weight * partOf(word, passage.text))) / wordTotal,
        };
      });
    });
    const best = (share: 'keyword' | 'window' | 'word'): number => Math.max(0, ...shares.map((own) => own[share]));
    const name = names.get(row.project)!;
    const hit = nameWeight(said.filter((term) => name.has(term)));
    const project = hit > 0 ? (hit / nameWeight(said)) * (hit / nameWeight(name)) : 0;
    return [row, { words: 3.5 * best('keyword') + 1.5 * best('window') + 1.4 * best('word') + 0.9 * project, isFound: shares.length > 0 }];
  }));
  return Object.assign((row: Row) => judged.get(row)!, { asked: words.map(({ word }) => word) });
}

/** Whether a turn has a word as the index of whole turns finds it: with an ending when it is Korean. */
function hasWord(row: Row, word: string): boolean {
  const there = `${row.user} ${row.assistant}`.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return there.some((other) => (/^[가-힣]{2,}$/.test(word) ? other.startsWith(word) : other === word));
}
const wordsOf = (query: string): string[] => query.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The rows of the turns that pass a filter, each as its most complete snapshot has it. */
function passing(rows: readonly Row[], { after, before, coding_agent, include_noise }: SearchOptions): Row[] {
  const pass = rows.filter((row) => (include_noise || !isNoise(row)) && (!after || row.timestamp >= after) && (!before || row.timestamp < before)
    && (!coding_agent || row.agent === coding_agent));
  return [...new Map(pass.sort((a, b) => a.end - b.end).map((row) => [turnOf(row), row])).values()];
}
/** The turns with a vector, nearest first, by the nearest of their snapshots. */
function nearestTurns(db: Database.Database, rows: readonly Row[], text: string): Map<string, number> {
  const turns = new Map<string, number>();
  for (const { id, distance } of nearest(db, 'vec_exchanges', placed.get(text)!, 4096)) {
    const turn = turnOf(rows.find((row) => row.id === id)!);
    if (!turns.has(turn)) turns.set(turn, l2DistanceToSimilarity(distance));
  }
  return turns;
}

interface Asked extends SearchOptions {
  isBuilt: boolean;
  /** One turn of a conversation, and none of these. */
  listed?: ReadonlySet<string>;
}
/** The rows a search has to answer with, in order, and how near each is. */
function answerOf(
  db: Database.Database, rows: readonly Row[], query: string, mode: 'vector' | 'text' | 'both' | 'every', asked: Asked,
): Array<Row & { similarity?: number }> {
  const { limit = 10, include_noise, isBuilt, listed } = asked;
  const fullest = passing(rows, asked).filter((row) => !listed?.has(row.file));
  const near = nearestTurns(db, rows, query);
  if (mode === 'vector') {
    return [...near].flatMap(([turn, similarity]) => fullest.filter((row) => turnOf(row) === turn).map((row) => ({ ...row, similarity }))).slice(0, limit);
  }
  /** The turns with the same text, which are one: the newest, as near as the nearest of them. */
  const isCut = (row: Row): boolean => row.cut && !isNoise(row);
  const copies = new Map(fullest.map((row) => [row, isCut(row) ? fullest.filter((other) =>
    isCut(other) && other.user === row.user && other.assistant === row.assistant) : [row]]));
  const similarityOf = (row: Row): number | undefined => {
    const similarities = mode === 'both' ? copies.get(row)!.flatMap((copy) => near.get(turnOf(copy)) ?? []) : [];
    return similarities.length > 0 ? Math.max(...similarities) : undefined;
  };

  const judge = judgeOf(rows, query);
  const score = new Map(fullest.map((row) => [row, judge(row).words + 4 * (similarityOf(row) ?? 0.8)]));
  const byAge = (a: Row, b: Row): number => Number(b.timestamp > a.timestamp) - Number(b.timestamp < a.timestamp) || (turnOf(a) < turnOf(b) ? -1 : 1);
  const isSame = (a: Row, b: Row): boolean => (a.user === b.user && a.assistant === b.assistant)
    || (a.file === b.file && (listed !== undefined || (a.line <= b.end && b.line <= a.end)));
  /** One result for turns that are the same: the newest of copies, else the better one. */
  const add = (taken: Row[], more: readonly Row[]): Row[] => {
    const newest = more.filter((row) => !copies.get(row)!.some((other) => more.includes(other) && byAge(other, row) < 0));
    for (const row of newest.sort((a, b) => score.get(b)! - score.get(a)! || byAge(a, b))) if (!taken.some((other) => isSame(other, row))) taken.push(row);
    return taken;
  };
  const [words, literal] = [wordsOf(query), query.replace(/[A-Z]/g, (c) => c.toLowerCase())];
  const isLooked = isBuilt && words.length > 0;
  const holds = (row: Row): boolean => [row.user, row.assistant].some((text) => text.replace(/[A-Z]/g, (c) => c.toLowerCase()).includes(literal));
  const every = fullest.filter((row) => (isLooked ? words.every((word) => hasWord(row, word)) : holds(row)));
  const byPassages = fullest.filter((row) => isCut(row) && judge(row).isFound);
  const isBeyond = include_noise || rows.some((row) => !row.cut) || passageTerms(query).length === 0;
  const byWholeTurns = isBeyond ? fullest.filter((row) => (isLooked ? words.some((word) => hasWord(row, word)) : holds(row))) : [];
  if (mode === 'both') {
    return add([], fullest.filter((row) => near.has(turnOf(row)) || byPassages.includes(row) || byWholeTurns.includes(row)))
      .slice(0, limit).map((row) => ({ ...row, similarity: similarityOf(row) }));
  }
  const taken = add([], every);
  if (mode === 'text' && isLooked && (taken.length === 0 || words.length > 6)) add(add(taken, byPassages), byWholeTurns);
  return taken.slice(0, limit);
}

const ASKED = ['배포', '설정', '책', '정책을', 'zebra', 'ID7', 'r8', 'AS', 'mcp', '한글', 'vec', 'sqlite-vec', 'the', 'nowhere', '%', "' OR 1=1 --"];
const anyQuery = fc.array(fc.constantFrom(...ASKED), { minLength: 1, maxLength: 8 }).map((words) => words.join(' '));
const anyOptions = fc.record({
  limit: fc.constantFrom(1, 2, 3, 5, 10, 50), after: fc.constantFrom(undefined, undefined, '2026-03-02', '2026-03-04'),
  before: fc.constantFrom(undefined, undefined, '2026-03-05', '2026-03-06'), include_noise: fc.boolean(),
  coding_agent: fc.constantFrom(undefined, undefined, 'claude-code', 'codex', 'nobody', "codex' OR '1'='1"),
});
/** Two turns that say the same, and an older snapshot of the first that ends inside its last word. */
const CUT_OFF = ([['MCP', 1, 4], ['MCP서버를', 1, 8], ['MCP서버를', 11, 18]] as const).map(([assistant, line, end], n): Row => ({
  id: `row-${n}`, file: '/archive/-w-plain/0.jsonl', line, end, project: '-w-plain', timestamp: day(0), agent: 'codex', user: 'MCP서버를', assistant, sidechain: false, angle: null, cut: true,
}));
forAll('each search answers what reading every turn finds, in that order', [
  anyRows, anyQuery, anyOptions, fc.constantFrom('built', 'built', 'not built', 'broken'), fc.nat(60),
], async (rows, query, options, state, leftovers) => {
  const isBuilt = state === 'built';
  const db = indexOf(rows, state !== 'not built', leftovers);
  if (state === 'broken') db.exec('CREATE TEMP TABLE exchanges_fts (x)');
  placed.set(query, vecAt(0));
  for (const mode of ['vector', 'text', 'both'] as const) {
    const { results, meta } = await searchConversationsDetailed(query, { ...options, mode });
    const expected = answerOf(db, rows, query, mode, { ...options, isBuilt });
    expect(results.map(({ exchange }) => exchange.id), mode).toEqual(expected.map((row) => row.id));
    results.forEach(({ matchedBy, similarity }, i) => {
      expect(similarity).toBe(matchedBy === 'text' ? undefined : expected[i].similarity);
      if (expected[i].similarity === undefined) expect(matchedBy).toBe('text');
    });
    const notes = searchNotes(meta).join();
    const isScanned = mode !== 'vector' && meta.text?.path === 'like-scan';
    if (mode === 'text' && meta.text) expect(isScanned).toBe(!isBuilt || wordsOf(query).length === 0);
    expect(/full scan \(.{20,}\)/.test(notes)).toBe(isScanned);
    if (isScanned && wordsOf(query).length > 0) expect(notes).toMatch(state === 'broken' ? /keyword index query failed/ : /has not been built yet/);
    expect(/turns with some of them follow/.test(notes)).toBe(mode === 'text' && !isScanned && expected.some((row) => !wordsOf(query).every((word) => hasWord(row, word))));
    expect(notes).not.toContain('incomplete');
  }
}, { runs: 200, timeout: 120_000, examples: [[CUT_OFF, 'mcp', { limit: 1 }, 'built', 0]] });

const permutations = <T>(items: readonly T[]): T[][] =>
  (items.length === 0 ? [[]] : items.flatMap((item, i) => permutations(items.filter((_, other) => other !== i)).map((rest) => [item, ...rest])));
/** Whether a text has a word, a Korean one with anything around it. */
const says = (text: string, word: string): boolean =>
  passageWords(text).some((other) => (isUnspaced(word) && word.length > 1 ? other.includes(word) : other === word));

const anyConcepts = fc.array(fc.array(fc.oneof(fc.constantFrom('배포', 'zebra', '설정'), fc.constantFrom(...ASKED.slice(0, 14))), { minLength: 1, maxLength: 2 }).map((words) => words.join(' ')), { minLength: 2, maxLength: 3 });
forAll('several concepts find the conversations with every word or near all of them, and then the closest others', [
  anyRows, anyConcepts, anyOptions, fc.constantFrom(3, 5, 10), fc.boolean(),
], async (rows, concepts, { include_noise: _, ...filter }, limit, isBuilt) => {
  const db = indexOf(rows, isBuilt);
  const options = { ...filter, limit };
  concepts.forEach((concept, c) => placed.set(concept, vecAt(c / 2)));
  const query = concepts.join(' ');
  placed.set(query, unit(vecAt(0).map((__, i) => sum(concepts.map((concept) => placed.get(concept)![i])))));
  const found = await searchMultipleConcepts(concepts, options);

  const turns = passing(rows, options);
  const inOne = isBuilt ? answerOf(db, rows, query, 'every', { ...options, isBuilt, listed: new Set() }) : [];
  const judge = judgeOf(rows, query);
  const spread = [...new Set(turns.map((row) => row.file))].filter((file) => {
    const own = turns.filter((row) => row.file === file && row.cut && judge(row).isFound);
    return own.length > 0 && !inOne.some((row) => row.file === file)
      && judge.asked.every((word) => says(own[0].project, word) || own.some((row) => says(row.user, word) || says(row.assistant, word)));
  });
  const lists = concepts.map((concept) => [...nearestTurns(db, rows, concept)].filter(([turn]) => turns.some((row) => turnOf(row) === turn)).slice(0, limit * 5)
    .map(([turn, similarity]) => ({ file: turn.replace(/^\d+:/, ''), similarity })));
  const semantic = [...new Set(lists[0].map(({ file }) => file))].flatMap((file) => {
    const similarities = lists.flatMap((list) => list.find((near) => near.file === file)?.similarity ?? []);
    return similarities.length === lists.length ? [{ turn: `:${file}`, matchedBy: 'semantic', similarities }] : [];
  }).sort((a, b) => sum(b.similarities) - sum(a.similarities));
  const expected = permutations(spread).map((others) => fuse([
    ...inOne.map((row) => ({ turn: turnOf(row), matchedBy: 'keyword' })), ...others.map((file) => ({ turn: `:${file}`, matchedBy: 'conversation' })),
  ], semantic, limit).map(({ turn, matchedBy }) => `${matchedBy} ${turn.replace(/^\d*:/, '')}`));
  expect(expected).toContainEqual(found.map(({ matchedBy, exchange }) => `${matchedBy} ${exchange.archivePath}`));

  const listed = new Set(found.map(({ exchange }) => exchange.archivePath));
  const closest = await closestToConcepts(concepts, options, found);
  expect(closest.map(({ exchange }) => exchange.id)).toEqual(
    answerOf(db, rows, query, 'both', { ...options, limit: limit - found.length, isBuilt, listed }).map((row) => row.id));
}, { runs: 200, timeout: 120_000, examples: [[[{ ...CUT_OFF[1], user: 'id7' }], ['AS', 'ID7'], { limit: 1 }, 3, false]] });

/** An index of 1,300 turns, none of them cut in two ways: many hold the same words, 90 the same text, few are of the other agent. */
const crowd = (await fc.sample(anyRows, { numRuns: 210, seed: 5 })).flatMap((rows, i) => rows.filter((row) => row.line % 10 === 1).map((row): Row => ({
  ...row, id: `${i}-${row.id}`, file: `${i}${row.file}`, agent: i % 40 === 0 ? 'codex' : 'claude-code', cut: true,
}))).concat(Array.from({ length: 90 }, (_, n): Row => ({
  id: `same-${n}`, file: `/archive/-w-plain/same-${n}.jsonl`, line: 1, end: 2, project: '-w-plain', timestamp: day(n % 4), agent: 'claude-code',
  user: 'go on', assistant: 'done', sidechain: false, angle: 2, cut: true,
})));
const inCrowd = fc.record({
  limit: fc.constantFrom(1, 3, 10, 30, 50), coding_agent: fc.constantFrom(undefined, 'codex'),
  after: fc.constantFrom(undefined, '2026-03-04'), before: fc.constantFrom(undefined, '2026-03-05'),
});
forAll('in a large index no turn that passes the filter is missed, and the few that are read are the best ones', [anyQuery, fc.nat(30), inCrowd], async (query, angle, options) => {
  const db = getSearchDb();
  if (db.prepare('SELECT count(*) FROM exchanges').pluck().get() !== crowd.length) indexOf(crowd);
  placed.set(query, vecAt(angle / 20));
  const ids = async (mode: 'vector' | 'both', limit = options.limit): Promise<string[]> =>
    (await searchConversationsDetailed(query, { ...options, limit, mode })).results.map(({ exchange }) => exchange.id);
  expect(await ids('vector')).toEqual(answerOf(db, crowd, query, 'vector', { ...options, isBuilt: true }).map((row) => row.id));
  const asConcept = async (): Promise<string[]> => (await searchMultipleConcepts([query], options)).map(({ matchedBy, exchange }) => `${matchedBy} ${exchange.id}`);
  const before = await asConcept();

  const q = analyzeQuery(db, query);
  const outlines = outlineTurns(db, q, crowd.filter((_, n) => n % 9 === angle % 9).map(turnOf));
  for (const { id, most, maybe } of outlines) {
    const row = crowd.find((other) => other.id === id)!;
    const turn = { project: row.project, userMessage: row.user, assistantMessage: row.assistant };
    expect(matchTurn(q, turn).words).toBeLessThanOrEqual(most);
    for (const w of wordsHeld(q, row.user, row.assistant)) expect(maybe[w]).toBe(true);
  }
  // Up to 30 results the lanes propose the same turns, and more only behind these, so fewer results are the first of more.
  const all = await ids('both', 30);
  for (const fewer of [1, 5, 12, 20, 25, 30]) expect(await ids('both', fewer)).toEqual(all.slice(0, fewer));
  expect(await asConcept(), 'whatever was asked before').toEqual(before);
  expect(all.length).toBe(Math.min(30, answerOf(db, crowd, query, 'both', { ...options, limit: 60, isBuilt: true }).length));
}, { runs: 25, timeout: 120_000 });

it('the nearest vectors are asked for by the share that passed, in three rounds at most', () => {
  const wants = Array.from({ length: 50 }, (_, n) => [n + 1, (n + 1) * 5]).flat();
  for (let k = knnK(1); k < 1024; k++) {
    for (const want of wants) {
      for (let passed = 0; passed < want; passed++) {
        const next = nextK(k, want, passed);
        if (next !== VEC0_KNN_K_MAX && (passed === 0 || next < k * 4 || next >= 1024)) throw new Error(`${k}, ${passed} of ${want}: ${next}`);
      }
    }
  }
  expect([knnK(1) * 4 * 4, knnK(1024), knnK(1e6)]).toEqual([1024, VEC0_KNN_K_MAX, VEC0_KNN_K_MAX]);
});

forAll('one lookup reads a bounded part of the index: the rarest terms first, three at least', [
  fc.array(fc.integer({ min: 0, max: 30_000 }), { maxLength: 20 }), fc.constantFrom(500, 40_000, 1e6),
], (counts, texts) => {
  const used = lookupTerms({ terms: counts.map((count, n) => ({ text: `${n}`, weight: 1, count })), texts });
  const read = used.map(({ count }) => count);
  expect(read).toEqual(counts.filter((count) => count > 0).sort((a, b) => a - b).slice(0, read.length));
  expect(read.length).toBeGreaterThanOrEqual(Math.min(MIN_LOOKUP_TERMS, counts.filter((count) => count > 0).length));
  expect(sum(read) <= ENTRY_BUDGET || read.length === MIN_LOOKUP_TERMS || (read.length < MIN_LOOKUP_TERMS)).toBe(true);
  if (texts >= 1000 && read.length > MIN_LOOKUP_TERMS) expect(read.at(-1)).toBeLessThanOrEqual(texts / 10);
}, { runs: 300 });

const anyList = (matchedBy: string) => fc.uniqueArray(fc.nat(40), { maxLength: 30 }).map((files) => files.map((file) => ({ turn: `1:${file}`, matchedBy })));
forAll('two lists make one: what is on both comes first, then the ranks of each side in turns', [
  anyList('keyword'), anyList('semantic'), fc.constantFrom(0, 1, 2, 10, 50),
], (keyword, semantic, limit) => {
  const isOn = (list: typeof keyword, { turn }: { turn: string }): boolean => list.some((match) => match.turn === turn);
  const onBoth = keyword.filter((match) => isOn(semantic, match));
  const all = fuse(keyword, semantic, Infinity);
  expect(new Set(all.slice(0, onBoth.length))).toEqual(new Set(onBoth));
  const rest = Array.from({ length: 30 }, (_, rank) => [keyword[rank], semantic[rank]]).flat().filter((match) => match && !isOn(onBoth, match));
  expect(all.slice(onBoth.length)).toEqual(rest);
  expect(fuse(keyword, semantic, limit)).toEqual(all.slice(0, limit));
});
proves('a conversation on both lists is above every other when the constant is not below their lengths', ({ Real, And, Implies }) => {
  const [constant, a, b] = ['constant', 'a', 'b'].map((name) => Real.const(name));
  const both = constant.add(a).add(constant.add(b)).mul(constant.add(1)); // 1/(constant + a) + 1/(constant + b) > 1/(constant + 1), multiplied out
  return Implies(And(constant.ge(1), a.ge(1), b.ge(1), a.le(constant), b.le(constant)), both.gt(constant.add(a).mul(constant.add(b))));
});

it('every letter and digit there is, is one word for both indexes and folded as they fold it', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE VIRTUAL TABLE t USING fts5(x, content='', tokenize='unicode61'); CREATE VIRTUAL TABLE temp.terms USING fts5vocab(main, t, 'instance')`);
  const add = db.prepare('INSERT INTO t (rowid, x) VALUES (?, ?)');
  const letters = Array.from({ length: 0x110000 }, (_, code) => String.fromCodePoint(code)).filter((c) => !WORD_BREAK.test(c));
  db.transaction(() => letters.forEach((c, n) => { add.run(2 * n + 1, `a${c}a`); add.run(2 * n + 2, passageTerms(c).join(' ')); }))();
  const found = new Map<number, string[]>();
  for (const { doc, term } of db.prepare('SELECT doc, term FROM temp.terms').all() as Array<{ doc: number; term: string }>) found.set(doc, [...(found.get(doc) ?? []), term]);
  expect(letters.length).toBeGreaterThan(130_000);
  expect(letters.filter((c, n) => found.get(2 * n + 1)?.length !== 1 || found.get(2 * n + 2)?.join() !== passageTerms(c).map(foldTerm).join())).toEqual([]);
});

const textsOf = (signs: string[], longest: number): string[] => everyList(signs, longest).slice(1).map((text) => text.join(''));
it('a term is found in a text as often as the index has it there', () => {
  const texts = textsOf(['가', '나', 'a', 'É', '1', ' ', '\u0301', '\u{10400}', '\u1100', '\u1161', '😀'], 4);
  const terms = [...new Set(texts.flatMap(passageTerms))];
  const [places, wanted] = [new Map([...new Set(terms.map(foldTerm))].map((term, n) => [term, n])), needlesOf([...new Set(terms.map(foldTerm))])];
  for (const text of texts) {
    const counts = new Array<number>(places.size).fill(0);
    for (const term of passageTerms(text)) counts[places.get(foldTerm(term))!]++;
    const held = heldIn(wanted, text, 0, text.length)?.counts ?? [];
    if (counts.some((count, n) => count !== (held[n] ?? 0))) throw new Error(JSON.stringify(text));
  }
});

it('without the keyword index a search finds the turns that hold the question letter by letter, and no others', async () => {
  const texts = textsOf(['a', 'B', '\\', '%', '_'], 3);
  indexOf(texts.map((user, n): Row => ({
    id: user, file: `/${n}.jsonl`, line: 1, end: 2, project: '-p', timestamp: day(0), agent: 'codex', user, assistant: '.', sidechain: false, angle: null, cut: true,
  })), false);
  for (const query of texts.filter((text) => text.length < 3)) {
    const { results } = await searchConversationsDetailed(query, { mode: 'text', limit: 1000 });
    expect(new Set(results.map(({ exchange }) => exchange.id))).toEqual(new Set(texts.filter((text) => text.includes(query))));
  }
});

it('the index and the search know machine noise by the same rule', () => {
  const [start, db] = [OBSERVER_PROMPT_PREFIX, getSearchDb()];
  const messages = ['Warmup', 'warmup', 'Warmup ', ' Warmup', 'Warmup\0', '', start, `${start}x`, start.slice(0, -1), ` ${start}`, start.replaceAll('_', '%'), start.toUpperCase()];
  const inSql = db.prepare(`SELECT ${NOISE_EXCHANGE_SQL} FROM (SELECT ? AS user_message, ? AS is_sidechain) AS e`).pluck();
  for (const message of messages) for (const sidechain of [null, 0, 1, 2]) expect(inSql.get(message, sidechain) === 1).toBe(isNoiseExchange(message, sidechain));
});

it('a day is taken when the calendar has it, and a range when a day can be in it, before anything is searched', async () => {
  indexOf([]);
  const pad = (n: number, length = 2): string => String(n).padStart(length, '0');
  const days = [0, 1900, 2000, 2023, 2024, 9999].flatMap((year) => Array.from({ length: 14 * 33 }, (_, n) => {
    const [month, date] = [Math.floor(n / 33), n % 33];
    const last = [31, (year % 4 === 0 && year % 100 > 0) || year % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
    return { text: `${pad(year, 4)}-${pad(month)}-${pad(date)}`, isDay: date >= 1 && date <= last };
  }));
  const others = ['2026-1-1', ' 2026-01-01', '２０２６-01-01', '2026-01-01T00:00', "' OR 1=1 --"].map((text) => ({ text, isDay: false }));
  const isTaken = (options: SearchOptions): Promise<boolean> => searchConversationsDetailed('any', options).then(() => true, () => false);
  for (const { text, isDay } of [...days, ...others]) for (const side of ['after', 'before']) expect(await isTaken({ [side]: text }), text).toBe(isDay);
  const some = ['2025-12-31', '2026-01-01', '2026-01-02'];
  for (const after of some) for (const before of some) expect(await isTaken({ after, before })).toBe(after < before);
  expect(embedded).not.toContain('any');
});

/** Another database, with one turn. */
function otherDb(file: string, answer: string): void {
  const db = emptyDb();
  addTurn(db, { userMessage: 'who bit the cable', assistantMessage: answer, vector: vecAt(0) });
  for (const old of [`${file}-wal`, `${file}-shm`]) fs.rmSync(old, { force: true });
  fs.writeFileSync(`${file}.new`, db.serialize());
  fs.renameSync(`${file}.new`, file);
}
const STEPS = ['replaced', 'gone', 'elsewhere', 'searched', 'searched', 'replaced while it is searched'] as const;
forAll('whatever becomes of the file, a search answers from the database that is there and never makes one', [
  fc.array(fc.constantFrom(...STEPS), { maxLength: 12 }),
], async (steps) => {
  const [first, second] = [path.join(tempDir('files'), 'db.sqlite'), path.join(tempDir('files'), 'db.sqlite')];
  const there = new Map<string, string>();
  const stat = fs.statSync.bind(fs) as (file: fs.PathLike, options: fs.StatSyncOptions) => fs.Stats & fs.BigIntStats | undefined;
  // Numbers of files as other file systems have them: a double does not tell them apart.
  const spy = vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options: fs.StatSyncOptions = {}) => {
    const found = stat(file, options);
    if (found) Object.assign(found, { ino: options.bigint ? 2n ** 60n + BigInt(found.ino) : 2 ** 60 + Number(found.ino) });
    return found;
  }) as typeof fs.statSync);
  let at = process.env.MEMORY_BANK_DB_PATH = first;
  const replace = (n: number | string): void => { otherDb(at, `version ${n}`); there.set(at, `version ${n}`); };
  try {
    for (const [n, step] of steps.entries()) {
      if (step === 'replaced') replace(n);
      if (step === 'elsewhere') at = process.env.MEMORY_BANK_DB_PATH = at === first ? second : first;
      if (step === 'gone') for (const file of [at, `${at}-wal`, `${at}-shm`]) fs.rmSync(file, { force: true });
      if (step === 'gone') there.delete(at);
      if (!step.startsWith('replaced while') && step !== 'searched') continue;
      if (step !== 'searched' && there.has(at)) during.embedding = () => replace(`${n}, new`);
      const answer = searchConversationsDetailed('cable').then(({ results }) => results.map(({ exchange }) => exchange.assistantMessage).join(), String);
      expect(await answer).toBe(there.get(at) ?? `Error: There is no conversation index yet: ${at} — the first sync creates it`);
      expect(fs.existsSync(at)).toBe(there.has(at));
      during.embedding = undefined;
    }
  } finally {
    spy.mockRestore();
    during.embedding = undefined;
    process.env.MEMORY_BANK_DB_PATH = dbFile;
  }
}, { runs: 40, timeout: 120_000 });

forAll('a search sees the index as it is at one moment, whatever another process writes meanwhile', [
  anyRows, anyQuery, fc.constantFrom('both', 'text', 'vector', 'concepts'), fc.constantFrom('floats', 'emptied', 'more'), fc.nat(60),
], async (rows, query, mode, change, at) => {
  indexOf(rows);
  placed.set(query, vecAt(0));
  const answer = async (): Promise<unknown> => (mode === 'concepts' ? searchMultipleConcepts([query, 'zebra']) : searchConversationsDetailed(query, { mode }));
  const other = initDatabase();
  const write = other.transaction(() => {
    if (change === 'emptied') for (const table of TABLES) other.exec(`DELETE FROM ${table}`);
    if (change === 'more') addTurn(other, { userMessage: query, vector: vecAt(0) });
    if (change !== 'floats') return;
    const vectors = rows.flatMap(({ id }) => { const vector = storedVector(other, 'vec_exchanges', id); return vector ? [{ id, vector }] : []; });
    other.exec('DROP TABLE vec_exchanges; CREATE VIRTUAL TABLE vec_exchanges USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[384])');
    for (const { id, vector } of vectors) putVector(other, 'vec_exchanges', id, vector);
  });
  const before = await answer();
  getSearchDb().close(); // a new connection remembers nothing
  let steps = 0;
  const between = await watched(() => { if (steps++ === at) write(); }, answer);
  if (steps <= at) write();
  const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  expect(isSame(between, before) || isSame(between, await answer())).toBe(true);
  other.close();
  if (change === 'floats') getSearchDb().exec('DROP TABLE vec_exchanges; CREATE VIRTUAL TABLE vec_exchanges USING vec0(id TEXT PRIMARY KEY, embedding int8[384])');
}, { runs: 300, timeout: 120_000 });
