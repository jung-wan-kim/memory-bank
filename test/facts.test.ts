/** Facts: how they are stored, found, put in order, tagged, and shown by the tools. */
// monotonicity-ok: new file; the cases of the twelve files it stands for are inputs of these properties
import fs from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.mock('../src/llm.js', async (real) => ({ ...(await real<object>()), callHaiku: (await import('./kit/llm.js')).callHaiku }));
vi.mock('node:crypto', async () => (await import('./kit/interleave.js')).cryptoModule);
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { askAvatar } from '../src/avatar-responder.js';
import { initDatabase } from '../src/db.js';
import { EMBEDDING_VERSION } from '../src/embedding-version.js';
import { deactivateFact, getActiveFact, getRevisions, insertFact, setFactKorean, updateFact, type FactChanges } from '../src/fact-db.js';
import { factsNearFact, factVectorDistance, searchFactsFiltered, searchFactsForQuery } from '../src/fact-search.js';
import { addFactTags, findFactsByTags, getFactTags, listTags, normalizeTag, removeFactTags, setFactTags } from '../src/fact-tags.js';
import {
  EXPLORE_FACT_CHARS, EXPLORE_MAX_CONNECTED, formatCrossProjectInsights, formatFactSearch, formatFactTrace, formatGraphExploration, TRACE_MAX_SOURCES,
} from '../src/facts-tool.js';
import { selectInjectFacts } from '../src/inject-select.js';
import { EmptyLlmResponseError, LlmCallError, LlmRefusalError } from '../src/llm-error-class.js';
import { classifyFact, createCategory, createDomain, getRelatedFacts } from '../src/ontology-db.js';
import { scopeMatcher } from '../src/project-family.js';
import { RELATED_MAX_CHARS, RELATED_MAX_ITEMS } from '../src/related-format.js';
import { getTopFacts, topFactsGlobalMax } from '../src/top-facts.js';
import { embeddingToVecBlob, getVecQuant, l2DistanceToSimilarity, storedVector } from '../src/vectors.js';
import { placed, vectorOf } from './kit/embeddings.js';
import { explore, sharedDb } from './kit/interleave.js';
import { model } from './kit/llm.js';
import { forAll } from './kit/property.js';
import { proves } from './kit/prove.js';
import { addFact, addTurn, day, factLayer, factOf, one as pluck, turnId, vecAt } from './kit/rows.js';
import { watched } from './kit/steps.js';
import { emptyDb, GIT_HEAD, machine, makeWorktree, putFile, REPO, tempDir } from './kit/world.js';

type Db = Database.Database;
type Made<A> = A extends fc.Arbitrary<infer T> ? T : never;
const idsOf = (hits: Array<{ fact: { id: string } }>): string[] => hits.map(({ fact }) => fact.id);
const set = (db: Db, id: string, column: string, value: unknown): unknown => db.prepare(`UPDATE facts SET ${column} = ? WHERE id = ?`).run(value, id);
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });

