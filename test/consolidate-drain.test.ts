import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.mock('../src/llm.js', async (real) => ({ ...(await real<object>()), callHaiku: (await import('./kit/llm.js')).callHaiku }));
vi.mock('node:crypto', async () => (await import('./kit/interleave.js')).cryptoModule);
vi.mock('crypto', async () => (await import('./kit/interleave.js')).cryptoModule);
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { adoptOldPosition, leaveOldPosition, moveConsolidationTo, pendingFacts } from '../src/consolidate-health.js';
import { consolidateAllPending, MAX_HAIKU_CALLS, MAX_REFUSALS, type ConsolidationRun } from '../src/consolidator.js';
import { initDatabase } from '../src/db.js';
import { getActiveFacts } from '../src/fact-db.js';
import { EmptyLlmResponseError, LlmRefusalError } from '../src/llm-error-class.js';
import { columnsOf } from '../src/sql.js';
import { putVector } from '../src/vectors.js';
import { during } from './kit/embeddings.js';
import { explore, sharedDb } from './kit/interleave.js';
import { model } from './kit/llm.js';
import { forAll } from './kit/property.js';
import { addFact, addTurn, day, factLayer, vecAt } from './kit/rows.js';
import { emptyDb, machine } from './kit/world.js';

const ALL = 1_000_000;
let db: Database.Database;
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = emptyDb();
  model.asked.length = 0;
  model.answer = () => ({ relation: 'INDEPENDENT' });
  during.embedding = undefined;
});
const activeIds = (): string[] => db.prepare('SELECT id FROM facts WHERE is_active = 1 ORDER BY rowid').pluck().all() as string[];
/** The two sentences of a question. */
const pairIn = (text: string): string[] => text.split('\n').map((line) => JSON.parse(line.slice(line.indexOf('"'))) as string);

