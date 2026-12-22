import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.mock('../src/llm.js', async (real) => ({ ...(await real<object>()), callHaiku: (await import('./kit/llm.js')).callHaiku }));
vi.mock('node:crypto', async () => (await import('./kit/interleave.js')).cryptoModule);
vi.mock('crypto', async () => (await import('./kit/interleave.js')).cryptoModule);
import type Database from 'better-sqlite3';
import { buildConsolidationPrompt, consolidateAllPending } from '../src/consolidator.js';
import { orderFacts } from '../src/fact-chronology.js';
import { deactivateFact, updateFact } from '../src/fact-db.js';
import { setFactTags } from '../src/fact-tags.js';
import { createRelation, supersedes } from '../src/ontology-db.js';
import { owedRelations } from '../src/ontology-relations.js';
import type { Fact, RelationType } from '../src/types.js';
import { embeddingToVecBlob, getVecQuant } from '../src/vectors.js';
import { during, embedded, vectorOf } from './kit/embeddings.js';
import { explore, sharedDb } from './kit/interleave.js';
import { model } from './kit/llm.js';
import { forAll } from './kit/property.js';
import { activeFacts, addFact, addTurn, day, factLayer, factOf, turnId } from './kit/rows.js';
import { emptyDb } from './kit/world.js';

const OLD = 'The API is served at v1';
const NEW = 'The API is served at v2';
const MERGED = 'The API is served at v2 (was v1)';
const OLD_KR = 'API 는 v1 으로 제공한다';
const NEW_KR = 'API 는 v2 로 제공한다';
const MERGED_KR = 'API 는 v2 로 제공한다(이전 v1)';
const INTERNAL = 'The API is internal';
const SECRET = `Deploys use the token ghp_${'a1B2'.repeat(9)}`;

const sideOf = (kr: string) => fc.record({
  count: fc.integer({ min: 1, max: 30 }),
  sources: fc.uniqueArray(fc.constantFrom<string>('memory-doc:a#1:x', 'memory-doc:a#2:x', 'memory-doc:b#1:x')),
  kr: fc.constantFrom(kr, null),
  krVector: fc.boolean(),
  tags: fc.uniqueArray(fc.constantFrom('billing', 'mobile', 'verified')),
});
const anyPair = fc.record({ older: sideOf(OLD_KR), newer: sideOf(NEW_KR) });
const anyVerdict = fc.record({
  relation: fc.constantFrom('DUPLICATE', 'EVOLUTION', 'CONTRADICTION'),
  merged_fact: fc.constantFrom<unknown>(MERGED, ` ${MERGED}\n`, OLD, NEW, '', '  ', '\u200b\u00ad\u2060', '...', SECRET, 42, null, ['x'], { a: 1 }),
  merged_fact_kr: fc.constantFrom<unknown>(MERGED_KR, MERGED_KR, undefined, '<merged_fact in natural Korean>', '...', 42, '   '),
  reason: fc.constantFrom<unknown>('r', 7),
});
type Pair = typeof anyPair extends fc.Arbitrary<infer T> ? T : never;
type Verdict = typeof anyVerdict extends fc.Arbitrary<infer T> ? T : never;

/** The rule, written a second time: the fact that stays, and what there is afterwards. */
function expected({ older, newer }: Pair, { relation, merged_fact, merged_fact_kr, reason }: Verdict) {
  const merged = [MERGED, OLD, NEW].find((t) => typeof merged_fact === 'string' && t === merged_fact.trim()) ?? null;
  const absorbs = relation !== 'CONTRADICTION';
  const [own, other, ownText, otherText] = absorbs ? [older, newer, OLD, NEW] : [newer, older, NEW, OLD];
  const text = relation === 'DUPLICATE' ? OLD : merged ?? NEW;
  const rewritten = text !== ownText;
  const taken = rewritten && text === otherText;
  const written = merged !== null && merged_fact_kr === MERGED_KR ? MERGED_KR : null;
  const kr = rewritten ? (taken ? other.kr : null) ?? written : own.kr;
  const taking = taken && other.kr !== null;
  const labels = ({ tags }: typeof own, sameSentence: boolean): string[] => tags.filter((tag) => tag !== 'verified' || sameSentence);
  const revised = absorbs || !rewritten ? [OLD] : [NEW, OLD];
  return {
    absorbs, text, rewritten, kr,
    krVector: kr !== null && (rewritten || own.krVector),
    count: own.count + (absorbs ? other.count : 0),
    sources: [...new Set([...own.sources, ...(absorbs ? other.sources : [])])],
    tags: [...new Set([...labels(own, !rewritten), ...(absorbs ? labels(other, text === otherText) : [])])].sort(),
    /** Only what no fact holds a vector of. */
    embedded: rewritten ? [...(taken ? [] : [text]), ...(kr && !(taking && other.krVector) ? [kr] : [])] : [],
    revisions: relation === 'DUPLICATE' ? []
      : revised.map((previous_fact) => ({ previous_fact, new_fact: text, reason: typeof reason === 'string' ? reason : '' })),
  };
}