describe('a fact as it is stored', () => {
  const SENTENCES = ['Port 8080 is the default', 'Port 9090 is the default', 'Builds run on the server'];
  const KOREAN = ['기본 포트는 8080', '기본 포트는 9090', '빌드는 서버에서 돈다'];
  const SECRET = `The token is ghp_${'a1B2'.repeat(9)}`;
  const REFUSED = [SECRET, '...', '  ', '<merged_fact in natural Korean>'];
  const sentence = fc.constantFrom(...SENTENCES, ...SENTENCES, ...REFUSED);
  const korean = fc.constantFrom<string | null | undefined>(undefined, null, '', ...KOREAN, ...KOREAN, SECRET, '...');
  const change = fc.record({
    fact: fc.option(sentence, { nil: undefined }), hasVector: fc.boolean(), kr: korean, hasKoreanVector: fc.boolean(),
    count: fc.constantFrom(undefined, 0, 1, 3), sources: fc.constantFrom(undefined, [], ['a'], ['b', 'a', 'b']),
  });
  const step = fc.oneof(
    { weight: 4, arbitrary: change.map((of) => ({ does: 'change' as const, of })) },
    { weight: 2, arbitrary: fc.constantFrom(...KOREAN, SECRET).map((of) => ({ does: 'translate' as const, of })) },
    { weight: 2, arbitrary: fc.constantFrom('verified', 'mine').map((of) => ({ does: 'tag' as const, of })) },
    fc.constant({ does: 'classify' as const, of: '' }),
    fc.constant({ does: 'switch off' as const, of: '' }),
  );
  /** The vectors of a fact are named by the texts they are of. */
  interface Stored {
    fact: string; korean: string | null; vector: string | null; koreanVector: string | null; count: number; sources: string[]; tags: string[];
    verified: number; history: Array<[string, string]>; changed: string; isActive: boolean;
  }
  function read(db: Db, id: string): Stored {
    const row = db.prepare('SELECT * FROM facts WHERE id = ?').get(id) as Record<string, any>;
    const vectorIn = (table: string): string | null => {
      const stored = pluck(db, `SELECT embedding FROM ${table} WHERE id = ?`, id) as Buffer | undefined;
      return stored ? [...SENTENCES, ...KOREAN].find((text) => embeddingToVecBlob(vectorOf(text), getVecQuant(db, table)).equals(stored)) ?? 'another' : null;
    };
    const isFound = row.embedding_version === EMBEDDING_VERSION;
    if (isFound && row.is_active) expect(factOf(db, id).embedding, 'the vector in the row').toEqual(new Float32Array(vectorOf(row.fact)));
    return {
      fact: row.fact, korean: row.fact_kr, vector: isFound ? vectorIn('vec_facts') : null, koreanVector: vectorIn('vec_facts_kr'), count: row.consolidated_count,
      sources: factOf(db, id).source_exchange_ids, tags: factOf(db, id).tags!, verified: JSON.parse(row.review_history ?? '[]').length,
      history: getRevisions(db, id).reverse().map((r) => [r.previous_fact, r.new_fact]), changed: row.updated_at, isActive: Boolean(row.is_active),
    };
  }
  /** What a step does to it, said once more; null: it is refused. */
  function after(was: Stored, { does, of }: Made<typeof step>): Stored | null {
    if (does === 'tag') return { ...was, tags: [...new Set([...was.tags, of])] };
    if (does === 'classify') return was;
    if (does === 'switch off') return { ...was, isActive: false, vector: null, koreanVector: null, changed: new Date().toISOString() };
    if (does === 'translate') return of === SECRET ? null : { ...was, korean: of, koreanVector: of };
    if (REFUSED.includes(of.fact ?? '') || REFUSED.includes(of.kr ?? '')) return null;
    const fact = of.fact ?? was.fact;
    const isNew = fact !== was.fact;
    const kr = of.kr === undefined ? isNew ? null : was.korean : of.kr || null;
    const kept = isNew || kr !== was.korean ? null : was.koreanVector;
    return {
      ...was, fact, korean: kr, vector: of.hasVector ? fact : isNew ? null : was.vector, koreanVector: of.kr && of.hasKoreanVector ? of.kr : kept,
      count: was.count + (of.count ?? 0), sources: [...new Set([...was.sources, ...of.sources ?? []])], changed: new Date().toISOString(),
      tags: was.tags.filter((tag) => !isNew || tag !== 'verified'), verified: was.verified + Number(isNew && was.tags.includes('verified')),
      history: isNew ? [...was.history, [was.fact, fact]] : was.history,
    };
  }
  function take(db: Db, id: string, { does, of }: Made<typeof step>): void {
    if (does === 'tag') addFactTags(db, id, [of]);
    else if (does === 'switch off') deactivateFact(db, id);
    else if (does === 'classify') classifyFact(db, id, createCategory(db, createDomain(db, 'Work').id, 'Ports').id);
    else if (does === 'translate') setFactKorean(db, id, of, vectorOf(of));
    else {
      const changes: FactChanges = { fact: of.fact, consolidated_count_add: of.count, add_source_exchange_ids: of.sources, reason: 'why' };
      if (of.hasVector) changes.embedding = vectorOf(of.fact ?? factOf(db, id).fact);
      if (of.kr !== undefined) changes.fact_kr = of.kr;
      if (of.kr && of.hasKoreanVector) changes.embedding_kr = vectorOf(of.kr);
      updateFact(db, id, changes);
    }
  }
  /** Runs `work` in which the n-th statement fails, as on a full disk; false when it has fewer. */
  async function failsAt(n: number, work: () => unknown): Promise<boolean> {
    let left = n;
    const outcome = watched(() => { if (left-- === 0) throw new Error('disk full'); }, work);
    return outcome.then(() => false, (error: Error) => { if (error.message !== 'disk full') throw error; return true; });
  }
  forAll('is changed as a whole or not at all, wherever that fails: its vectors, its Korean sentence and its review are those of the sentence it has, and no sentence is lost',
    [sentence, korean, fc.array(step, { maxLength: 7 })], async (first, kr, steps) => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(day(0)) });
      const db = emptyDb();
      const insert = () => insertFact(db, {
        fact: first, category: 'decision', scope_type: 'global', scope_project: null, source_exchange_ids: ['a'], embedding: vectorOf(first), fact_kr: kr,
        embedding_kr: kr ? vectorOf(kr) : null,
      });
      const empty = factLayer(db);
      const refused = REFUSED.includes(first) || REFUSED.includes(kr ?? '');
      for (let n = 0; !refused && await failsAt(n, insert); n++) expect(factLayer(db)).toEqual(empty);
      if (refused) {
        expect(insert).toThrow(/refused/);
        expect(factLayer(db)).toEqual(empty);
        return;
      }
      const id = pluck(db, 'SELECT id FROM facts') as string;
      let now: Stored = {
        fact: first, korean: kr || null, vector: first, koreanVector: kr || null, count: 1, sources: ['a'], tags: [], verified: 0, history: [], changed: day(0), isActive: true,
      };
      expect(read(db, id)).toEqual(now);
      for (const [n, one] of steps.entries()) {
        if (!now.isActive) break;
        vi.setSystemTime(Date.parse(day(n + 1)));
        const [before, next] = [factLayer(db), after(now, one)];
        if (next) for (let at = 0; await failsAt(at, () => take(db, id, one)); at++) expect(factLayer(db), `after statement ${at}`).toEqual(before);
        else expect(() => take(db, id, one)).toThrow(/refused/);
        now = next ?? now;
        expect(read(db, id)).toEqual(now);
        expect(getActiveFact(db, id)?.fact ?? null).toBe(now.isActive ? now.fact : null);
      }
      vi.useRealTimers();
    }, { runs: 80, timeout: 120_000 });

  it('is not said on the days of its old sentence when a program that knows nothing of them writes another one', () => {
    const said = { content_at: day(1), statement_window: `${day(1)}/${day(2)}` };
    const WRITES: Array<[columns: string, after: object]> = [
      [`fact = 'Another'`, { content_at: null, statement_window: null }], [`fact = 'Another', content_at = '${day(5)}', statement_window = NULL`, { content_at: day(5), statement_window: null }],
      [`fact = fact, updated_at = '${day(9)}'`, said], [`tags = '["x"]'`, said],
    ];
    for (const [columns, after] of WRITES) {
      const db = emptyDb();
      const id = addFact(db, { fact: SENTENCES[0] });
      for (const [column, value] of Object.entries(said)) set(db, id, column, value);
      db.prepare(`UPDATE facts SET ${columns} WHERE id = ?`).run(id);
      expect(db.prepare('SELECT content_at, statement_window FROM facts WHERE id = ?').get(id), columns).toEqual(after);
    }
  });

  const OPERATIONS: Record<string, (db: Db, id: string) => unknown> = {
    'adds a tag': (db, id) => addFactTags(db, id, ['a']), 'finds it right': (db, id) => addFactTags(db, id, ['verified']), 'takes a tag off': (db, id) => removeFactTags(db, id, ['old']),
    'gives it other tags': (db, id) => setFactTags(db, id, ['x', 'y']), 'rewrites it': (db, id) => updateFact(db, id, { fact: SENTENCES[1], embedding: vectorOf(SENTENCES[1]) }),
    'confirms it': (db, id) => updateFact(db, id, { consolidated_count_add: 1, add_source_exchange_ids: ['b'] }), 'switches it off': deactivateFact,
  };
  it('two that change it at once leave what one after the other leaves: every two of the changes', async () => {
    const start = emptyDb();
    const id = addFact(start, { fact: SENTENCES[0] });
    setFactTags(start, id, ['old', 'verified']);
    const pairs = Object.entries(OPERATIONS).flatMap(([a, one], i, all) => all.slice(i).map(([b, other]) => ({ what: `one ${a}, one ${b}`, one, other })));
    for (const { what, one, other } of pairs) {
      const inTurn = [[one, other], [other, one]].map((both) => {
        const db = new Database(start.serialize());
        sqliteVec.load(db);
        for (const run of both) run(db, id);
        return JSON.stringify({ ...read(db, id), changed: '' });
      });
      await explore({
        db: start.serialize(), processes: [one, other].map((run, i) => ({ pid: i + 1, run: () => run(sharedDb(), id) })),
        atEnd: ({ db: look }) => look((db) => { expect(inTurn, what).toContain(JSON.stringify({ ...read(db, id), changed: '' })); }),
      });
    }
  });
});