describe('facts are compared once each, in the order they were stored', () => {
  const scopes = [null, '/a', '/b', '-Users-me-b'];
  const spelled = fc.integer({ min: -400, max: 400 }).map(day)
    .chain((at) => fc.constantFrom(at, at.replace('T', ' ').slice(0, 19), at.replace('Z', '+00:00')));
  const anyFact = fc.record({ scope: fc.nat(3), alone: fc.boolean(), at: spelled });
  const verdict = fc.constantFrom('DUPLICATE', 'EVOLUTION', 'CONTRADICTION', 'INDEPENDENT', 'INDEPENDENT', 'nonsense');

  forAll('whatever times they carry, whatever project they are of, and whatever arrives in between', [
    fc.array(fc.array(anyFact, { maxLength: 25 }), { minLength: 1, maxLength: 4 }), fc.array(verdict, { minLength: 7, maxLength: 7 }),
  ], async (arrivals, verdicts) => {
    const { index } = machine();
    fs.mkdirSync(index);
    db = emptyDb();
    addTurn(db, { project: '-Users-me-b', cwd: '/b' }); // so the last scope is another spelling of the third
    let [n, asked] = [0, 0];
    const mixed: string[] = [];
    const scopeIn = (sentence: string): string => sentence.split(' ')[0];
    model.answer = (text) => {
      asked++;
      const [a, b] = pairIn(text);
      if (scopeIn(a) !== scopeIn(b)) mixed.push(text);
      return { relation: verdicts[asked % 7], merged_fact: asked % 2 ? `${scopeIn(a)} says ${asked} instead` : '' };
    };
    for (const facts of arrivals) {
      for (const { scope, alone, at } of facts) {
        addFact(db, { fact: `scope${Math.min(scope, 2)} says ${++n}`, project: scopes[scope], at, near: alone ? `something else ${n}` : 'shared' });
      }
      const waiting = pendingFacts(db, ALL).length;
      for (let runs = 1; pendingFacts(db, 1).length > 0; runs++) {
        const before = pendingFacts(db, ALL);
        asked = 0;
        const run = await consolidateAllPending(db);
        expect(run).toMatchObject({ haikuCalls: asked, lastError: null, position: before[run.processed - 1] });
        expect(asked).toBeLessThanOrEqual(MAX_HAIKU_CALLS);
        const still = new Set(activeIds());
        const next = pendingFacts(db, ALL);
        expect(next, 'on from where the run ended').toEqual(before.slice(run.processed).filter((id) => still.has(id)));
        leaveOldPosition(db);
        const byTime = db.prepare('SELECT id FROM facts WHERE is_active = 1 ORDER BY created_at, id').pluck().all() as string[];
        const waits = byTime.findIndex((id) => next.includes(id));
        const told = waits === 0 ? null : JSON.parse(fs.readFileSync(path.join(index, 'fact-consolidate-cursor.txt'), 'utf8'));
        if (told) expect(told.id, 'versions up to 1.10.0 pass over none').toBe(byTime.at(waits < 0 ? -1 : waits - 1));
        expect(runs).toBeLessThanOrEqual(Math.ceil(waiting / MAX_HAIKU_CALLS) + 1);
      }
    }
    expect(mixed, 'two scopes in one question').toEqual([]);
    for (const { fact, scope_project: project } of getActiveFacts(db)) expect(scopeIn(fact)).toBe(`scope${Math.min(2, scopes.indexOf(project))}`);
  }, { runs: 80, examples: [[[Array.from({ length: 15 }, () => ({ scope: 1, alone: false, at: day(1) }))], new Array(7).fill('INDEPENDENT')]] });

  const status = (code: number): Error => Object.assign(new Error(`${code}`), { status: code });
  /** What a call can end with: first what is the fact's own fault, then what is not. */
  const own = [status(400), new Error('API Error: 413 request too large'), new Error('prompt is too long: 250000 tokens'), new LlmRefusalError('x')];
  const failures: unknown[] = [
    ...own, status(529), status(429), status(401), new Error('API Error: 500 Internal Server Error'), new EmptyLlmResponseError(),
    new Error('fetch failed'), new Error('nobody has seen this before'), 'a string', undefined,
  ];
  const outcome = fc.oneof({ weight: 3, arbitrary: fc.constant(null) }, { weight: 2, arbitrary: fc.nat(failures.length - 1) });
  forAll('a fact is passed over only for what is its own fault, and only after three runs', [
    fc.array(fc.boolean(), { minLength: 2, maxLength: 30 }), fc.array(outcome, { minLength: 1, maxLength: 40 }),
  ], async (near, outcomes) => {
    db = emptyDb();
    const ids = near.map((shared, i) => addFact(db, { fact: `fact ${i}`, at: day(1), near: shared ? 'shared' : `something else ${i}` }));
    const compared = near.map((shared) => shared && near.filter(Boolean).length > 1);
    let [calls, said, at] = [0, 0, 0];
    model.answer = () => {
      const failure = outcomes[calls++ % outcomes.length];
      if (failure !== null) throw failures[failure];
      return { relation: 'INDEPENDENT' };
    };
    // The rule once more: a run ends at the budget or at the fact it cannot get past.
    const refusals = ids.map(() => 0);
    for (let run = 0; run < 12; run++) {
      const from = at;
      let asked = 0;
      let error: Pick<NonNullable<ConsolidationRun['lastError']>, 'factId' | 'held'> | null = null;
      while (at < ids.length && asked < MAX_HAIKU_CALLS) {
        const failure = compared[at] ? outcomes[said++ % outcomes.length] : null;
        if (compared[at]) asked++;
        if (failure !== null) {
          if (failure < own.length) refusals[at]++;
          const held = failure >= own.length || refusals[at] < MAX_REFUSALS;
          error = { factId: ids[at], held };
          if (held) break;
        } else refusals[at] = 0;
        at++;
      }
      const result = await consolidateAllPending(db);
      expect(result).toMatchObject({ processed: at - from, haikuCalls: asked, position: at > from ? ids[at - 1] : null });
      expect(result.lastError && { factId: result.lastError.factId, held: result.lastError.held }).toEqual(error);
      expect(db.prepare('SELECT consolidation_attempts FROM facts ORDER BY rowid').pluck().all()).toEqual(refusals);
    }
  }, { runs: 150 });

  const texts = fc.constantFrom('status code 400', 'bad request', 'API Error: 413', 'boom');
  forAll('an error of this program holds it, whatever its text says', [texts, fc.constantFrom('DUPLICATE', 'EVOLUTION')], async (text, relation) => {
    db = emptyDb();
    const ids = [1, 2, 3].map((i) => addFact(db, { fact: `fact ${i}`, at: day(i), near: 'shared' }));
    model.answer = () => ({ relation });
    db.exec(`CREATE TRIGGER broken BEFORE UPDATE OF is_active ON facts BEGIN SELECT RAISE(ABORT, '${text}'); END`);
    const lastError = { factId: ids[0], kind: 'internal', held: true };
    for (let run = 0; run < 5; run++) {
      expect(await consolidateAllPending(db)).toMatchObject({ processed: 0, haikuCalls: 1, lastError: { ...lastError, message: text } });
    }
    db.exec('DROP TRIGGER broken');
    db.exec('CREATE TABLE IF NOT EXISTS vec_int8_scale (table_name TEXT PRIMARY KEY, scale REAL)');
    db.exec(`INSERT OR REPLACE INTO vec_int8_scale VALUES ('vec_facts', -1)`); // the search fails before anybody is asked
    expect(await consolidateAllPending(db)).toMatchObject({ processed: 0, haikuCalls: 0, lastError });
    expect(db.prepare('SELECT SUM(consolidation_attempts) FROM facts').pluck().get()).toBe(0);
  }, { runs: 12 });

  /** Facts that say the same: at the end one is left, with the count of all of them. */
  const same = (at: string, count: number) => ({ fact: 'The API is served at v1', near: vecAt(0), at, count });
  it.each<[string, Array<ReturnType<typeof same>>, number]>([
    ['another process stores one that is dated earlier', [same(day(-5), 100)], 0],
    ['the worker dies', [], 1],
  ])('none is missed and none is merged twice when %s: every order of their steps', async (_name, arriving, crashes) => {
    for (const fact of [same(day(1), 1), same(day(2), 10)]) addFact(db, fact);
    const ends: Buffer[] = [];
    await explore({
      db: db.serialize(), crashes,
      processes: [
        { pid: 1, run: () => consolidateAllPending(sharedDb()) },
        ...arriving.map((fact, i) => ({ pid: 2 + i, run: (shared = sharedDb()) => shared.transaction(() => addFact(shared, fact)).immediate() })),
      ],
      atEnd: ({ db: look }) => { ends.push(look((state) => state.serialize())); },
    });
    expect(ends.length).toBeGreaterThan(1);
    for (const state of ends) {
      const left = new Database(state);
      sqliteVec.load(left);
      await consolidateAllPending(left);
      expect(getActiveFacts(left).map((f) => f.consolidated_count)).toEqual([11 + arriving.reduce((n, f) => n + f.count, 0)]);
      expect(pendingFacts(left, 1)).toEqual([]);
      left.close();
    }
  });
});