let db: Database.Database;
function add(fact: string, at: string, { tags, ...side }: Pair['older']): string {
  const id = addFact(db, { fact, at, near: 'shared', ...side });
  setFactTags(db, id, tags);
  return id;
}
function seed({ older, newer }: Pair): { older: string; newer: string } {
  db = emptyDb();
  return { older: add(OLD, day(1), older), newer: add(NEW, day(2), newer) };
}
const plain: Pair['older'] = { count: 1, sources: [], kr: null, krVector: false, tags: [] };
/** In a verdict: a fact with nothing special about it. */
const evolution: Verdict = { relation: 'EVOLUTION', merged_fact: MERGED, merged_fact_kr: MERGED_KR, reason: 'r' };
const stored = (table: 'vec_facts' | 'vec_facts_kr', id: string): string | null =>
  (db.prepare(`SELECT hex(embedding) FROM ${table} WHERE id = ?`).pluck().get(id) as string | undefined) ?? null;
const vectorIn = (table: 'vec_facts' | 'vec_facts_kr', text: string): string =>
  embeddingToVecBlob(vectorOf(text), getVecQuant(db, table)).toString('hex').toUpperCase();

const redate = (where: Database.Database, turn: string, at: string): unknown => where.prepare('UPDATE exchanges SET timestamp = ? WHERE id = ?').run(at, turn);

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {}); // it says which sentences of the model are not used
  during.embedding = undefined;
  model.answer = () => { throw new Error('nobody should be asked'); };
});