describe('a search', () => {
  const place = fc.record({ project: fc.constantFrom('/p', '/p', '/q', null), at: fc.nat(60), kr: fc.option(fc.nat(60), { freq: 2 }) });
  const anyFact = fc.record({
    place, text: fc.nat(8), category: fc.constantFrom('decision', 'pattern'), is: fc.constantFrom('there', 'there', 'there', 'there', 'off', 'of another model', 'hidden'),
  });
  /** Many facts in one place: whoever looks only at the nearest rows sees nothing else. */
  const crowd = fc.record({ place, size: fc.nat(150) });
  type Seed = Made<typeof anyFact>;
  const query = vecAt(0);
  function filled(seeds: Seed[], crowds: Array<Made<typeof crowd>>): { db: Db; all: Array<Seed & { id: string; fact: string }> } {
    const db = emptyDb();
    let n = 0;
    const put = (seed: Seed, fact: string) => {
      const { project, at, kr } = seed.place;
      const id = addFact(db, { fact, project, category: seed.category, near: vecAt(at / 100, 1 + (++n % 383)) });
      if (kr !== null) setFactKorean(db, id, '문장', vecAt(kr / 100, 1 + (++n % 383)));
      if (seed.is === 'off') set(db, id, 'is_active', 0); // its vectors are still there
      if (seed.is === 'of another model') set(db, id, 'embedding_version', EMBEDDING_VERSION - 1);
      return { ...seed, id, fact };
    };
    const all = db.transaction(() => [
      ...seeds.map((seed) => put(seed, ['Use SQLite', 'use  sqlite ', `Rule ${seed.text}`][Math.min(seed.text, 2)])),
      ...crowds.flatMap(({ place: at, size }, c) => Array.from({ length: size }, (_, i) =>
        put({ place: at, text: 9, category: 'pattern', is: 'there' }, `One ${i} of crowd ${c}`))),
    ])();
    return { db, all };
  }
  const similarityOf = (distance: number): number => l2DistanceToSimilarity(distance);
  const crowds = fc.array(crowd, { maxLength: 2 });
  const behindOthers = { project: '/q', at: 1, kr: null };

  forAll('finds the nearest facts that pass, as if it looked at every one, or says that it did not look at all of them', [
    fc.array(anyFact, { maxLength: 25 }), crowds, fc.record({
      project: fc.constantFrom('/p', '/p', null), scope: fc.constantFrom('in-scope' as const, 'other-projects' as const), limit: fc.constantFrom(1, 2, 5, 12, 5000),
      threshold: fc.constantFrom(0.5, 0.85, 0.95, 0.995), foldSameText: fc.boolean(), maxCandidates: fc.constantFrom(4096, 4096, 100_000, 60, 7),
    }), fc.constantFrom(undefined, 'decision'), fc.boolean(),
  ], (seeds, others, options, category, isReplay) => {
    const { db, all } = filled(seeds, others);
    const hidden = new Set(isReplay ? all.filter(({ is }) => is === 'hidden').map(({ id }) => id) : []);
    const found = searchFactsFiltered(db, query, {
      ...options, ...(category && { filter: (fact) => fact.category === category }), ...(isReplay && { visibleId: (id) => !hidden.has(id) }),
    });
    const isSeen = ({ project }: Made<typeof place>): boolean => {
      if (options.project === null) return true;
      return options.scope === 'in-scope' ? project === null || project === options.project : project !== null && project !== options.project;
    };
    const passing = all.filter(({ id, is, place: at, category: of }) => ['there', 'hidden'].includes(is) && !hidden.has(id) && isSeen(at) && (!category || of === category))
      .map(({ id, fact }) => ({ id, key: options.foldSameText ? fact.trim().toLowerCase().replace(/\s+/g, ' ') : id, distance: factVectorDistance(db, id, query)! }))
      .filter(({ distance }) => similarityOf(distance) >= options.threshold).sort((a, b) => a.distance - b.distance);
    const nearest = [...new Map(passing.map((one) => [one.key, one]).reverse() as Array<[string, typeof passing[number]]>).values()].sort((a, b) => a.distance - b.distance);
    if (!found.truncated) expect(found.results.map(({ distance }) => distance)).toEqual(nearest.slice(0, options.limit).map(({ distance }) => distance));
    const rows = Math.max(...['vec_facts', 'vec_facts_kr'].map((table) => pluck(db, `SELECT COUNT(*) FROM ${table}`) as number));
    if (rows < options.maxCandidates) expect(found.truncated).toBe(false);
    expect(found.examined).toBeLessThanOrEqual(2 * Math.min(options.maxCandidates, 4096));
    const keys: string[] = [];
    for (const { fact, distance, duplicateIds } of found.results) {
      const one = passing.find(({ id }) => id === fact.id)!;
      expect(fact.fact).toBe(all.find(({ id }) => id === fact.id)!.fact);
      if (!found.truncated) expect(distance).toBe(one.distance);
      const copies = passing.filter(({ id, key }) => key === one.key && id !== fact.id);
      expect([new Set(duplicateIds).size, duplicateIds.filter((id) => !copies.some((copy) => copy.id === id))]).toEqual([duplicateIds.length, []]);
      const last = found.results.at(-1)!.distance;
      if (options.foldSameText && !found.truncated) for (const copy of copies) if (copy.distance < last) expect(duplicateIds).toContain(copy.id);
      keys.push(one.key);
    }
    expect(new Set(keys).size).toBe(keys.length);
  }, { runs: 200, timeout: 120_000, examples: [
    [[{ place: { project: '/p', at: 40, kr: null }, text: 5, category: 'decision', is: 'there' }], [{ place: behindOthers, size: 150 }],
      { project: '/p', scope: 'in-scope', limit: 1, threshold: 0.5, foldSameText: true, maxCandidates: 4096 }, undefined, false],
    // The Korean index has one for the first place, and the English one, behind the crowd, a nearer one.
    [[{ place: { project: '/p', at: 40, kr: null }, text: 5, category: 'decision', is: 'there' }, { place: { project: '/p', at: 60, kr: 45 }, text: 6, category: 'decision', is: 'there' }],
      [{ place: { ...behindOthers, at: 30 }, size: 150 }], { project: '/p', scope: 'in-scope', limit: 1, threshold: 0.5, foldSameText: true, maxCandidates: 4096 }, undefined, false],
  ] });

  proves('and none is behind the last row that was read of a list, when that row is no nearer than the worst hit', ({ Real, Bool, And, Implies, Not }) => {
    const [distance, last, worst, isRead] = [Real.const('distance'), Real.const('last'), Real.const('worst'), Bool.const('isRead')];
    const isInOrder = And(Implies(isRead, distance.le(last)), Implies(Not(isRead), distance.ge(last)));
    return Implies(And(isInOrder, last.ge(worst), distance.lt(worst)), isRead);
  });

  forAll('for the like of a fact finds each of two whichever of them asks, at the same distance, in whatever languages they were written', [fc.array(anyFact, { minLength: 2, maxLength: 9 })], (seeds) => {
    const { db, all } = filled(seeds, []);
    const near = new Map(all.map(({ id }) => [id, new Map(factsNearFact(db, factOf(db, id), 100, 0.5).results.map((hit) => [hit.fact.id, hit.distance]))]));
    const vectors = (id: string) => ['vec_facts', 'vec_facts_kr'].flatMap((table) => { const v = storedVector(db, table, id); return v ? [v] : []; });
    for (const a of all) for (const b of all) {
      if ([a, b].some(({ is }) => !['there', 'hidden'].includes(is))) continue;
      const distance = Math.min(...vectors(a.id).map((vector) => factVectorDistance(db, b.id, vector)!));
      const isNear = a.place.project === b.place.project && similarityOf(distance) >= 0.5;
      expect([near.get(a.id)!.get(b.id), near.get(b.id)!.get(a.id)]).toEqual(isNear ? [expect.closeTo(distance, 5), expect.closeTo(distance, 5)] : [undefined, undefined]);
    }
  }, { runs: 100 });

  const WORDS = ['zebra', 'cache', 'deploy', '배포'];
  const worded = fc.record({ en: fc.subarray(WORDS.slice(0, 3)), kr: fc.option(fc.subarray(WORDS)), at: fc.nat(30) });
  forAll('for a question ranks by its words and by distance: a fact that says more of the words in one sentence and is as near comes first; whoever asks for fewer gets the first of them', [
    fc.array(worded, { maxLength: 20 }), fc.subarray(WORDS, { minLength: 1 }), crowds, fc.integer({ min: 1, max: 12 }),
  ], (facts, asked, others, few) => {
    const { db } = filled([], others);
    const ids = facts.map(({ en, kr, at }, i) => addFact(db, { fact: ['rule', i, ...en].join(' '), project: '/p', near: vecAt(at / 100, 1 + i), kr: kr && ['규칙', i, ...kr].join(' '), krVector: false }));
    /** The words of the question in each of its sentences. */
    const wordsOf = (id: string): string[][] => {
      const { en = [], kr } = facts[ids.indexOf(id)] ?? {};
      return [en, kr ?? []].map((words) => words.filter((word) => asked.includes(word)));
    };
    const search = (limit: number) => searchFactsForQuery(db, asked.join(' '), query, { project: '/p', limit }).results;
    const all = search(50);
    expect(idsOf(search(few))).toEqual(idsOf(all).slice(0, few));
    for (const [i, first] of all.entries()) for (const later of all.slice(i + 1)) {
      const has = new Set(wordsOf(first.fact.id).flat());
      const saysMore = wordsOf(later.fact.id).some((words) => words.length > has.size && [...has].every((word) => words.includes(word)));
      if (saysMore) expect(later.distance, `${later.fact.fact} behind ${first.fact.fact}`).toBeGreaterThan(first.distance);
      if (has.size === 0 && wordsOf(later.fact.id).flat().length === 0) expect(first.distance).toBeLessThanOrEqual(later.distance);
    }
  }, { runs: 150, timeout: 120_000 });
});