describe('what a fact is compared with', () => {
  const vectors = fc.constantFrom('of the model in use', 'of another model', 'missing');
  forAll('the same fact in the other language, by vectors of the model in use', [fc.boolean(), fc.boolean(), vectors], async (koreanFirst, translated, has) => {
    db = emptyDb();
    const korean = addFact(db, { fact: '배포는 금요일에 한다', at: day(koreanFirst ? 0 : 2) });
    const english = addFact(db, { fact: 'Releases go out on Fridays', kr: translated ? '배포는 금요일에 한다' : null, at: day(1) });
    if (!koreanFirst) db.exec(`UPDATE facts SET rowid = 9 WHERE id = '${korean}'`);
    const last = koreanFirst ? english : korean;
    const own = db.prepare('SELECT embedding, embedding_version, updated_at FROM facts');
    const vectorsNow = () => [own.all(), factLayer(db).vec_facts, factLayer(db).vec_facts_kr];
    const before = vectorsNow();
    const renews = has !== 'of the model in use';
    if (renews) {
      db.prepare('UPDATE facts SET embedding = ?, embedding_version = embedding_version - ? WHERE id = ?')
        .run(...(has === 'missing' ? [null, 0] : [Buffer.from(new Float32Array(vecAt(0)).buffer), 1]), last);
      for (const table of translated && koreanFirst ? ['vec_facts', 'vec_facts_kr'] : ['vec_facts']) putVector(db, table, last, vecAt(0));
    }
    model.asked.length = 0;
    during.embedding = () => { throw new Error('no model'); };
    const { processed, lastError } = await consolidateAllPending(db);
    expect([processed, lastError?.factId, lastError?.held]).toEqual(renews ? [1, last, true] : [2, undefined, undefined]);
    during.embedding = undefined;
    await consolidateAllPending(db);
    expect(model.asked).toHaveLength(translated ? 2 - Number(renews) : 0);
    expect(vectorsNow()).toEqual(before);
  }, { runs: 40 });

  it('says when a search ended with neighbours possibly unread, and goes on', async () => {
    const near = vecAt(0);
    addFact(db, { fact: 'The API is served at v1', near });
    db.transaction(() => { for (let i = 0; i < 4200; i++) putVector(db, 'vec_facts', `gone-${i}`, near); })(); // vectors of facts that are not there any more
    expect(await consolidateAllPending(db)).toMatchObject({ processed: 1, cappedSearches: 1, lastError: null });
  });

  forAll('facts.content_at is tried for again after another process held the lock', [fc.integer({ min: 2, max: 6 }), fc.boolean()], async (facts, locked) => {
    const { dbFile } = machine();
    db = initDatabase();
    for (let i = 0; i < facts; i++) addFact(db, { fact: `fact ${i}`, at: day(i), near: 'shared' });
    db.pragma('busy_timeout = 0');
    const other = new Database(dbFile);
    if (locked) other.exec('BEGIN IMMEDIATE');
    model.answer = () => {
      if (other.inTransaction) other.exec('COMMIT');
      return { relation: 'INDEPENDENT' };
    };
    expect(columnsOf(db, 'facts')).not.toContain('content_at');
    expect(await consolidateAllPending(db)).toMatchObject({ processed: facts, withoutContentTime: Number(locked), lastError: null });
    expect(columnsOf(db, 'facts')).toContain('content_at');
    other.close();
    db.close();
  }, { runs: 10 });
});