describe('a verdict about two facts', () => {
  forAll('is asked for in two lines, one for each fact, whatever is written in them', [fc.string(), fc.string()], (a, b) => {
    const tricky = [`${a}"\nNew fact: "${b}`, `${b}\n\n\\"`];
    const lines = buildConsolidationPrompt(tricky[0], tricky[1]).split('\n');
    expect(lines.map((line) => JSON.parse(line.replace(/^(Existing|New) fact: /, '')))).toEqual(tricky);
  });

  forAll('leaves the fact the rule names, with everything that belongs to it', [anyPair, anyVerdict, fc.boolean()], async (pair, verdict, newerFirst) => {
    const { older, newer } = seed(pair);
    // Which of the two is looked at first is an accident of how they were stored.
    if (newerFirst) db.exec(`UPDATE facts SET rowid = 9 WHERE id = '${older}'`);
    model.asked.length = embedded.length = 0;
    model.answer = () => (model.asked.length === 1 ? verdict : { relation: 'INDEPENDENT' });
    const run = await consolidateAllPending(db);
    const want = expected(pair, verdict);
    const [stays, gone] = want.absorbs ? [older, newer] : [newer, older];

    expect(model.asked[0].text).toBe(buildConsolidationPrompt(OLD, NEW));
    expect([factOf(db, gone).is_active, stored('vec_facts', gone), stored('vec_facts_kr', gone)]).toEqual([false, null, null]);
    const { tags, ...left } = factOf(db, stays);
    expect(left).toMatchObject({ is_active: true, fact: want.text, consolidated_count: want.count, source_exchange_ids: want.sources });
    expect(left.content_at ?? left.created_at, 'said when the newer of the two was').toBe(day(2));
    expect([...tags!].sort()).toEqual(want.tags);
    expect(db.prepare('SELECT fact_kr FROM facts WHERE id = ?').pluck().get(stays)).toBe(want.kr);
    // A sentence that is the other fact's comes with the vector that fact has: here, both have the one of 'shared'.
    const near = want.rewritten && want.text === MERGED ? MERGED : 'shared';
    expect(stored('vec_facts', stays)).toBe(vectorIn('vec_facts', near));
    expect(left.embedding).toEqual(new Float32Array(vectorOf(near)));
    expect(stored('vec_facts_kr', stays)).toBe(want.krVector ? vectorIn('vec_facts_kr', want.kr!) : null);
    expect(embedded).toEqual(want.embedded);
    expect(db.prepare('SELECT previous_fact, new_fact, reason FROM fact_revisions ORDER BY rowid').all()).toEqual(want.revisions);
    expect(run).toMatchObject({
      processed: 2, changedPairs: 0, lastError: null, merged: Number(verdict.relation === 'DUPLICATE'),
      evolutions: Number(verdict.relation === 'EVOLUTION'), contradictions: Number(verdict.relation === 'CONTRADICTION'),
      rewrites: Number(want.rewritten), rewritesWithoutKorean: Number(want.rewritten && want.kr === null),
    });
  }, { runs: 250 });

  const noVerdict = fc.oneof(
    fc.string(), fc.json(), fc.constantFrom({}, [], 'I would say DUPLICATE.', '{"relation":"DUPLICATE"'),
    fc.tuple(anyVerdict, fc.constantFrom('UPDATE', 'duplicate', 7, undefined)).map(([v, relation]) => ({ ...v, relation })),
    anyVerdict.map((v) => [v]),
  );
  forAll('changes nothing, and stops nothing, when it is no verdict', [anyPair, noVerdict], async (pair, answer) => {
    seed(pair);
    const before = factLayer(db);
    model.answer = () => answer;
    expect(await consolidateAllPending(db)).toMatchObject({ processed: 2, haikuCalls: 2, merged: 0, evolutions: 0, contradictions: 0, lastError: null });
    expect(factLayer(db)).toEqual(before);
  }, { runs: 200 });

  forAll('is not needed for the same sentence, letter by letter: in other letters it may be a correction', [anyPair, fc.constantFrom(OLD, OLD.toUpperCase(), `${OLD} `)], async (pair, other) => {
    const { older, newer } = seed(pair);
    db.prepare('UPDATE facts SET fact = ? WHERE id = ?').run(other, newer);
    model.answer = () => ({ relation: 'INDEPENDENT' });
    const isSame = other === OLD;
    expect(await consolidateAllPending(db)).toMatchObject({ merged: Number(isSame), haikuCalls: isSame ? 0 : 2, lastError: null });
    const count = pair.older.count + (isSame ? pair.newer.count : 0);
    expect(activeFacts(db).filter(({ id }) => id === older || isSame)).toMatchObject([{ id: older, fact: OLD, consolidated_count: count }]);
    expect(activeFacts(db)).toHaveLength(isSame ? 1 : 2);
  });

  /** How it can end: with these active facts, so many revisions and confirmations, and a time at which it was said. */
  const left = (...facts: string[]): string => `${facts.join(', ')}; 0 revisions, 5 confirmations, said once`;
  const both = left(`newer: ${NEW}`, `older: ${OLD}`);
  const merged = `older: ${MERGED}; 1 revisions, 5 confirmations, said ${day(2)}/${day(2)}`;
  it.each<[string, (shared: Database.Database, older: string, newer: string) => void, string, string?]>([
    ['switches the older fact off', (shared, older) => deactivateFact(shared, older), left(`newer: ${NEW}`), merged.replace(/.*;/, ';')],
    ['switches the newer fact off', (shared, _, newer) => deactivateFact(shared, newer), left(`older: ${OLD}`)],
    ['rewrites the newer fact', (shared, _, newer) => updateFact(shared, newer, { fact: INTERNAL, embedding: vectorOf('shared') }), left(`newer: ${INTERNAL}`, `older: ${OLD}`)],
    ['finds that the older one was said last', (shared) => redate(shared, turnId('a'), day(9)), both],
    ['finds that both were said at once', (shared) => redate(shared, turnId('b'), day(1)), both],
  ])('when another process %s: is applied whole and once, or not at all when that was first (every order of their steps, either may die)', async (...row) => {
    const [, other, before, after = merged] = row;
    const { older, newer } = seed({ older: { ...plain, count: 2, sources: [turnId('a')] }, newer: { ...plain, count: 3, sources: [turnId('b')] } });
    addTurn(db, { id: turnId('a'), timestamp: day(1) });
    addTurn(db, { id: turnId('b'), timestamp: day(2) });
    model.answer = (text) => (text === buildConsolidationPrompt(OLD, NEW) ? evolution : { relation: 'INDEPENDENT' });
    /** What the other does, and whether the two were still apart then. */
    const change = (shared = sharedDb()) => shared.transaction(() => {
      shared.prepare(`INSERT INTO fts_meta SELECT 'apart', COUNT(*) = 2 FROM facts WHERE is_active = 1`).run();
      other(shared, older, newer);
    })();
    const ends = new Set<string>();
    await explore({
      db: db.serialize(), crashes: 1,
      processes: [{ pid: 1, run: () => consolidateAllPending(sharedDb()) }, { pid: 2, run: () => change() }],
      atEnd: ({ db: look, done }) => look((state) => {
        expect((done.get(1) as { lastError: unknown } | undefined)?.lastError ?? null).toBe(null);
        const apart = state.prepare(`SELECT value FROM fts_meta WHERE key = 'apart'`).pluck().get();
        const facts = activeFacts(state).map((f) => `${f.id === older ? 'older' : 'newer'}: ${f.fact}`).sort();
        const revisions = state.prepare('SELECT COUNT(*) FROM fact_revisions WHERE new_fact <> ?').pluck().get(INTERNAL);
        const count = state.prepare(`SELECT SUM(consolidated_count) FROM facts WHERE id = ? OR 0 = ${revisions}`).pluck().get(older);
        ends.add(`${apart}: ${facts.join(', ')}; ${revisions} revisions, ${count} confirmations, said ${factOf(state, older).statement_window ?? 'once'}`);
      }),
    });
    expect(ends).toEqual(new Set([`1: ${before}`, `0: ${after}`, `undefined: ${merged}`]));
  });
});