describe('a session', () => {
  /** A repository, a folder in it, a linked worktree of it elsewhere, and another folder. */
  let places: string[];
  beforeAll(() => {
    const root = fs.realpathSync(tempDir('folders'));
    places = ['repo', 'repo/src', 'worktree', 'other'].map((name) => `${root}/${name}`);
    for (const folder of places) fs.mkdirSync(folder, { recursive: true });
    putFile(`${places[0]}/.git/HEAD`, GIT_HEAD);
    makeWorktree(places[2], places[0]);
  });

  it('sees the facts of its repository and the global ones, and the same ones wherever facts are shown: every folder, every way to ask', async () => {
    const db = emptyDb();
    const scopes = [...places, null];
    for (const [i, project] of scopes.entries()) setFactTags(db, addFact(db, { fact: `zebra rule ${i}`, project, near: vecAt(0) }), ['zebra', `of-${i}`]);
    placed.set('zebra', vecAt(0));
    model.answer = () => ({ answer: 'yes', confidence: 1, cited_fact_ids: [] });
    const inText = (text: string): number[] => scopes.flatMap((_, i) => (text.includes(`zebra rule ${i}`) ? [i] : []));
    const ofFacts = (facts: Array<{ fact: string }>): number[] => facts.map(({ fact }) => Number(fact.at(-1))).sort();
    const about = (project: string) => ({ query: 'zebra', project, limit: 10 });
    const WAYS: Record<string, (project: string) => number[] | Promise<number[]>> = {
      'a search': (project) => ofFacts(searchFactsFiltered(db, vecAt(0), { project, limit: 10 }).results.map(({ fact }) => fact)),
      search_facts: (project) => inText(formatFactSearch(db, vecAt(0), about(project))), trace_fact: (project) => inText(formatFactTrace(db, vecAt(0), about(project))),
      list_tags: (project) => listTags(db, { project }).filter(({ tag }) => tag !== 'zebra').map(({ tag }) => Number(tag.slice(3))).sort(),
      'the facts with a tag': (project) => ofFacts(findFactsByTags(db, ['zebra'], { project })),
      ask_avatar: async (project) => { await askAvatar(db, 'zebra', project); return inText(model.asked.at(-1)!.text); },
      'a prompt': (project) => ofFacts(selectInjectFacts(db, vecAt(0), 0, project).gated.map(({ fact }) => fact)),
      'its beginning': (project) => ofFacts(getTopFacts(db, project, 10, { globalMax: 5 })),
    };
    for (const project of places) {
      const sees = scopeMatcher(project, true);
      const wanted = scopes.flatMap((scope, i) => (scope === null || sees(scope) ? [i] : []));
      for (const [name, way] of Object.entries(WAYS)) expect(await way(project), `${name} in ${project}`).toEqual(wanted);
      const others = inText(formatCrossProjectInsights(db, vecAt(0), { query: 'zebra', currentProject: project, limit: 10 }));
      expect(others, 'and all the others are those of other projects').toEqual(scopes.flatMap((_, i) => (wanted.includes(i) ? [] : [i])));
    }
  });

  const row = fc.record({
    place: fc.constantFrom(0, 0, 0, 1, 1, 2, 3, 4, 4, 4), count: fc.constantFrom(null, -1, 0, 1, 1, 1, 2, 3, 4, 5, 900),
    days: fc.constantFrom(0, 0, 1, 6.9, 7.1, 7.1, 29.9, 30.1, 89.9, 90.1, 400), written: fc.constantFrom('Z', 'sqlite', '+09:00'),
  });
  forAll('begins with the facts of its project, what was confirmed and what is recent first, and then with so many global ones at most', [
    fc.array(row, { maxLength: 30 }), fc.nat(12), fc.nat(5), fc.constantFrom(0, 0, 1, 2, 3, null), fc.array(fc.nat(29), { maxLength: 6 }),
  ], (rows, limit, globalMax, at, off) => {
    const db = emptyDb();
    const now = Date.parse(day(30));
    vi.useFakeTimers({ toFake: ['Date'], now });
    const cwd = at === null ? '' : places[at];
    const all = rows.map(({ place, count, days, written }, i) => {
      const id = addFact(db, { fact: `fact ${i}`, project: places[place] ?? null });
      const moment = now - days * 86_400_000;
      const [iso, there] = [0, 9 * 3_600_000].map((shift) => new Date(moment + shift).toISOString());
      set(db, id, 'updated_at', { Z: iso, sqlite: iso.replace('T', ' ').replace('Z', ''), '+09:00': there.replace('Z', '+09:00') }[written]);
      set(db, id, 'consolidated_count', count);
      if (off.includes(i)) set(db, id, 'is_active', 0);
      const recent = [[7, 5], [30, 3], [90, 1], [Infinity, 0]].find(([most]) => days <= most)![1];
      const score = 3 * Math.log2(Math.min(Math.max(count ?? 0, 0), 4) + 1) + recent + (places[place] === cwd ? 2 : 0);
      return { id, project: places[place] ?? null, score, moment, isOff: off.includes(i) };
    }).filter((fact) => !fact.isOff).sort((a, b) => b.score - a.score || b.moment - a.moment || (a.id < b.id ? -1 : 1));
    const global = all.filter(({ project }) => project === null).slice(0, Math.min(globalMax, limit));
    const sees = scopeMatcher(cwd, true);
    const own = all.filter(({ project }) => project !== null && cwd !== '' && sees(project)).slice(0, limit - global.length);
    const shown = getTopFacts(db, cwd, limit, { globalMax });
    vi.useRealTimers();
    expect(shown.map(({ id }) => id)).toEqual([...own, ...global].map(({ id }) => id));
  }, { runs: 300 });

  it('begins with as many global facts as the setting says, if it is a number', () => {
    const settings = { undefined: 3, '': 3, ' 0 ': 0, 5: 5, '-1': 3, '1.5': 3, many: 3, '0x2': 3 };
    expect(Object.keys(settings).map((setting) => topFactsGlobalMax(setting === 'undefined' ? undefined : setting))).toEqual(Object.values(settings));
  });
});

