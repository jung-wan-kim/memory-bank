import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.mock('../src/llm.js', async (real) => ({ ...(await real<object>()), callHaiku: (await import('./kit/llm.js')).callHaiku }));
vi.mock('node:crypto', async () => (await import('./kit/interleave.js')).cryptoModule);
vi.mock('crypto', async () => (await import('./kit/interleave.js')).cryptoModule);
import Database from 'better-sqlite3';
import { initDatabase } from '../src/db.js';
import { CONSOLIDATION_SYSTEM_PROMPT } from '../src/consolidator.js';
import { deactivateFact } from '../src/fact-db.js';
import { searchFactsFiltered } from '../src/fact-search.js';
import { EXTRACTION_SYSTEM_PROMPT, saveExtractedFacts } from '../src/fact-extractor.js';
import { EmptyLlmResponseError, LlmRefusalError } from '../src/llm-error-class.js';
import { backfillOntology } from '../src/ontology-backfill.js';
import { formatOntologyBrowse } from '../src/ontology-browse.js';
import { BATCH_CLASSIFY_SYSTEM_PROMPT, backfillClassifyBatch, classifyAndLinkFacts, DETECT_RELATION_SYSTEM_PROMPT } from '../src/ontology-classifier.js';
import {
  classifyFact, createCategory, createDomain, createRelation, getRelatedFacts, listDomains, ontologyNameKey, RelationRefusedError,
  upsertCategoryEmbedding,
} from '../src/ontology-db.js';
import { oweRelations, owedRelations, settleRelations } from '../src/ontology-relations.js';
import { askInParts, matchReply } from '../src/ontology-reply.js';
import { WORKER_PROMPT_PREFIXES } from '../src/paths.js';
import type { OntologyCategory, RelationType } from '../src/types.js';
import { distanceTo } from '../src/vectors.js';
import { during, placed, vectorOf } from './kit/embeddings.js';
import { explore, sharedDb } from './kit/interleave.js';
import { model } from './kit/llm.js';
import { forAll } from './kit/property.js';
import { addFact, addTurn, day, vecAt } from './kit/rows.js';
import { emptyDb, machine } from './kit/world.js';

type Of<A> = A extends fc.Arbitrary<infer T> ? T : never;
const listCategories = (db: Database.Database): OntologyCategory[] => db.prepare('SELECT * FROM ontology_categories').all() as OntologyCategory[];
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
/** The first `max` characters, without half of one at the end. */
const cut = (text: string, max: number): string => text.slice(0, max).replace(/[\ud800-\udbff]$/, '');
/** Every list of `length` of these values. */
const lists = <T>(values: T[], length: number): T[][] =>
  (length === 0 ? [[]] : lists(values, length - 1).flatMap((list) => values.map((value) => [...list, value])));
const upTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {}); // it says what was left undone
  during.embedding = undefined;
  placed.clear();
  model.asked.length = 0;
  model.answer = () => { throw new Error('nobody should be asked'); };
});

/** A database that a version up to 1.7 uses too: it brings back the index of all the active facts, which no statement may read. */
function usedByOldVersions(): Database.Database {
  const db = emptyDb();
  db.exec('CREATE INDEX IF NOT EXISTS idx_facts_active ON facts(is_active)');
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const plan = /^\s*(SELECT|WITH|UPDATE)\b/.test(sql) ? prepare(`EXPLAIN QUERY PLAN ${sql.replace(/:\w+|\?/g, '1')}`).all() : [];
    expect(JSON.stringify(plan), sql).not.toMatch(/idx_facts_active\b/);
    return prepare(sql);
  }) as typeof db.prepare;
  return db;
}