describe('many facts that say nearly the same', () => {
  const relation = fc.constantFrom('DUPLICATE', 'EVOLUTION', 'CONTRADICTION', 'INDEPENDENT', '?');
  forAll('nothing they hold is lost, and what they said stays traceable', [
    fc.array(sideOf(OLD_KR), { minLength: 2, maxLength: 7 }), fc.array(relation, { minLength: 8, maxLength: 8 }),
  ], async (sides, relations) => {
    db = emptyDb();
    const said = new Map(sides.map((side, i) => [`The API is served at v${i}`, day(i), { ...side, tags: side.tags.filter((t) => t !== 'verified') }] as const)
      .map((fact) => [add(...fact), fact[0]]));
    const strange: unknown[] = [];
    let n = 0;
    model.answer = (text) => {
      const pair = text.split('\n').map((line) => JSON.parse(line.slice(line.indexOf('"'))) as string);
      const now = activeFacts(db).map((f) => f.fact);
      if (!pair.every((sentence) => now.includes(sentence))) strange.push(pair);
      return { relation: relations[n % 8], merged_fact: n++ % 2 ? `The API is served at v1${n}` : '' };
    };
    const sum = (facts: Fact[]) => {
      const all = (lists: string[][]): string[] => [...new Set(lists.flat())].sort();
      const count = facts.reduce((n, f) => n + f.consolidated_count, 0);
      return { count, sources: all(facts.map((f) => f.source_exchange_ids)), tags: all(facts.map((f) => f.tags!)) };
    };
    const before = sum(activeFacts(db));
    await consolidateAllPending(db);
    expect(strange, 'asked about sentences nobody holds any more').toEqual([]);
    if (!relations.slice(0, n).includes('CONTRADICTION')) expect(sum(activeFacts(db))).toEqual(before);
    const revisions = db.prepare('SELECT previous_fact, new_fact FROM fact_revisions WHERE fact_id = ? ORDER BY rowid').raw();
    for (const [id, first] of said) {
      const steps = revisions.all(id) as string[][];
      const sentences = [first, ...steps.map(([, next]) => next)];
      expect(steps.map(([previous]) => previous)).toEqual(sentences.slice(0, -1));
      if (factOf(db, id).is_active) expect(factOf(db, id).fact).toBe(sentences.at(-1));
    }
  }, { runs: 200 });

  const type = fc.constantFrom<RelationType>('SUPERSEDES', 'SUPERSEDES', 'SUPPORTS', 'CONTRADICTS', 'INFLUENCES');
  const links = fc.array(fc.record({ from: fc.nat(4), to: fc.nat(4), type }), { maxLength: 9 });
  forAll('what was judged by the sentence that is left stays, that of the fact merged away included, and all else is asked again', [
    links, fc.shuffledSubarray([0, 1, 2, 3, 4], { minLength: 5 }), fc.constantFrom('DUPLICATE', 'EVOLUTION', 'CONTRADICTION'), fc.boolean(),
  ], async (written, days, relation, reworded) => {
    db = emptyDb();
    const facts = days.map((d, i) => addFact(db, { fact: `fact number ${i}`, at: day(d), near: i < 2 ? 'shared' : `something else ${i}` }));
    db.exec(`UPDATE facts SET ontology_category_id = 'c', ontology_attempts = 2`);
    for (const link of written) {
      try { createRelation(db, facts[link.from], link.type, facts[link.to]); } catch { /* cannot be */ }
    }
    const relations = () => db.prepare('SELECT relation_type, source_fact_id, target_fact_id FROM ontology_relations').raw().all() as string[][];
    const before = relations();
    const [older, newer] = days[0] < days[1] ? facts : [facts[1], facts[0]];
    model.answer = () => ({ relation, merged_fact: reworded ? MERGED : '' });
    expect(await consolidateAllPending(db)).toMatchObject({ lastError: null, changedPairs: 0 });

    const [stays, gone] = relation === 'CONTRADICTION' ? [newer, older] : [older, newer];
    /** The facts that had the sentence that is left, or one that says the same. */
    const same = relation === 'DUPLICATE' ? [older, newer] : reworded ? [] : [newer];
    const judged = db.prepare('SELECT ontology_category_id, ontology_attempts FROM facts WHERE id = ?').raw().get(stays) as unknown[];
    expect([...judged, owedRelations(db, 9, 0).includes(stays)]).toEqual(same.includes(stays) ? ['c', 2, false] : [null, 0, true]);
    const merged = stays === older;
    const kept = before.filter((r) => !(merged ? [stays, gone] : [stays]).some((id) => r.includes(id) && !same.includes(id)))
      .map((r) => r.map((id) => (merged && id === gone ? stays : id))).filter(([, from, to]) => from !== to);
    const others = (all: string[][]) => new Set(all.filter(([of]) => of !== 'SUPERSEDES').map(String));
    expect(others(relations())).toEqual(others(kept));
    for (const [of, later, earlier] of merged ? relations() : []) {
      expect([later, earlier]).not.toContain(gone);
      if (of !== 'SUPERSEDES') continue;
      expect(supersedes(db, earlier, later), 'a circle').toBe(false);
      if ([later, earlier].includes(stays)) expect(orderFacts(db, factOf(db, later), factOf(db, earlier)).newer.id).toBe(later);
    }
  }, { runs: 300 });
});