describe('the tags people give to facts', () => {
  const keyOf = (tag: string): string => tag.normalize('NFC').trim().replace(/\s+/g, '-').toLowerCase();
  // Other programs store tags as they please: in capitals, longer than a person may, with letters that are taken apart.
  const STORED = ['api', 'API', 'api-v2', 'a_b', 'acb', '50%', 'Needs Check', 'needs-check', 'mb-scope:project:/Users/Me', `x${'y'.repeat(80)}`, '가격', '가격'.normalize('NFD')];
  const lists = fc.array(fc.record({
    tags: fc.uniqueArray(fc.constantFrom(...STORED), { maxLength: 4 }), project: fc.constantFrom('/p', '/q', null), isOff: fc.constantFrom(false, false, true), at: fc.nat(3),
    odd: fc.constantFrom(null, null, null, '', '[1,', '{}', '"api"', '["api",5,null,""]'),
  }), { maxLength: 9 });
  forAll('are found, counted and taken off however they are written, and only they', [
    lists, fc.uniqueArray(fc.constantFrom(...STORED), { maxLength: 3 }), fc.constantFrom('all' as const, 'any' as const), fc.constantFrom('/p', undefined), fc.constantFrom(2, 50),
  ], (facts, wanted, match, project, limit) => {
    const db = emptyDb();
    const all = facts.map(({ tags, project: of, isOff, at, odd }, i) => {
      const id = addFact(db, { fact: `fact ${i}`, project: of, at: day(at) });
      set(db, id, 'tags', odd ?? (tags.length > 0 ? JSON.stringify(tags) : null));
      set(db, id, 'is_active', Number(!isOff));
      return { id, at, keys: new Set((odd === null ? tags : odd.includes('5') ? ['api'] : []).map(keyOf)), isSeen: !isOff && (!project || of === null || of === project) };
    });
    const having = (tags: string[], how: 'all' | 'any') => all.filter(({ keys, isSeen }) =>
      isSeen && tags.length > 0 && tags.map(keyOf)[how === 'all' ? 'every' : 'some']((key) => keys.has(key)));
    const index = listTags(db, { project });
    expect(index.map(({ count }) => count)).toEqual(index.map(({ count }) => count).sort((a, b) => b - a));
    expect(new Set(index.map(({ tag }) => keyOf(tag)))).toEqual(new Set(all.filter(({ isSeen }) => isSeen).flatMap(({ keys }) => [...keys])));
    for (const { tag, count } of index) {
      const found = findFactsByTags(db, [tag], { project }).map(({ id }) => id);
      expect([count, found.sort()], tag).toEqual([found.length, having([tag], 'all').map(({ id }) => id).sort()]);
    }
    const isUnknown = wanted.some((tag) => normalizeTag(tag) === null && !all.some(({ keys }) => keys.has(keyOf(tag))));
    const search = () => findFactsByTags(db, wanted, { project, match, limit }).map(({ id }) => id);
    if (isUnknown) expect(search).toThrow(/invalid tag/);
    else {
      const right = having(wanted, match).sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).map(({ id }) => id);
      expect(search()).toEqual(right.slice(0, limit));
    }
    for (const { id, keys } of all) {
      const { tags, absent } = removeFactTags(db, id, wanted);
      const away = new Set(wanted.map(keyOf));
      expect([new Set(tags.map(keyOf)), new Set(absent)]).toEqual([keys.difference(away), away.difference(keys)]);
    }
  }, { runs: 200 });

  let runs = 0;
  async function program(...args: string[]): Promise<{ status: number; out: string }> {
    let out = '';
    const spies = (['log', 'error'] as const).map((how) => vi.spyOn(console, how).mockImplementation((line) => { out += `${line}\n`; }));
    const { argv } = process;
    process.argv = [argv[0], 'tag-cli', ...args];
    try {
      await import(`${REPO}/src/tag-cli.ts?run=${++runs}`);
      return { status: Number(process.exitCode ?? 0), out };
    } finally {
      Object.assign(process, { argv, exitCode: undefined });
      spies.forEach((spy) => spy.mockRestore());
    }
  }
  const words = fc.array(fc.constantFrom('a', 'b', 'Needs Check', 'needs-check', 'bad"tag'), { maxLength: 3 });
  forAll('are changed by the program as it is told, or not at all when it is told something wrong', [
    fc.array(fc.tuple(fc.constantFrom('', '', '--set', '--remove', '--clear', '--no-such-thing'), words, fc.constantFrom('', '', '', '--set', '--clear', '--dry-run')), { maxLength: 6 }),
  ], async (calls) => {
    machine();
    const db = initDatabase();
    const id = addFact(db, { fact: 'Deploys wait for the tests', project: null });
    let tags: string[] = [];
    for (const [flag, given, last] of calls) {
      const isOdd = flag === '--no-such-thing' || (last !== '' && (flag !== '' || given.length > 0)) || (flag !== '' && (flag === '--clear') === given.length > 0);
      const isWrong = isOdd || (['', '--set'].includes(flag) && given.includes('bad"tag'));
      const { status, out } = await program(id, ...(flag ? [flag] : []), ...given, ...(isOdd && last ? [last] : []));
      const named = [...new Set(given.map(keyOf))];
      const changed = { '': [...new Set([...tags, ...named])], '--set': named, '--remove': tags.filter((tag) => !named.includes(tag)), '--clear': [], '--no-such-thing': tags }[flag];
      if (!isWrong) tags = changed;
      expect([status, getFactTags(db, id)], `${flag} ${given}: ${out}`).toEqual([Number(isWrong), tags]);
      if (!isWrong && flag !== '--clear') expect(out).toContain(`Tags on ${id}: ${tags.join(', ') || '(none)'}\n`);
    }
    const { out: index } = await program('--browse');
    expect([...index.matchAll(/^  (\S+) +1$/gm)].map((m) => m[1]).sort()).toEqual([...tags].sort());
    if (tags.length > 0) expect((await program('--browse', '--find', tags[0])).out).toContain(`  id:    ${id}\n`);
    for (const wrong of [['--find'], ['a'], ['--find', 'a', '--ayn'], ['--find', 'a', '--limit', 'x']]) expect(await program('--browse', ...wrong)).toMatchObject({ status: 1 });
    db.close();
  }, { runs: 40 });

  forAll('are labels: one written twice is one, and what cannot be one is refused', [fc.oneof(fc.string({ unit: 'grapheme', maxLength: 70 }), fc.constantFrom(...STORED, 'a"b', "a'b", 'a,b', '[a]', 'İ'))], (typed) => {
    const [tag, plain] = [normalizeTag(typed), typed.normalize('NFC').trim().toLowerCase()];
    if (tag === null) expect(plain.length > 64 || /[^\p{L}\p{N}\-_./:\s]/u.test(plain) || plain === '').toBe(true);
    else expect([normalizeTag(tag), tag.length <= 64, /[\s"',[\]]/.test(tag)]).toEqual([tag, true, false]);
  }, { runs: 500 });
});

describe('what the tools show', () => {
  const TURNS = 8;
  const query = vecAt(0);
  const seed = fc.record({
    project: fc.constantFrom('/p', '/p', '/p', '/q', null), length: fc.constantFrom(1, 1, 200, 400), isOff: fc.constantFrom(false, false, false, true), at: fc.nat(20),
    created: fc.nat(9), content: fc.option(fc.nat(9)), window: fc.option(fc.tuple(fc.nat(9), fc.nat(9))), sources: fc.array(fc.nat(TURNS + 3), { maxLength: 9 }),
    odd: fc.constantFrom(null, null, null, null, '', '[1,', '{}', '"x"', '[5,null]'),
  });
  const link = fc.record({ from: fc.nat(11), to: fc.nat(11), type: fc.constantFrom('SUPPORTS', 'SUPPORTS', 'INFLUENCES', 'CONTRADICTS', 'SUPERSEDES') });
  const plain: Made<typeof seed> = { project: '/p', length: 400, isOff: false, at: 9, created: 0, content: null, window: null, sources: [], odd: null };
  /** One fact with more neighbours than any answer lists. */
  const hub = { facts: Array.from({ length: 30 }, (_, i) => ({ ...plain, at: i, sources: [0, 1, 2, 3, 4, 5, 6, 7, 9] })), links: Array.from({ length: 29 }, (_, i) => ({ from: i + 1, to: 0, type: 'SUPERSEDES' })) };
  function filled(facts: Array<Made<typeof seed>>, links: Array<Made<typeof link>>) {
    const db = emptyDb();
    for (let n = 0; n < TURNS; n++) addTurn(db, { id: turnId(n), timestamp: day(n), userMessage: 'q'.repeat(999), archivePath: `/archive/turn-${n}.jsonl` });
    const all = facts.map(({ project, length, isOff, at, created, content, window, sources, odd }, i) => {
      const id = addFact(db, { fact: `#${i}# ${'word '.repeat(length)}`.trim(), project, near: vecAt(at / 100, 1 + i), at: day(created) });
      set(db, id, 'content_at', content === null ? null : day(content));
      set(db, id, 'statement_window', window && window.sort((a, b) => a - b).map(day).join('/'));
      set(db, id, 'source_exchange_ids', odd ?? JSON.stringify(sources.map(turnId)));
      set(db, id, 'is_active', Number(!isOff));
      const [first, last] = (window ?? [content ?? created, content ?? created]).map((n) => day(n).slice(0, 10));
      return { id, i, project, isOff, created: day(created), said: first === last ? first : `${first}–${last}`, sources: odd === null ? [...new Set(sources)] : [] };
    });
    const between = links.filter(({ from, to }) => from !== to && from < all.length && to < all.length);
    const put = db.prepare('INSERT OR IGNORE INTO ontology_relations VALUES (?, ?, ?, ?, NULL, ?)');
    between.forEach(({ from, to, type }, n) => put.run(`r${n}`, all[from].id, type, all[to].id, day(0)));
    /** What a fact is related to, seen from /p. */
    const around = (i: number): Set<number> => new Set(between.filter(({ from, to }) => [from, to].includes(i)).map(({ from, to }) => (from === i ? to : from))
      .filter((n) => !all[n].isOff && all[n].project !== '/q'));
    return { db, all, between, around };
  }
  const refs = (text: string): number[] => [...text.matchAll(/#(\d+)#/g)].map((m) => Number(m[1]));
  const number = (text: string, pattern: RegExp): number => Number(pattern.exec(text)?.[1] ?? 0);
  type World = ReturnType<typeof filled>;
  /** What is said of a neighbour: that it replaces the fact, or that it was replaced by it. Of the other relations it is only said that they are there. */
  const isRelated = (between: World['between'], n: number, how: string, i: number): boolean => between.some(({ type, from, to }) => {
    if (how === 'SUPERSEDED') return type === 'SUPERSEDES' && from === i && to === n;
    return type === how && ((from === n && to === i) || (type !== 'SUPERSEDES' && from === i && to === n));
  });
  /** The neighbours that are listed under a fact, the relations they are listed with, and how many it says are not. */
  function expectNeighbours({ between, around }: World, i: number, lines: RegExpMatchArray[], more: number): void {
    const listed = lines.map(([, , text]) => refs(text)[0]);
    expect(listed.filter((n) => !around(i).has(n)), 'of another project, switched off, or not related').toEqual([]);
    expect([new Set(listed).size, listed.length + more]).toEqual([Math.min(RELATED_MAX_ITEMS, around(i).size), around(i).size]);
    for (const [, how, text] of lines) {
      expect(text.length).toBeLessThanOrEqual(RELATED_MAX_CHARS);
      expect(isRelated(between, refs(text)[0], how, i), `${text.slice(0, 5)} ${how} ${i}`).toBe(true);
    }
  }
  const limit = fc.integer({ min: 1, max: 10 });
  forAll('of a fact are the days its sentence was said, a few short neighbours of the same project and which way they are related, its newest conversations, and how much is not shown', [
    fc.array(seed, { maxLength: 12 }), fc.array(link, { maxLength: 25 }), limit,
  ], (facts, links, limit) => {
    const world = filled(facts, links);
    const { db, all } = world;
    const seen = all.filter(({ isOff, project }) => !isOff && project !== '/q').length;
    const search = formatFactSearch(db, query, { query: 'q', project: '/p', limit });
    const trace = formatFactTrace(db, query, { query: 'q', project: '/p', limit });
    for (const [text, parts] of [[search, search.split(/^## /m).slice(1)], [trace, trace.split(/^## /m).slice(1)]] as const) {
      expect(parts).toHaveLength(Math.min(limit, seen));
      if (text === search) expect(number(text, /^Results: (\d+)$/m)).toBe(parts.length);
      if (parts.length === 0) expect(text).toMatch(/No matching facts found/);
      for (const part of parts) {
        const { i, created, said, sources } = all[refs(part)[0]];
        expect(part).toContain(`- Created: ${created}${said === created.slice(0, 10) ? '' : ` | Said: ${said}`}\n`);
        expectNeighbours(world, i, [...part.matchAll(text === search ? /^  - \[(\w+)\] (.*)$/gm : /^- \*\*\[(\w+)\]\*\* (.*)$/gm)], number(part, /and (\d+) more related facts/));
        if (text === search) continue;
        const indexed = sources.filter((n) => n < TURNS).sort((a, b) => b - a);
        expect([...part.matchAll(/Lines 1-2 in \/archive\/turn-(\d+)\.jsonl/g)].map((m) => Number(m[1]))).toEqual(indexed.slice(0, TRACE_MAX_SOURCES));
        expect(number(part, /and (\d+) more source exchanges/)).toBe(Math.max(0, indexed.length - TRACE_MAX_SOURCES));
        expect(number(part, /(\d+) recorded source ids are no longer/)).toBe(sources.length - indexed.length);
        expect(part.includes('Source exchanges not available')).toBe(sources.length === 0);
      }
    }
    for (const { id, isOff } of all) for (const { fact } of getRelatedFacts(db, id)) expect(isOff || fact, 'as it is stored').toEqual(isOff || getActiveFact(db, fact.id));
  }, { runs: 200, timeout: 120_000, examples: [[hub.facts, hub.links as Array<Made<typeof link>>, 1]] });

  forAll('of what is around the facts nearest to a question is every fact once, some of each short, and how many there are', [
    fc.array(seed, { maxLength: 12 }), fc.array(link, { maxLength: 25 }), fc.integer({ min: 1, max: 3 }), fc.constantFrom('/p', undefined),
  ], (facts, links, hops, project) => {
    const { db, all, between } = filled(facts, links);
    const text = formatGraphExploration(db, query, { query: 'q', hops, project });
    const [, ...parts] = text.split(/^## Seed: /m);
    const met = new Set<number>();
    for (const part of parts) {
      const [i] = refs(part);
      met.add(i);
      const reached = getRelatedFacts(db, all[i].id, { hops }).map(({ fact }) => refs(fact.fact)[0]);
      const fresh = reached.filter((n) => !met.has(n));
      const lines = [...part.matchAll(/^- \*\*\[(\w+)\]\*\* (.*)$/gm)];
      expect(lines.map(([, , line]) => refs(line)[0])).toEqual(fresh.slice(0, EXPLORE_MAX_CONNECTED));
      expect([/and (\d+) more connected facts/, /\((\d+) found/, /; (\d+) of them named above\)/].map((pattern) => number(part, pattern)))
        .toEqual([Math.max(0, fresh.length - EXPLORE_MAX_CONNECTED), reached.length, reached.length - fresh.length]);
      for (const [, how, line] of lines) {
        expect(line.length).toBeLessThanOrEqual(EXPLORE_FACT_CHARS);
        if (hops === 1) expect(isRelated(between, refs(line)[0], how, i), `${line.slice(0, 5)} ${how} ${i}`).toBe(true);
      }
      for (const n of fresh) met.add(n);
    }
    const near = all.filter(({ isOff, project: of }) => !isOff && (!project || of !== '/q'));
    expect(parts).toHaveLength(Math.min(3, near.length));
    if (parts.length > 0) expect(number(text, /Total unique facts discovered: (\d+)/)).toBe(met.size);
    else expect(text).toMatch(/^No facts found/);
  }, { runs: 200, timeout: 120_000, examples: [[hub.facts, hub.links as Array<Made<typeof link>>, 1, '/p']] });
});

describe('the answer of the avatar', () => {
  const SECRET = 'https://10.0.0.7/v1?key=abc';
  /** Failures, what kind the user is told of, and whether asking again can help. */
  const FAILURES: Array<[string, (words: string) => Error, boolean]> = [
    ['login', (words) => new LlmCallError(Object.assign(new Error(words), { status: 401 })), false], ['login', (words) => new Error(`Not logged in ${words}`), false],
    ['login', (words) => new Error(`invalid x-api-key ${words}`), false], ['refusal', () => new LlmRefusalError('cyber'), false],
    ['deterministic', (words) => new LlmCallError(Object.assign(new Error(words), { status: 400 })), false], ['deterministic', (words) => new Error(`prompt is too long ${words}`), false],
    ['transient', (words) => new LlmCallError(Object.assign(new Error(words), { status: 529 })), true], ['transient', (words) => new Error(`socket hang up ${words}`), true],
    ['transient', () => new EmptyLlmResponseError('nothing'), true], ['unknown', (words) => new Error(words), true],
  ];
  const fact = fc.record({ at: fc.nat(140), project: fc.constantFrom('/p', '/p', '/q', null), said: fc.nat(9), length: fc.constantFrom(1, 200) });
  const links = fc.array(fc.tuple(fc.nat(9), fc.nat(9)), { maxLength: 9 });
  /** One near fact with more neighbours than fit into a question to the model. */
  const crowd = Array.from({ length: 60 }, (_, i) => ({ at: i && 140, project: '/p', said: 1, length: 200 }));
  const behindOthers = [...crowd.map((one) => ({ ...one, at: 1, project: '/q' })), { ...crowd[0], at: 90 }];
  const cited = fc.oneof(fc.array(fc.oneof(fc.nat(9), fc.constantFrom('nobody', 7, null)), { maxLength: 5 }), fc.constantFrom('0', 5, null, undefined, { a: 1 }));
  const says = fc.record({ answer: fc.constantFrom<unknown>('Use SQLite', 'Use SQLite', '', undefined, 5), confidence: fc.constantFrom<unknown>(0, 0.4, 1, 1.5, -1, 85, 'high', null, undefined, NaN), cited });
  forAll('rests on the facts it names among those it was shown, is as sure as it says if that is a number up to one, and a failure is told as one, with the advice that helps and none of its words', [
    fc.array(fact, { maxLength: 10 }), links, fc.oneof({ weight: 3, arbitrary: says }, { weight: 2, arbitrary: fc.nat(FAILURES.length - 1) }, { weight: 1, arbitrary: fc.constantFrom('no JSON', '[1]', '') }),
  ], async (facts, related, outcome) => {
    const db = emptyDb();
    placed.set('Which database?', vecAt(0));
    const ids = facts.map(({ at, project, said, length }, i) => {
      const id = addFact(db, { fact: `#${i}# ${'word '.repeat(length)}`.trim(), project, near: vecAt(at / 100, 1 + i) });
      set(db, id, 'content_at', day(said));
      return id;
    });
    const put = db.prepare(`INSERT OR IGNORE INTO ontology_relations VALUES (?, ?, 'SUPPORTS', ?, NULL, ?)`);
    related.filter(([a, b]) => a !== b && Math.max(a, b) < ids.length).forEach(([a, b], n) => put.run(`r${n}`, ids[a], ids[b], day(0)));
    model.asked.length = 0;
    const failure = typeof outcome === 'number' ? FAILURES[outcome] : null;
    const answer = typeof outcome === 'object' ? { ...outcome, cited_fact_ids: Array.isArray(outcome.cited) ? outcome.cited.map((n) => (typeof n === 'number' ? ids[n] ?? n : n)) : outcome.cited } : outcome;
    model.answer = () => (failure ? failure[1](SECRET) : answer as string | object);
    const result = await askAvatar(db, 'Which database?', '/p');
    const prompt = model.asked[0]?.text ?? '';
    const shown = [...prompt.matchAll(/^\[ID:(\S+)\].*"#(\d+)#.*\(date: (.*)\)$/gm)].map(([, id, i, date]) => ({ id, i: Number(i), date }));
    const near = facts.flatMap(({ at, project }, i) => (project !== '/q' && Math.cos(at / 100) > 0.605 ? [i] : []));
    expect(near.filter((i) => !shown.some((one) => one.i === i)), 'every near fact is shown').toEqual([]);
    for (const { id, i, date } of shown) expect([id, date, facts[i].project === '/q']).toEqual([ids[i], day(facts[i].said).slice(0, 10), false]);
    expect(result.relatedDecisions.map(({ fact: { id } }) => id).filter((id) => !shown.some((one) => one.id === id))).toEqual([]);
    const beside = [...prompt.matchAll(/\[relation:\w+\] "(.*)" \(date/g)].map(([, text]) => text.length);
    expect([beside.length <= 25, beside.every((length) => length <= 400)]).toEqual([true, true]);

    if (model.asked.length === 0) {
      expect([shown, result.failure, result.confidence, result.sources]).toEqual([[], undefined, 0, []]);
    } else if (failure) {
      const [kind, , canHelp] = failure;
      expect([result.failure, result.confidence, result.sources]).toEqual([kind, 0, []]);
      const { answer: again } = await askAvatar(db, 'Which database?', '/p');
      model.answer = () => failure[1]('other words');
      expect([again, (await askAvatar(db, 'Which database?', '/p')).answer]).toEqual([result.answer, result.answer]);
      expect(result.answer).not.toContain(SECRET);
      expect([/잠시 후 다시 시도/.test(result.answer), /재시도 후에도/.test(result.answer), /\/login/.test(result.answer)]).toEqual([canHelp, canHelp, kind === 'login']);
    } else {
      const { confidence, cited_fact_ids: named, answer: text } = (typeof answer === 'object' ? answer : {}) as Record<string, unknown>;
      const isAnswer = typeof text === 'string';
      expect(result.failure).toBeUndefined();
      expect(result.answer).toBe(isAnswer ? text : typeof answer === 'object' ? JSON.stringify(answer) : answer);
      expect(result.confidence).toBe(isAnswer && [0, 0.4, 1].includes(confidence as number) ? confidence : 0);
      expect(idsOf(result.sources)).toEqual(shown.map(({ id }) => id).filter((id) => isAnswer && Array.isArray(named) && named.includes(id)));
      for (const { relevance } of result.sources) expect(relevance >= -1 && relevance <= 1).toBe(true);
    }
  }, { runs: 300, timeout: 120_000, examples: [[crowd, crowd.slice(1).map((_, i): [number, number] => [0, i + 1]), 'no JSON'], [behindOthers, [], 'no JSON']] });
});