describe('the name of a category', () => {
  const WORDS = { API: 'api', Design: 'design', C: 'c', 'C++': 'c++', 'C#': 'c#', '&': 'and', État: 'état', 인증: '인증', Unit: 'unit', '2FA': '2fa' };
  const name = fc.array(fc.constantFrom(...Object.keys(WORDS) as Array<keyof typeof WORDS>), { minLength: 1, maxLength: 3 });
  const respelled: Array<(text: string) => string> = [
    (s) => s.toUpperCase(), (s) => s.toLowerCase(), (s) => s.replace(/ /g, ' - '), (s) => s.replace(/ /g, '\n\t'), (s) => `"${s}".`,
    (s) => s.replace(/&/g, 'and'), (s) => s.replace(/(?<=[\w가-힣]) (?=[\w가-힣])/g, ''), (s) => s.normalize('NFD'),
    (s) => s.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)), // the wide forms
  ];
  forAll('has one key however it is written, and another name has another', [name, name, fc.constantFrom(...respelled)], (a, b, respell) => {
    const plain = (words: typeof a): string => words.map((w) => WORDS[w]).join('');
    const key = ontologyNameKey(a.join(' '));
    expect(ontologyNameKey(respell(a.join(' ')))).toBe(key);
    expect(ontologyNameKey(key)).toBe(key);
    expect(key === ontologyNameKey(b.join(' '))).toBe(plain(a) === plain(b));
  }, { runs: 400 });
  forAll('has a key at all', [fc.oneof(fc.string(), fc.stringMatching(/^[-+&#.~ ]{1,6}$/))], (text) => {
    expect(ontologyNameKey(text) === '').toBe(oneLine(text.normalize('NFKC')) === '');
  });

  it('is there once when two processes make it, and so is a relation; no two facts supersede each other (every order of their steps)', async () => {
    const seed = emptyDb();
    const [a, b] = ['a', 'b'].map((fact) => addFact(seed, { fact }));
    const work = (domain: string, category: string, later: string, earlier: string) => () => {
      const db = sharedDb();
      const made = [createCategory(db, createDomain(db, domain).id, category).id, createRelation(db, a, 'SUPPORTS', b).id];
      try {
        return [...made, createRelation(db, later, 'SUPERSEDES', earlier).source_fact_id];
      } catch (error) {
        return [...made, (error as RelationRefusedError).reason];
      }
    };
    const { ends } = await explore({
      db: seed.serialize(),
      processes: [{ pid: 11, run: work('Web Apps', 'State & Data', a, b) }, { pid: 12, run: work('web-apps', 'STATE AND DATA', b, a) }],
      atEnd: ({ done, db }) => {
        const [one, other] = [done.get(11), done.get(12)] as string[][];
        expect(one.slice(0, 2)).toEqual(other.slice(0, 2));
        expect([[a, 'supersedes-cycle'], ['supersedes-cycle', b]]).toContainEqual([one[2], other[2]]);
        const rows = (table: string) => db((state) => state.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get());
        expect(['ontology_domains', 'ontology_categories', 'ontology_relations'].map(rows)).toEqual([1, 1, 2]);
      },
    });
    expect(ends).toBeGreaterThan(1);
  });

  it('relations: none is there twice or of a fact to itself, and SUPERSEDES never goes in a circle (every graph of four facts and every next relation)', () => {
    const db = emptyDb();
    const ids = ['a', 'b', 'c', 'd'].map((fact) => addFact(db, { fact }));
    const reaches = (relations: string[][], from: string, to: string): boolean =>
      relations.some(([later, earlier]) => later === from && (earlier === to || reaches(relations, earlier, to)));
    const insert = db.prepare(`INSERT INTO ontology_relations VALUES (?, ?, 'SUPERSEDES', ?, NULL, '')`);
    const known = new Map<string, string[][]>([['', []]]);
    for (const relations of known.values()) for (const [from, to] of lists(ids, 2)) {
      db.exec('BEGIN');
      for (const [i, pair] of relations.entries()) insert.run(`r${i}`, ...pair);
      const write = () => createRelation(db, from, 'SUPERSEDES', to);
      const impossible = from === to || reaches(relations, to, from);
      if (impossible) expect(write).toThrow(RelationRefusedError);
      else expect(write()).toMatchObject({ id: write().id, source_fact_id: from, target_fact_id: to });
      const after = db.prepare('SELECT source_fact_id, target_fact_id FROM ontology_relations ORDER BY 1, 2').raw().all() as string[][];
      expect(after).toHaveLength(new Set([...relations, ...(impossible ? [] : [[from, to]])].map(String)).size);
      known.set(String(after), after);
      db.exec('ROLLBACK');
    }
    expect(known.size, 'the graphs of four points without a circle').toBe(543);
    expect(() => createRelation(db, ids[0], 'SUPPORTS', ids[0])).toThrow(RelationRefusedError);
    expect(() => createRelation(db, ids[0], 'RELATED' as RelationType, ids[1])).toThrow(/CHECK/);
    expect(() => createRelation(db, ids[0], 'SUPPORTS', 'nobody')).toThrow(/FOREIGN KEY/);
  });
});

describe('a reply about several facts', () => {
  const numbers = [undefined, 0, 1, 2, 3, '1', '2', '02', 1.5, -1, 'x'];
  it('gives each fact its own item or none at all: every reply about up to three facts, with up to four items', () => {
    const replies = upTo(5).flatMap((length) => lists(length === 4 ? numbers.slice(0, 6) : numbers, length));
    for (const indexes of replies) for (const count of [1, 2, 3]) for (const unnamed of [-1, 0]) {
      const reply = indexes.map((index, i) => ({ index, domain: 'D', category: i === unnamed ? ' ' : `${i}` }));
      const at = indexes.map((index) => (typeof index === 'string' && /^\d+$/.test(index) ? Number(index) : index));
      const usable = (i: number) => (i === unnamed ? undefined : reply[i]);
      const first = [0, 1].find((start) => reply.length === count && upTo(count).every((i) => at.includes(start + i)));
      let expected: unknown = reply.some((_, i) => usable(i)) ? null : upTo(count).map(() => undefined);
      if (count === 1) expected = [reply.length === 1 ? usable(0) : undefined];
      else if (first !== undefined) expected = upTo(count).map((i) => usable(at.indexOf(first + i)));
      expect(matchReply(reply, count)).toEqual(expected);
    }
    expect(matchReply([null, 7, 'text', { index: 0 }], 4)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('is asked for again in parts, n + 3 calls at most, and not at all after a failure: every way up to five facts can be answered', async () => {
    let ways = 0;
    const answers = ['good', 'numbered wrong', 'empty', 'refused', 'unreachable'] as const;
    for (const n of [1, 2, 3, 4, 5]) {
      const pending: Array<Array<(typeof answers)[number]>> = [[]];
      for (let said = pending.pop(); said; said = pending.pop()) {
        const calls: number[][] = [];
        const given: Array<[number, unknown]> = [];
        const ended = await askInParts(upTo(n), async (part) => {
          const how = said![calls.push(part) - 1];
          if (how === 'refused' || how === 'unreachable') return how;
          if (how === undefined) pending.push(...answers.map((next) => [...said!, next])); // go on from here with each there is
          if (how === undefined) return 'unreachable';
          return how === 'empty' ? [] : part.map((fact, i) => ({ index: how === 'good' ? i : 7, domain: 'D', category: `${fact}` }));
        }, (fact, answer) => { given.push([fact, answer]); });
        if (said.length < calls.length) continue;
        ways++;
        expect(calls.length).toBeLessThanOrEqual(n + 3);
        expect(said.indexOf('unreachable')).toBe(ended ? -1 : said.length - 1);
        expect(new Set(given.map(([fact]) => fact)).size).toBe(ended ? n : given.length);
        for (const [fact, answer] of given) {
          const last = calls.map((part) => part.includes(fact)).lastIndexOf(true);
          if (said[last] === 'refused') expect([answer, calls[last]]).toEqual(['refused', [fact]]);
          else expect((answer as { category: string } | undefined)?.category).toBe(said[last] === 'empty' ? undefined : `${fact}`);
        }
      }
    }
    expect(ways).toBeGreaterThan(9000);
  });
});

/** A category the way any version or another program may have left it: `key` is the one it stored, `off` its facts that are switched off. */
interface Left { name: string; description?: string | null; key?: string | null; facts?: number; off?: number; text?: string }
interface LeftDomain { name: string; description?: string | null; categories: Left[] }
/** Writes them down, each older than the next. The i-th category is the i-th nearest to a fact at `vecAt(0)`; its facts are `c<i>f<n>`. */
function leave(db: Database.Database, domains: LeftDomain[], near = true): Array<Left & { id: string; domain: string; domain_id: string }> {
  model.asked.length = 0;
  createCategory(db, createDomain(db, 'first').id, 'first'); // adds the column of the keys
  db.exec('DELETE FROM ontology_categories; DELETE FROM ontology_domains');
  const [addDomain, addCategory, add] = [
    'INSERT INTO ontology_domains (id, name, description, created_at) VALUES (?, ?, ?, ?)',
    'INSERT INTO ontology_categories (id, domain_id, name, description, created_at, name_key) VALUES (?, ?, ?, ?, ?, ?)',
    `INSERT INTO facts (id, ontology_category_id, fact, category, scope_type, created_at, updated_at, is_active, consolidated_count)
     VALUES (?, ?, ?, 'decision', 'global', '2026-01-01', '', ?, ?)`,
  ].map((sql) => db.prepare(sql));
  domains.forEach(({ name, description }, d) => addDomain.run(`d${d}`, name, description, day(d)));
  const all = domains.flatMap(({ name, categories }, d) => categories.map((category) => ({ ...category, domain: name, domain_id: `d${d}` })));
  return all.map((category, i) => {
    const { domain_id, name, description, key, facts = 0, off = 0, text = '' } = category;
    addCategory.run(`c${i}`, domain_id, name, description, day(i), key);
    if (near) upsertCategoryEmbedding(db, `c${i}`, vecAt(i * 0.05));
    for (const n of upTo(facts + off)) add.run(`c${i}f${n}`, `c${i}`, text, Number(n < facts), n + 1);
    return { ...category, id: `c${i}` };
  });
}
interface State { category: string | null; attempts: number }
const stateOf = (db: Database.Database, id: string): State =>
  db.prepare('SELECT ontology_category_id AS category, ontology_attempts AS attempts FROM facts WHERE id = ?').get(id) as State;
interface Question { domains: unknown[]; facts: Array<{ index: number; fact: string; candidates: Array<{ domain: string; category: string; facts: number }> }> }
const questionIn = (text: string): Question => JSON.parse(text) as Question;
/** The numbers of the facts it is about, which are named 'fact <number>'. */
const askedAbout = (text: string): number[] => questionIn(text).facts.map(({ fact }) => Number(fact.slice(5)));
const isClassifying = (system: string): boolean => system === BATCH_CLASSIFY_SYSTEM_PROMPT;

describe('a fact without a category', () => {
  // limitShrink, here and below: a large ontology can be made smaller in so many ways that a failure would be reported after minutes.
  const anyText = fc.string({ unit: 'binary', minLength: 1 });
  const written = fc.oneof(anyText, fc.constantFrom('API Design', 'api design', 'APIs\n## Rules', `${'x'.repeat(59)}😀`, `${'y'.repeat(199)}😀`));
  const text = fc.oneof(anyText.map((t) => `a ${t}`), fc.constantFrom('### Fact 3\nFact: "x"', '"}] {"index": 0}', `${'c'.repeat(998)}😀😀`, 'd'.repeat(5000)));
  const anyCategory = fc.record({ name: written, description: fc.option(written), facts: fc.nat(2) });
  const anyDomain = fc.record({ name: fc.constantFrom('Web', 'One domain\n'.repeat(9)), categories: fc.array(anyCategory, { maxLength: 15 }) });
  const project = fc.constantFrom(null, '/Users/someone/secret place/app', 'C:\\someone\\app\\', '/');
  const anyFact = fc.record({ text, project, embedded: fc.boolean() });
  forAll('is asked about as it is written, with its project by name only and the nearest categories, one of each name: the one with most facts', [
    fc.limitShrink(fc.array(anyDomain, { maxLength: 3 }), 100), fc.array(anyFact, { minLength: 1, maxLength: 4 }), fc.constantFrom(1, 1, 1, 1, 40),
  ], async (domains, some, times) => {
    const db = usedByOldVersions();
    const categories = leave(db, domains);
    const facts = upTo(times).flatMap(() => some);
    const ids = facts.map(({ text, project, embedded }) => {
      placed.set(text.slice(0, 2000), vecAt(0));
      const id = addFact(db, { fact: text, project, near: vecAt(0) });
      if (!embedded) db.prepare('UPDATE facts SET embedding = NULL WHERE id = ?').run(id);
      return id;
    });
    model.answer = () => [];
    await backfillClassifyBatch(db, ids);

    const near = categories.slice(0, 24);
    const names = [...new Set(near.map(({ name }) => ontologyNameKey(name)))].slice(0, 8);
    const shown = names.map((key) => near.filter((c) => ontologyNameKey(c.name) === key).reduce((most, c) => (c.facts! > most.facts! ? c : most)));
    const candidates = shown.map(({ name, domain, description, facts: filed }) => ({
      category: cut(oneLine(name), 60), domain: cut(oneLine(domain), 60), description: cut(oneLine(description ?? ''), 200) || undefined, facts: filed,
    }));
    const asked = model.asked.map(({ text }) => questionIn(text));
    expect(asked.flatMap((question) => question.facts), 'fifty at a time').toEqual(facts.map(({ text, project }, i) => ({
      index: i % 50, fact: text.length > 1000 ? `${cut(text, 999)}…` : text, fact_category: 'decision',
      project: project && project !== '/' ? 'app' : undefined, candidates,
    })));
    expect(model.asked.map(({ text }) => text).join()).not.toMatch(/someone|\n/);
    expect(asked[0].domains).toHaveLength(domains.length);
    vi.stubEnv('MEMORY_BANK_ONTOLOGY_DET_GATE', '0.9'); // no need to ask when the nearest one is this near
    const { deterministic } = await backfillClassifyBatch(db, ids);
    vi.unstubAllEnvs();
    expect(deterministic).toBe(categories.length > 0 ? ids.length : 0);
  }, { runs: 120 });

  const NAMES = ['API Design', 'api-design', 'APIs design', 'Unit Tests', 'unit test', 'R & D', 'R and D', `${'x'.repeat(59)}😀y`, 'C', 'C#'];
  const DOMAINS = ['Web', 'web', 'Data & AI', 'data and ai'];
  const useless = fc.constantFrom<unknown>('', ' \n', '...', 'domain name', 'existing or new', 'a|b', 'bell\u0007', 42, null, ['API']);
  const mostly = (names: string[]) => fc.oneof({ weight: 9, arbitrary: fc.constantFrom<unknown>(...names) }, { weight: 1, arbitrary: useless });
  const left = fc.record({ name: fc.constantFrom(...NAMES), key: fc.constantFrom(null, 'theirs'), facts: fc.nat(1) });
  const leftDomain = fc.record({ name: fc.constantFrom(...DOMAINS), categories: fc.array(left, { maxLength: 3 }) });
  const anyAnswer = fc.record({
    domain: mostly(DOMAINS), category: mostly(NAMES), is_new_category: fc.constantFrom<unknown>(true, false, undefined),
    category_description: fc.constantFrom<unknown>(undefined, 'About\nit', 7, 'z'.repeat(300)),
  });
  /** The words of a name without "and", in any order and number. */
  const alike = (name: string): string =>
    name.toLowerCase().split(/\W+/).filter((word) => word !== '' && word !== 'and').map((word) => word.replace(/(?<=...)s$/, '')).sort().join();

  forAll('is filed where it was said to belong, under the oldest category of that name, and one is made only when there is none', [
    fc.uniqueArray(leftDomain, { selector: (d) => d.name }), fc.array(anyAnswer, { minLength: 1, maxLength: 5 }), fc.nat(1), fc.boolean(), fc.nat(4),
  ], async (there, answers, first, asText, turn) => {
    const db = emptyDb();
    const known = leave(db, there);
    const domains = there.map(({ name }, d) => ({ id: `d${d}`, name }));
    const ids = answers.map((_, i) => addFact(db, { fact: `fact ${i}`, near: vecAt(0) }));
    const items = answers.map((answer, i) => ({ ...answer, index: asText ? `${i + first}` : i + first }));
    model.answer = () => [...items.slice(turn), ...items.slice(0, turn)];
    const counts = await backfillClassifyBatch(db, ids);
    const shown = questionIn(model.asked[0].text).facts[0].candidates
      .map(({ category, domain, facts }) => known.find((c) => cut(c.name, 60) === category && c.domain === domain && c.facts === facts)!);

    for (const [i, { domain, category, is_new_category: isNew, category_description: about }] of answers.entries()) {
      const { category: id, attempts } = stateOf(db, ids[i]);
      const usable = DOMAINS.includes(domain as string) && NAMES.includes(category as string);
      expect([id !== null, attempts]).toEqual([usable, Number(!usable)]);
      if (!usable) continue;
      const name = cut(category as string, 60);
      const home = domains.find((d) => ontologyNameKey(d.name) === ontologyNameKey(domain as string));
      const same = known.filter((c) => ontologyNameKey(c.name) === ontologyNameKey(name));
      const meant = isNew === false ? shown.filter((c) => alike(cut(c.name, 60)) === alike(name)) : [];
      const found = same.find((c) => c.domain_id === home?.id) ?? same[0] ?? (meant.length === 1 ? meant[0] : undefined);
      if (found) {
        expect(id).toBe(found.id);
        continue;
      }
      const description = typeof about === 'string' ? cut(oneLine(about), 200) : null;
      const made = listCategories(db).find((c) => c.id === id)!;
      const domain_id = home?.id ?? listDomains(db).find((d) => d.name === domain)!.id;
      expect(made, 'with the key older versions look it up by').toMatchObject({ name, description, domain_id, name_key: ontologyNameKey(name) });
      expect(distanceTo(db, 'vec_categories', made.id, vectorOf(description ? `${name}: ${description}` : name))).toBeLessThan(0.05);
      known.push({ ...made, domain: domain as string });
      if (!home) domains.push({ id: made.domain_id, name: domain as string });
    }
    expect([listCategories(db).length, listDomains(db).length], 'and nothing else').toEqual([known.length, domains.length]);
    const failed = ids.filter((id) => stateOf(db, id).attempts > 0).length;
    expect(counts).toEqual({ classified: ids.length - failed, failed, deterministic: 0, fallback: 0, transient: 0 });
  }, { runs: 300 });

  const fate = fc.constantFrom('filed', 'left out', 'refused', 'filed by another', 'switched off', 'has a category');
  const run = fc.constantFrom('answers', 'answers', 'answers', 'is down', 'has no credit', 'says nothing', 'talks');
  const status = (code: number): Error => Object.assign(new Error('x'), { status: code });
  const down: Record<string, Error> = { 'is down': status(503), 'has no credit': status(400), 'says nothing': new EmptyLlmResponseError() };
  const waiting = fc.array(fc.record({ fate, attempts: fc.nat(3), changes: fc.boolean() }), { minLength: 1, maxLength: 6 });
  forAll('has only an answer about its sentence that is no use counted against it, and after the third it goes to General/Misc', [
    waiting, fc.array(run, { minLength: 1, maxLength: 4 }), fc.integer({ min: 2, max: 4 }),
  ], async (facts, runs, batchSize) => {
    const db = emptyDb();
    const there = createCategory(db, createDomain(db, 'Web').id, 'There').id;
    const ids = facts.map(({ fate: what, attempts }, i) => {
      const id = addFact(db, { fact: `fact ${i}`, near: vecAt(0) });
      db.prepare('UPDATE facts SET ontology_attempts = ? WHERE id = ?').run(attempts, id);
      if (what === 'has a category') classifyFact(db, id, there);
      if (what === 'switched off') deactivateFact(db, id);
      return id;
    });
    const expected = facts.map((f): State => ({ category: f.fate === 'has a category' ? 'There' : null, attempts: f.attempts }));
    /** Those that get another sentence while the model is asked about this one. */
    const changing = new Set(upTo(facts.length).filter((i) => facts[i].changes));
    for (const how of runs) {
      model.asked.length = 0;
      model.answer = (text) => {
        if (down[how]) throw down[how];
        if (how === 'talks') return 'I would rather not say.';
        const about = askedAbout(text);
        if (about.some((i) => facts[i].fate === 'refused')) throw new LlmRefusalError('no');
        for (const i of about) if (facts[i].fate === 'filed by another') classifyFact(db, ids[i], there);
        for (const i of about) if (facts[i].changes) db.prepare('UPDATE facts SET fact = ? WHERE id = ?').run(`FACT ${i}`, ids[i]);
        return about.map((i, index) => ({ index, domain: 'Web', category: facts[i].fate === 'filed' ? 'There' : '' }));
      };
      const open = expected.filter((state, i) => facts[i].fate !== 'switched off' && state.category === null && state.attempts < 3);
      expected.forEach((state, i) => { if (facts[i].fate !== 'switched off' && state.attempts === 3) state.category ??= 'Misc'; });
      const totals = { llm: 0, deterministic: 0, fallback: 0, failed: 0, transient: 0 };
      for (const state of open) {
        const i = expected.indexOf(state);
        const what = how === 'answers' ? facts[i].fate : how;
        const again = down[how] || (!['talks', 'refused'].includes(what) && changing.delete(i));
        if (what === 'filed by another' || (what === 'filed' && !again)) state.category = 'There';
        else if (!again && ++state.attempts === 3) state.category = 'Misc';
        const kind = what === 'filed' ? 'llm' : state.category === 'Misc' ? 'fallback' : 'failed';
        totals[again ? 'transient' : kind]++;
      }
      const lines: string[] = [];
      await backfillOntology(db, (line) => lines.push(line), { max: 200, concurrency: 1, batchSize, relations: false });
      expect(lines.at(-1)).toContain(`(${Object.entries(totals).map(([kind, n]) => `${kind} ${n}`).join(', ')})`);
      const name = new Map<string | null, string>(listCategories(db).map((c) => [c.id, c.name]));
      expect(ids.map((id) => stateOf(db, id)).map(({ category, attempts }) => ({ category: name.get(category) ?? null, attempts }))).toEqual(expected);
    }
  }, { runs: 200 });

  /** What becomes of a fact that has no vector and two that have one: with no categories, all of them in the index, and one that is not. */
  const [FILED, LEFT, COUNTED, THROWN] = ['filed filed filed', 'left left left', 'counted filed filed', 'left left left, thrown'];
  const TROUBLE: Record<string, [none: string, indexed: string, unindexed: string]> = {
    'no trouble': [FILED, FILED, FILED],
    'the embedding model is down': [FILED, 'left filed filed', LEFT],
    'its text cannot be embedded': [FILED, COUNTED, COUNTED],
    'its text is embedded the second time': [FILED, FILED, FILED],
    'the index is gone': [THROWN, THROWN, THROWN],
    'the index takes nothing': [THROWN, THROWN, THROWN],
    'another process writes for long': [LEFT, LEFT, LEFT],
  };
  it('has nothing else counted against it, and its neighbour is judged whatever became of it: every trouble, with and without categories', async () => {
    for (const [trouble, outcomes] of Object.entries(TROUBLE)) for (const [there, outcome] of outcomes.entries()) {
      const { dbFile } = machine();
      const db = initDatabase();
      const other = new Database(dbFile);
      db.pragma('busy_timeout = 0');
      const ids = upTo(3).map((i) => addFact(db, { fact: `fact ${i}`, near: vecAt(i === 0 ? 1.5 : 0) }));
      db.prepare('UPDATE facts SET embedding = NULL WHERE id = ?').run(ids[0]);
      if (there > 0) leave(db, [{ name: 'Web', categories: [{ name: 'There' }, { name: 'Other' }] }]);
      if (there > 1) db.exec(`DELETE FROM vec_categories WHERE id = 'c1'`);
      if (trouble.startsWith('the index')) db.exec('CREATE TABLE held AS SELECT id, NULL AS embedding FROM vec_categories; DROP TABLE vec_categories');
      if (trouble === 'the index takes nothing') {
        db.exec(`ALTER TABLE held RENAME TO vec_categories;
          CREATE TRIGGER broken BEFORE INSERT ON vec_categories BEGIN SELECT RAISE(ABORT, 'malformed'); END`);
      }
      let tried = 0;
      during.embedding = (text) => {
        const its = text === 'fact 0' && (trouble.includes('cannot') || (trouble.includes('second') && tried++ === 0));
        if (its || trouble.includes('is down')) throw new Error('no vector');
      };
      model.asked.length = 0;
      model.answer = (text, system) => {
        if (other.inTransaction) other.exec('COMMIT');
        if (!isClassifying(system)) return { has_relation: true, relation_type: 'SUPPORTS' };
        if (trouble.startsWith('another')) other.exec('BEGIN IMMEDIATE');
        return askedAbout(text).map((_, i) => ({ index: i, domain: 'Web', category: 'There' }));
      };
      const thrown = await classifyAndLinkFacts(db, ids.map((factId) => ({ factId }))).then(() => '', () => ', thrown');
      const became = ids.map((id) => stateOf(db, id)).map(({ category, attempts }) => (category ? 'filed' : attempts > 0 ? 'counted' : 'left'));
      expect(`${trouble}, ${there}: ${became.join(' ')}${thrown}`).toBe(`${trouble}, ${there}: ${outcome}`);
      expect(db.prepare('SELECT COUNT(*) FROM ontology_relations').pluck().get()).toBe(1);
      other.close();
      db.close();
    }
  }, 60_000);

  it('is asked about when the index holds the categories there are, whatever was in it: every index of three categories and one that is gone', async () => {
    for (const there of lists([true, false], 3)) for (const indexed of lists([true, false], 4)) {
      const db = emptyDb();
      const all = leave(db, [{ name: 'Web', categories: ['A', 'B', 'C', 'gone'].map((name) => ({ name })) }]).map(({ id }) => id);
      const keep = (table: string, which: boolean[]) => all.forEach((id, i) => which[i] || db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id));
      keep('ontology_categories', there);
      keep('vec_categories', indexed);
      const live = all.filter((_, i) => there[i]);
      const inIndex = () => (db.prepare('SELECT id FROM vec_categories').pluck().all() as string[]).sort();
      model.answer = (text) => {
        expect([inIndex(), questionIn(text).facts[0].candidates.length]).toEqual([live, live.length]);
        return [{ index: 0, domain: 'Web', category: 'New' }];
      };
      const id = addFact(db, { fact: 'fact 0', near: vecAt(0) });
      await backfillClassifyBatch(db, [id]);
      expect(inIndex()).toEqual([...live, stateOf(db, id).category].sort());
    }
  });

  it('is never in a category that is gone, whenever another process merges the empty ones away or this one dies (every order of their steps)', async () => {
    const seed = emptyDb();
    const id = addFact(seed, { fact: 'fact 0', near: vecAt(0) });
    leave(seed, [{ name: 'Web', categories: [{ name: 'Empty' }] }]);
    model.answer = () => [{ index: 0, domain: 'Web', category: 'Empties', is_new_category: false }]; // the one it was shown
    const outcomes = new Set<unknown>();
    await explore({
      db: seed.serialize(), crashes: 1,
      processes: [
        { pid: 11, run: () => backfillClassifyBatch(sharedDb(), [id]).then((counts) => counts.classified) },
        { pid: 12, run: () => sharedDb().exec('DELETE FROM ontology_categories WHERE id NOT IN (SELECT COALESCE(ontology_category_id, 0) FROM facts)') },
      ],
      check: ({ db }) => {
        const stray = 'SELECT ontology_category_id FROM facts EXCEPT SELECT id FROM ontology_categories';
        expect(db((state) => state.prepare(stray).pluck().all())).toBeOneOf([[], [null]]);
      },
      atEnd: ({ done }) => { outcomes.add(done.get(11)); },
    });
    expect(outcomes).toEqual(new Set([1, undefined]));
    seed.prepare(`UPDATE facts SET ontology_category_id = 'gone'`).run(); // an older version could leave that
    await backfillOntology(seed, () => {}, { max: 9, concurrency: 1, batchSize: 9, relations: false });
    expect(listCategories(seed).map((c) => c.id)).toContain(stateOf(seed, id).category);
  });

  const setting = fc.oneof(fc.constantFrom(undefined, '', '0', '007', '1e9', '-5', '12abc', ' 3', '1001', '9'.repeat(30)), fc.nat().map(String), fc.string());
  forAll('is one of a bounded number in a run', [setting, setting, setting, setting, fc.boolean()], async (max, batch, concurrency, relations, asArgument) => {
    vi.resetModules();
    let given: unknown;
    vi.doMock('../dist/worker.js', () => ({ runWorker: (_name: string, work: () => void) => work() }));
    vi.doMock('../dist/ontology-backfill.js', () => ({ backfillOntology: (...args: unknown[]) => { given = args[2]; } }));
    const settings = { ONTOLOGY_MAX: asArgument ? '7' : max, BATCH_SIZE: batch, CONCURRENCY: concurrency, RELATIONS: relations };
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(`BACKFILL_${name}`, value);
    const { argv } = process;
    process.argv = ['node', 'worker', ...(asArgument ? ['--max', max ?? ''] : [])];
    await import('../scripts/backfill-ontology-worker.js');
    process.argv = argv;
    const bounded = (text = '', usual: number, most: number): number => (/^[0-9]+$/.test(text) ? Math.min(Number(text), most) : usual);
    const atOnce = { batchSize: Math.max(1, bounded(batch, 20, 50)), concurrency: Math.max(1, bounded(concurrency, 4, 8)) };
    expect(given).toEqual({ ...atOnce, max: bounded(max, 200, 1000), relations: relations === '1' });
  }, { runs: 60, examples: [['0', '0', '0', '1', true], ['1001', '12abc', '9', '', false]] });

  forAll('waits for the next run when all the calls under way and one more have failed in a row, and not before', [
    fc.array(fc.record({ fails: fc.boolean(), takes: fc.nat(3) }), { minLength: 1, maxLength: 24 }), fc.integer({ min: 1, max: 8 }),
  ], async (calls, concurrency) => {
    const db = emptyDb();
    const ids = calls.map((_, i) => addFact(db, { fact: `fact ${i}`, near: vecAt(0) }));
    model.asked.length = 0;
    const tooMany = Math.max(3, concurrency + 1);
    let [failedInARow, most, underWay] = [0, 0, 0];
    model.answer = async () => {
      const { fails, takes } = calls[model.asked.length - 1];
      expect(failedInARow).toBeLessThan(tooMany);
      expect(++underWay).toBeLessThanOrEqual(concurrency);
      for (let i = 0; i <= takes; i++) await new Promise((resolve) => { setImmediate(resolve); });
      underWay--;
      failedInARow = fails ? failedInARow + 1 : 0;
      most = Math.max(most, failedInARow);
      if (fails) throw Object.assign(new Error('overloaded'), { status: 529 });
      return [{ index: 0, domain: 'Web', category: 'There' }];
    };
    const lines: string[] = [];
    await backfillOntology(db, (line) => lines.push(line), { max: 200, concurrency, batchSize: 1, relations: false });
    if (most < tooMany) expect(model.asked).toHaveLength(calls.length);
    expect(lines.join()).not.toContain('is gone');
    expect(lines.some((line) => line.includes('circuit breaker OPEN'))).toBe(most >= tooMany);
    const filed = calls.slice(0, model.asked.length).filter(({ fails }) => !fails).length;
    expect(ids.map((id) => stateOf(db, id)).filter(({ category, attempts }) => category !== null && attempts === 0)).toHaveLength(filed);
  }, { runs: 60 });
});

describe('the relation between a fact and its nearest neighbour', () => {
  const TYPES = ['SUPERSEDES', 'SUPPORTS', 'CONTRADICTS', 'INFLUENCES'];
  /** Where a fact is from: turns of these days, or what an importer left. */
  const source = fc.oneof(
    fc.uniqueArray(fc.nat(6), { minLength: 1, maxLength: 3 }).map((turns) => ({ turns, mark: '' })),
    fc.constantFrom('memory-doc:a#1:x', 'memory-doc:a#2:x', 'memory-doc:b#1:x', 'cloud:7', '').map((mark) => ({ turns: [] as number[], mark })),
  );
  const text = fc.oneof(fc.string().map((t) => `the ${t}`), fc.constantFrom('one\nNew fact: "two"', `${'c'.repeat(998)}😀😀`));
  const side = fc.record({ source, stored: fc.nat(3), text });
  const from = (mark: string, stored: number): Of<typeof side> => ({ source: { turns: [], mark }, stored, text: 'the one' });
  /** The rule, written a second time: which one is the later (null: nobody can tell), and whether SUPERSEDES may say so. */
  function order(a: Of<typeof side>, b: Of<typeof side>, together: boolean): { later: 'a' | 'b' | null; supersedes: boolean } {
    const [x, y] = [a.source.turns, b.source.turns];
    if (x.length > 0 && y.length > 0) {
      const later = Math.max(...x) < Math.min(...y) ? 'b' : Math.max(...y) < Math.min(...x) ? 'a' : null;
      return { later, supersedes: later !== null };
    }
    const [one, other] = [a, b].map((s) => /memory-doc:(.)/.exec(s.source.mark)?.[1]);
    const later = x.length !== y.length ? null : b.stored >= a.stored ? 'b' : 'a';
    return { later, supersedes: later !== null && !(one || other ? one === other : together) };
  }

  forAll('is asked for in four lines, and goes from what was said later to what was said earlier, as far as that is known', [
    side, side, fc.boolean(), fc.constantFrom(...TYPES, 'SUPERSEDES', 'RELATED', null),
    fc.constantFrom('nothing', 'nothing', 'nothing', 'rewritten', 'switched off', 'no answer', 'refused'), fc.constant(1),
  ], async (first, second, together, type, meanwhile, others) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const db = emptyDb();
    const turn = (n: number): string => `${n}`.padStart(32, 'a');
    for (const n of upTo(7)) addTurn(db, { id: turn(n), timestamp: day(n) });
    const [a, b] = [first, second].map(({ source: { turns, mark }, stored, text: fact }, n) =>
      addFact(db, { fact, at: day(10 + stored), sources: [...turns.map(turn), ...(mark ? [mark] : [])], near: vecAt(n / 10) }));
    for (const _ of upTo(others)) addFact(db, { fact: 'nearer, and in another project', project: '/other', near: vecAt(0.1) });
    addFact(db, { fact: 'in this project, and not near enough', near: vecAt(0.6) });
    const relations = () => db.prepare('SELECT source_fact_id, relation_type, target_fact_id FROM ontology_relations').raw().all();
    model.asked.length = 0;
    model.answer = () => {
      vi.advanceTimersByTime(1);
      if (meanwhile === 'no answer' && model.asked.length === 1) throw Object.assign(new Error('no credit'), { status: 400 });
      if (meanwhile === 'refused') throw new LlmRefusalError('no');
      if (meanwhile === 'rewritten') db.prepare(`UPDATE facts SET fact = 'other' WHERE id = ?`).run(a);
      if (meanwhile === 'switched off') deactivateFact(db, a);
      const changed = meanwhile === 'rewritten' && model.asked.length > 1; // what it is asked then is about another sentence
      return { has_relation: type !== null && !changed, relation_type: type, reasoning: 7 };
    };
    const saved = together ? [a, b] : [b];
    oweRelations(db, saved);
    expect(await settleRelations(db, saved, new Set(saved))).toBe(meanwhile === 'no answer' ? 0 : saved.length);
    if (meanwhile === 'no answer') {
      expect([model.asked.length, relations(), owedRelations(db, 9, 0)], 'the one that failed is the last').toEqual([1, [], [...saved].reverse()]);
      expect(owedRelations(db, 9), 'a save may be at work on them').toEqual([]);
      if (together) return; // later nobody knows that they were saved together
      vi.advanceTimersByTime(2 * 3_600_000);
      await backfillOntology(db, () => {}, { max: 9, concurrency: 1, batchSize: 9, relations: false });
    }
    expect(owedRelations(db, 9, 0)).toEqual([]);

    const { later, supersedes } = order(first, second, together);
    const [ofA, ofB] = [first, second].map((s) => oneLine(s.text)).map((s) => (s.length > 1000 ? `${cut(s, 999)}…` : s));
    const question = model.asked.find(({ system }) => !isClassifying(system))!.text.split('\n');
    const said = [question[0].replace('New fact: ', ''), question[1].replace('Existing fact: ', '')].map((s) => JSON.parse(s) as string);
    expect([[ofA, ofB], [ofB, ofA]].slice(later === 'b' ? 1 : 0, later === 'a' ? 1 : 2)).toContainEqual(said);
    expect(question.slice(2)).toEqual(['New fact category: decision', 'Existing fact category: decision']);
    const written = ['nothing', 'no answer'].includes(meanwhile) && TYPES.includes(type!) && (type !== 'SUPERSEDES' || supersedes);
    const wanted = [[a, type, b], [b, type, a]].slice(later === 'b' ? 1 : 0, later === 'a' ? 1 : 2);
    if (written) expect(wanted).toContainEqual(relations()[0]);
    expect(relations()).toHaveLength(Number(written));
  }, { runs: 300, examples: [
    [from('cloud:7', 1), from('cloud:7', 2), false, 'SUPERSEDES', 'nothing', 60], [from('memory-doc:a#1:x', 1), from('cloud:7', 2), true, 'SUPERSEDES', 'nothing', 1],
  ] });

  forAll('is there for every saved fact when the save is over, and the model was asked about twenty at a time', [fc.nat(45), fc.boolean()], async (n, slow) => {
    const db = usedByOldVersions();
    model.asked.length = 0;
    model.answer = async (question, system) => {
      if (slow) for (let i = 0; i < 20; i++) await Promise.resolve();
      if (!isClassifying(system)) return { has_relation: true, relation_type: 'SUPPORTS' };
      return askedAbout(question).map((i, index) => ({ index, domain: 'Web', category: `Topic ${i % 3}` }));
    };
    for (const i of upTo(n)) placed.set(`fact ${i}`, vecAt(Math.PI / 2, 1 + (i >> 1))); // two and two are near each other
    const facts = upTo(n).map((i) => ({ fact: `fact ${i}`, category: 'decision' as const, scope_type: 'project' as const, confidence: 1 }));
    const ids = await saveExtractedFacts(db, facts, '/proj', []);
    const calls = model.asked.filter(({ system }) => isClassifying(system)).map(({ text: question }) => askedAbout(question));
    expect(calls).toEqual(upTo(Math.ceil(n / 20)).map((i) => upTo(n).slice(i * 20, (i + 1) * 20)));
    expect(ids.filter((id) => stateOf(db, id).category === null)).toEqual([]);
    expect(model.asked.length - calls.length, 'and once about each that has a neighbour').toBe(n - (n % 2));
    expect(db.prepare('SELECT COUNT(*) FROM ontology_relations').pluck().get()).toBe(n >> 1);
  }, { runs: 25, examples: [[45, true]] });

  const MOST_FIRST: RelationType[] = ['CONTRADICTS', 'SUPERSEDES', 'SUPPORTS', 'INFLUENCES'];
  const node = fc.record({ project: fc.constantFrom('/tmp/a', '/tmp/b', null), active: fc.constantFrom(true, true, true, true, false), isLater: fc.constantFrom(false, false, false, false, true) });
  const edge = fc.record({ from: fc.constantFrom(0, 0, 0, 1, 2, 3, 4), to: fc.nat(4), type: fc.constantFrom(...MOST_FIRST), isLater: fc.constantFrom(false, false, false, false, true) });
  forAll('leads to the facts a walk of so many steps reaches over active ones of the project, and is the one that matters most, whatever was written first', [
    fc.array(node, { minLength: 2, maxLength: 5 }), fc.uniqueArray(edge, { maxLength: 14, selector: ({ from, to, type }) => `${from} ${type} ${to}` }), fc.integer({ min: 1, max: 3 }),
    fc.constantFrom('/tmp/a', '-tmp-a', '/tmp/none', null),
  ], (nodes, edges, hops, project) => {
    const db = usedByOldVersions();
    addTurn(db, { project: '-tmp-a', cwd: '/tmp/a' }); // so that both are known to be one
    const ids = nodes.map(({ project: at }, i) => addFact(db, { fact: `fact ${i}`, project: at, near: vecAt(0) }));
    const visible = new Set(searchFactsFiltered(db, vecAt(0), { project, limit: 50 }).results.map(({ fact }) => fact.id)); // the same scope as the search has
    for (const [i, { active }] of nodes.entries()) if (!active) deactivateFact(db, ids[i]);
    const relations = edges.filter(({ from, to }) => from !== to && from < ids.length && to < ids.length);
    const insert = db.prepare('INSERT INTO ontology_relations VALUES (?, ?, ?, ?, NULL, ?)');
    relations.forEach(({ from, to, type }, i) => insert.run(`r${i}`, ids[from], type, ids[to], day(i)));
    const relevance = (type: string, hop: number): number => 0.6 ** (hop - 1) * (type === 'CONTRADICTS' || type === 'SUPERSEDES' ? 0.7 : 1);
    /** For each fact that is reached: at which step, and by which relations. */
    const expected = new Map<string, { at: number; types: string[] }>();
    let reached = [0];
    for (let hop = 1; hop <= hops; hop++) {
      const next = upTo(ids.length).filter((n) => n > 0 && nodes[n].active && !nodes[n].isLater && visible.has(ids[n]) && !expected.has(ids[n]));
      reached = next.filter((n) => {
        const between = relations.filter(({ from, to, isLater }) => !isLater && ((to === n && reached.includes(from)) || (from === n && reached.includes(to))));
        const types = MOST_FIRST.filter((type) => between.some((r) => r.type === type));
        return types.length > 0 && expected.set(ids[n], { at: hop, types });
      });
    }
    const found = getRelatedFacts(db, ids[0], { // as it was before what is later
      hops, project, visibleFact: (id) => !nodes[ids.indexOf(id)].isLater, visibleRelation: ({ id }) => !relations[Number(id.slice(1))].isLater,
    });
    expect(found.map((r) => r.fact.id).sort()).toEqual([...expected.keys()].sort());
    expect(found.map((r) => r.relevance)).toEqual(found.map((r) => r.relevance).sort((a, b) => b - a));
    for (const { fact, hop, relevance: given, relation } of found) {
      const { at, types } = expected.get(fact.id)!;
      expect([hop, given]).toEqual([at, relevance(relation.relation_type, hop)]);
      expect(hop === 1 ? [types[0]] : types).toContain(relation.relation_type);
      expect([relation.source_fact_id, relation.target_fact_id]).toContain(fact.id);
    }
  }, { runs: 400 });
});

describe('the answer of search_ontology', () => {
  const long = fc.nat(400).map((n) => 'word '.repeat(n + 1).trim());
  const categories = fc.array(fc.record({
    name: fc.oneof(fc.constantFrom('API', 'API', 'Tests', 't_sts', '50% off', 'a\\b'), long), description: fc.option(long),
    facts: fc.nat(8), off: fc.nat(1), text: long,
  }), { maxLength: 25 });
  const name = fc.constantFrom('Web', 'Web', 'web apps', '100%', 'a_b', 'ab');
  const ontology = fc.limitShrink(fc.array(fc.record({ name, description: fc.option(long), categories }), { maxLength: 5 }), 300);
  const large = { name: 'word '.repeat(300).trim(), description: null, facts: 60, off: 0, text: 'word '.repeat(99) };
  const part = fc.constantFrom(undefined, undefined, undefined, 'WEB', '%', '_', 'a', '\\', 'nothing has this name');
  const some = (min: number, max: number) => fc.option(fc.integer({ min, max }), { nil: undefined });
  const contains = (name: string, wanted = ''): boolean => name.toLowerCase().includes(wanted.toLowerCase());
  const sum = (list: number[]): number => list.reduce((a, b) => a + b, 0);
  forAll('is short enough, and what it shows and what it says it leaves out are all there is', [ontology, fc.record({
    domain: part, category: part, facts_per_category: some(0, 50), include_relations: fc.boolean(), max_categories: some(1, 200), category_offset: some(0, 30),
  })], (domains, params) => {
    const db = usedByOldVersions();
    leave(db, domains, false);
    const hub = addFact(db, { fact: 'what they all are about' });
    db.prepare(`INSERT INTO ontology_relations SELECT id, id, 'SUPPORTS', ?, NULL, '' FROM facts WHERE id <> ?`).run(hub, hub);
    const matching = domains.filter(({ name }) => contains(name, params.domain))
      .map(({ categories }) => categories.filter(({ name }) => contains(name, params.category))).filter((c) => !params.category || c.length > 0);
    const filled = matching.map((c) => c.map(({ facts }) => facts).filter((n) => n > 0).sort((a, b) => b - a));
    const listed = filled.flatMap((c) => c.slice(params.category_offset ?? 0));

    const out = formatOntologyBrowse(db, params, 'en');
    const numbers = (pattern: RegExp, group = 1): number[] => [...out.matchAll(pattern)].map((m) => Number(m[group] ?? m[1]));
    expect(out.length).toBeLessThanOrEqual(20_000);
    const totals = /^(\d+) domains? · (\d+) categor(?:y|ies) · (\d+) active facts?/m.exec(out)?.slice(1).map(Number);
    expect(totals ?? [0, 0, 0]).toEqual([matching.length, sum(filled.map((c) => c.length)), sum(filled.flat())]);
    const withFacts = (params.facts_per_category ?? (params.category ? 5 : 0)) > 0;
    const shown = withFacts ? /^\((\d+) facts?(?:, top (\d+) shown)?\)$/gm : /^- .* \((\d+)\)$/gm;
    expect(sum(numbers(shown)) + sum(numbers(/(?:more|reached: \d+) categor(?:y|ies) \((\d+) facts?\)/g))).toBe(sum(listed));
    if (withFacts) {
      expect(out.match(/^- \*\*\[/gm)?.length ?? 0).toBe(sum(numbers(shown, 2)));
      expect(sum(numbers(shown, 2)) + sum(numbers(/…and (\d+) more facts/g))).toBe(sum(numbers(shown)));
      expect(out.includes('- **[')).toBe(listed.length > 0);
      expect(out.match(/^  - ↔ \[SUPPORTS\] "what they all are about"$/gm)?.length ?? 0).toBe(params.include_relations ? sum(numbers(shown, 2)) : 0);
    }
    // It is about the database as it is now.
    db.exec(`UPDATE facts SET is_active = 1 - is_active WHERE id LIKE '%f0'; UPDATE ontology_domains SET name = 'Webs' WHERE id = 'd0'`);
    const copy = new Database(db.serialize());
    expect(formatOntologyBrowse(db, params, 'en')).toBe(formatOntologyBrowse(copy, params, 'en'));
    copy.close();
  }, { runs: 200, examples: [[[{ name: 'Web', description: null, categories: [large] }], { category: 'word', facts_per_category: 50 } as never]] });

  forAll('names every category once when pages are asked for as it says', [ontology, fc.integer({ min: 1, max: 9 }), part], (domains, page, wanted) => {
    const db = usedByOldVersions();
    const plain = { description: null, text: 'short' };
    const all = leave(db, domains.map((d) => ({ ...d, ...plain, categories: d.categories.map((c) => ({ ...c, ...plain, name: c.name.slice(0, 9) })) })), false);
    const shown: string[] = [];
    for (let offset: string | undefined = '0'; offset;) {
      const out = formatOntologyBrowse(db, { domain: wanted, facts_per_category: 1, max_categories: page, category_offset: Number(offset) }, 'en');
      db.prepare(`INSERT OR REPLACE INTO fts_meta (key, value) VALUES ('something else', ?)`).run(offset); // others go on writing
      shown.push(...[...out.matchAll(/^  - ID: (c\d+)f/gm)].map((m) => m[1]));
      offset = /`category_offset: (\d+)`/.exec(out)?.[1];
    }
    expect(shown.sort()).toEqual(all.filter((c) => contains(c.domain, wanted) && c.facts! > 0).map(({ id }) => id).sort());
  }, { runs: 200 });
});

it('a session of these workers is known by the beginning of its prompt: one beginning for each prompt, one prompt for each beginning', () => {
  const prompts = [EXTRACTION_SYSTEM_PROMPT, BATCH_CLASSIFY_SYSTEM_PROMPT, DETECT_RELATION_SYSTEM_PROMPT, CONSOLIDATION_SYSTEM_PROMPT];
  expect(prompts.map((prompt) => WORKER_PROMPT_PREFIXES.filter((beginning) => prompt.startsWith(beginning)).length)).toEqual([1, 1, 1, 1]);
  expect(WORKER_PROMPT_PREFIXES.map((beginning) => prompts.filter((prompt) => prompt.startsWith(beginning)).length)).toEqual([1, 1, 1, 1]);
});