describe('which of two facts was said later', () => {
  /** Turn d was said on day d, turn x is gone, and turn ? has no time that can be read. */
  const conversations = (): void => {
    db = emptyDb();
    for (const d of [1, 2, 3, 4]) addTurn(db, { id: turnId(d), timestamp: day(d) });
    addTurn(db, { id: turnId('?'), timestamp: 'some day' });
  };
  const factWith = (id: string, turns: string[], created_at: string, more: Partial<Fact> = {}): Fact =>
    ({ id, fact: id, source_exchange_ids: turns.map((t) => (t.includes(':') ? t : turnId(t))), created_at, ...more }) as Fact;

  it('is one answer whatever is asked first, and never a circle: every three facts of every kind of evidence', () => {
    conversations();
    type Evidence = [turns: string[], stored: string, more?: Partial<Fact>];
    const evidence: Evidence[] = [
      ...['1', '2', '3', '12', '23', '13', '123'].map((turns): Evidence => [[...turns], day(9)]),
      ...[3, 1].map((last): Evidence => [['1'], day(2), { statement_window: `${day(3)}/${day(last)}` }]),
      [['1', 'x'], day(2)], [['?'], day(2)], [[], day(1)], [['memory-doc:a#1:x'], day(2)], [['x'], day(3)], [[], 'some day'],
      [[], day(9), { content_at: day(2) }],
    ];
    const facts = evidence.flatMap(([turns, at, more], i) => ['a', 'b'].map((twin) => factWith(`${twin}${i}`, turns, at, more)));
    /** Which one is the later, or null. */
    const later = facts.map((a) => facts.map((b) => {
      const order = orderFacts(db, a, b);
      return a === b || order.uncertain ? null : order.newer;
    }));
    let known = 0;
    facts.forEach((a, i) => facts.forEach((b, j) => {
      expect(later[i][j]).toBe(later[j][i]);
      if (later[i][j] !== b) return;
      known++;
      facts.forEach((c, k) => {
        if (later[j][k] === c) expect(later[i][k], `${a.id} < ${b.id} < ${c.id}`).toBeOneOf([c, null]); // and so later[k][i]
      });
    }));
    expect(known).toBe(47);
  });

  const spelled = (ms: number): fc.Arbitrary<string> => fc.constantFrom(
    new Date(ms).toISOString(), new Date(ms).toISOString().replace('T', ' ').replace('Z', ''), new Date(ms).toISOString().replace('Z', '+00:00'),
    new Date(ms + 9 * 3_600_000).toISOString().replace('Z', '+09:00'), new Date(ms - 5 * 3_600_000).toISOString().replace('Z', '-05:00'),
  );
  const instant = fc.nat(48).map((hours) => Date.parse(day(1)) + hours * 3_600_000).chain((ms) => fc.tuple(fc.constant(ms), spelled(ms)));
  forAll('does not depend on how a time is written: that of its turns, or when the sentence it has now was said, or when it was stored', [
    instant, instant, fc.constantFrom('turns', 'said', 'stored'),
  ], ([a, writtenA], [b, writtenB], known) => {
    const sourced = known === 'turns';
    conversations();
    redate(db, turnId(1), writtenA);
    redate(db, turnId(2), writtenB);
    const facts = sourced ? [factWith('a', ['1'], day(9)), factWith('b', ['2'], day(1))] : [writtenA, writtenB].map((written, i) =>
      factWith('ab'[i], [], known === 'stored' ? written : day(9 - i), known === 'stored' ? {} : { content_at: written }));
    vi.stubEnv('TZ', 'Asia/Seoul'); // where a time without a zone would be another one
    const order = orderFacts(db, facts[0], facts[1]);
    vi.unstubAllEnvs();
    if (sourced && a === b) expect(order.uncertain).toBe(true);
    else expect([order.uncertain, order.newer.id]).toEqual([false, a > b ? 'a' : 'b']);
  });

  const mark = fc.constantFrom('1', '2', '3', '4', 'x', 'memory-doc:a#1:x');
  const marks = fc.uniqueArray(mark, { maxLength: 3 });
  forAll('decides nothing when the evidence does not say it', [marks, marks, anyVerdict], async (ofA, ofB, verdict) => {
    conversations();
    const [a, b] = [ofA, ofB].map((turns, i) =>
      addFact(db, { fact: [OLD, NEW][i], at: day(1 + i), sources: factWith('', turns, '').source_exchange_ids, near: 'shared' }));
    const window = (turns: string[]): number[] | 'stored' | 'unclear' => {
      const said = turns.filter((t) => !t.includes(':'));
      const days = said.filter((t) => t !== 'x').map(Number);
      return said.length === 0 ? 'stored' : days.length < said.length ? 'unclear' : [Math.min(...days), Math.max(...days)];
    };
    const [x, y] = [window(ofA), window(ofB)];
    const apart = Array.isArray(x) && Array.isArray(y) && (x[1] < y[0] ? a : y[1] < x[0] && b);
    const first = x === 'stored' && y === 'stored' ? a : apart || null;
    const bothSaid = [ofA, ofB].every((turns) => turns.some((t) => !t.includes(':')));
    model.asked.length = 0;
    model.answer = () => (activeFacts(db).length === 2 && model.asked.length === 1 ? verdict : { relation: 'INDEPENDENT' });
    expect(await consolidateAllPending(db)).toMatchObject({ lastError: null });
    if (first) expect(model.asked[0].text).toBe(buildConsolidationPrompt(...(first === a ? [OLD, NEW] : [NEW, OLD]) as [string, string]));
    if (!first && !bothSaid) expect(model.asked).toEqual([]);
    const merges = first !== null || (bothSaid && verdict.relation === 'DUPLICATE');
    expect(activeFacts(db)).toHaveLength(merges ? 1 : 2);
    if (merges && !first) {
      // It was said when either of them was: nothing within that time is earlier or later than it.
      const [left] = activeFacts(db);
      for (const [i, turns] of [ofA, ofB].entries()) {
        if (Array.isArray([x, y][i])) expect(orderFacts(db, left, factWith('c', turns, day(1))).uncertain).toBe(true);
      }
    }
  }, { runs: 200 });
});