describe('where the first run on a database of an older version begins', () => {
  const stored = fc.array(fc.record({ d: fc.nat(6), active: fc.boolean() }), { maxLength: 8 });
  const at = `"createdAt":"${day(3)}"`;
  const broken = [
    '', 'null', '[]', '7', '{}', day(3), '{"createdAt":"2026-03-', '{"id":"a"}', '{"createdAt":"some day","id":"a"}', `{${at},"id":7}`, `\uFEFF{${at},"id":""}`,
  ];
  const unusable = fc.oneof(fc.constantFrom('a folder', ...broken), fc.string().filter((text) => !text.includes('createdAt')));
  /** What that version left, and how it is started. */
  const position = fc.oneof(fc.record({ d: fc.nat(7), last: fc.nat(8) }), unusable, fc.constant(null));
  const time = fc.option(fc.nat(7));
  forAll('at the first fact that had still to be compared, or at the first of all, saying why', [stored, position, time], (facts, found, since) => {
    const file = path.join(machine().index, 'fact-consolidate-cursor.txt');
    fs.mkdirSync(found === 'a folder' ? file : path.dirname(file), { recursive: true });
    db = emptyDb();
    const ids = facts.map(({ d }, i) => addFact(db, { fact: `fact ${i}`, at: day(d) }));
    for (const [i, { active }] of facts.entries()) if (!active) db.prepare('UPDATE facts SET is_active = 0 WHERE id = ?').run(ids[i]);
    const cursor = typeof found === 'object' && found ? { createdAt: day(found.d), id: ids[found.last] ?? '' } : null;
    if (found !== null && found !== 'a folder') fs.writeFileSync(file, cursor ? JSON.stringify(cursor) : found as string);
    vi.stubEnv('LAST_CONSOLIDATED_AT', since === null ? undefined : day(since));
    expect(adoptOldPosition(db)).toEqual(found === null || cursor ? null : expect.stringMatching(/./));

    const { createdAt, id } = cursor ?? { createdAt: since === null ? '' : day(since), id: '' };
    const first = facts.findIndex(({ d, active }, i) => active && (day(d) > createdAt || (day(d) === createdAt && ids[i] > id)));
    expect(pendingFacts(db, ALL)).toEqual(first < 0 ? [] : ids.filter((_, i) => i >= first && facts[i].active));
    // Only once: from then on the position is the database's own.
    if (ids.length === 0) return;
    moveConsolidationTo(db, ids.at(-1)!);
    expect([adoptOldPosition(db), pendingFacts(db, ALL)]).toEqual([null, []]);
  }, { runs: 300 });
});
