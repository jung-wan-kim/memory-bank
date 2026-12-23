import * as fc from 'fast-check';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { initDatabase } from '../src/db.js';
import { applyExactDedupe, findExactDuplicateGroups, restoreExactDedupe } from '../src/dedupe-exact-facts.js';
import { orderFacts } from '../src/fact-chronology.js';
import {
  KOREAN_RESTORE_MAX_FAILED_PASSES, koreanRestoreStatePath, restoreKoreanFromMergedFacts, restoreKoreanOncePerVersion,
} from '../src/fact-kr-restore.js';
import { saveTranslations } from '../src/fact-translation.js';
import { mergeSmallCategories } from '../src/merge-categories.js';
import { isNoiseExchange, OBSERVER_PROMPT_PREFIX, WARMUP_MESSAGE } from '../src/noise.js';
import { createCategory, createDomain } from '../src/ontology-db.js';
import { isExcludedProject, isWorkerPromptMessage, WORKER_PROMPT_PREFIXES } from '../src/paths.js';
import { countPollution, pollutedExchanges } from '../src/pollution-predicate.js';
import { deactivateSecretFacts, restoreSecretFacts } from '../src/redact-secrets.js';
import { applyRewrittenFacts, checkRewrittenFacts, restoreRewrittenFacts } from '../src/reembed-rewritten.js';
import { addToBackup, deleteBackedUp } from '../src/row-backup.js';
import { applySnapshotDedupe, planSnapshotDedupe } from '../src/snapshot-dedupe.js';
import { ensureColumns } from '../src/sql.js';
import type { Fact } from '../src/types.js';
import { putVector } from '../src/vectors.js';
import { requeueZeroMarkers, restoreZeroMarkers, surveyZeroMarkers } from '../src/zero-markers.js';
import { numberSetting } from '../scripts/lib/repair.mjs';
import { during, generateEmbedding as embed, placed, vectorOf } from './kit/embeddings.js';
import { forAll } from './kit/property.js';
import { addRevision, addRow, change, insertRaw, list, mostly, onDisk, type Row } from './kit/raw.js';
import { addFact, addTurn, day, factLayer, factOf, one as get, vecAt } from './kit/rows.js';
import { diesAt, joinedAt, watched as statements } from './kit/steps.js';
import { emptyDb, jsonLines, machine, runNode, tempDir } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.setConfig({ testTimeout: 180_000 }); // on a busy machine: many runs have a database on the disk

type Made<T> = T extends fc.Arbitrary<infer Value> ? Value : never;
/** A text that has the shape of a credential, put together here so that no scanner takes this file for a leak. */
const SECRET = `the token is ${['ghp', 'a1B2'.repeat(9)].join('_')}`;
const vectorOfRow = (db: Database.Database, table: string, id: string): unknown => get(db, `SELECT hex(embedding) FROM ${table} WHERE id = ?`, id);
/** Whether a fact is active, and its vectors. */
const stateOf = (db: Database.Database, id: string): unknown[] =>
  [factOf(db, id).is_active, vectorOfRow(db, 'vec_facts', id), vectorOfRow(db, 'vec_facts_kr', id)];
/** The bytes a table of facts stores for the vector of a text. */
function storedAs(text: string, table = 'vec_facts'): unknown {
  const db = emptyDb();
  putVector(db, table, 'x', vectorOf(text));
  return vectorOfRow(db, table, 'x');
}
/** The fact layer but for the rows of these facts. */
const rowsWithout = (layer: Record<string, unknown[]>, ids: unknown[]): unknown =>
  Object.values(layer).map((rows) => rows.filter((row) => !ids.includes((row as Row).id)));
/** Work on a connection of its own, which is gone when the process that has it dies. */
function connected<T>(work: (own: Database.Database) => T): T {
  const own = initDatabase();
  try { return work(own); } finally { own.close(); }
}
/** Another process writes in between - also right before the first write of the clean-up - or the clean-up dies. */
const anyMoment = fc.oneof(fc.nat(60), fc.constant(/^BEGIN IMMEDIATE/), fc.constant(/^DETACH/));
const anyMeeting = fc.oneof(
  fc.constant({ how: 'alone' as const }),
  fc.record({ how: fc.constant('joined' as const), when: anyMoment }),
  fc.record({ how: fc.constant('dies' as const), step: fc.nat(8) }),
);

describe('facts that say the same sentence', () => {
  const anyFacts = fc.array(fc.record({
    fact: fc.constantFrom('Use SQLite', 'use  sqlite', 'Ship on Friday'), project: fc.constantFrom('/p', '/p', '/q', null),
    at: fc.nat(6), contentAt: fc.option(fc.nat(8)), count: fc.integer({ min: 1, max: 3 }), kr: fc.constantFrom(null, '문장'),
    sources: fc.constantFrom<number[]>([], [], [0], [1, 2], [3], [0, 3]), isNewest: fc.boolean(), isOff: mostly(false, true),
  }), { maxLength: 7 });
  function seeded(seeds: Made<typeof anyFacts>): { db: Database.Database; ids: string[] } {
    const db = emptyDb();
    for (const i of [0, 1, 2, 3]) addTurn(db, { id: `t${i}`, timestamp: day(2 * i) });
    const ids = seeds.map(({ at, contentAt, isOff, sources, isNewest, ...seed }) => {
      const id = addFact(db, { ...seed, at: day(at), sources: sources.map((n) => `t${n}`) });
      // A fact that has taken in an older statement knows when the newer one was said.
      const window = isNewest && sources.length > 1 ? `${day(2 * sources[1])}/${day(2 * sources[1])}` : null;
      change(db, 'facts', id, { content_at: contentAt === null ? null : day(contentAt), statement_window: window, is_active: Number(!isOff) });
      return id;
    });
    return { db, ids };
  }
  const run = (db: Database.Database, counts: 'sum' | 'keep', minute = 0) =>
    applyExactDedupe(db, findExactDuplicateGroups(db), { counts, now: new Date(Date.UTC(2026, 5, 1, 0, minute)) });

  forAll('become the oldest of them with what the others had, said as late as the latest, and taking it back leaves no trace',
    [anyFacts, fc.constantFrom('sum' as const, 'keep' as const), fc.nat(8), fc.boolean()], (seeds, counts, probeDay, isSourced) => {
      const { db, ids } = seeded(seeds);
      const before = factLayer(db);
      const facts = ids.map((id) => factOf(db, id));
      const time = day(probeDay + 0.5);
      const probe = { ...facts[0], id: 'probe', source_exchange_ids: [], content_at: time, statement_window: isSourced ? `${time}/${time}` : undefined };
      /** Whether a fact was said after another one; undefined when nobody can tell. */
      const isLater = (fact: Fact, other: Fact = probe): boolean | undefined => {
        const { uncertain, newer } = orderFacts(db, fact, other);
        return uncertain ? undefined : newer === fact;
      };
      const groups = new Map<string, typeof facts>();
      for (const fact of facts.filter(({ is_active }) => is_active).sort((a, b) => (a.created_at + a.id < b.created_at + b.id ? -1 : 1))) {
        const key = `${fact.scope_project} ${fact.fact.toLowerCase().replace(/\s+/g, ' ')}`;
        groups.set(key, [...(groups.get(key) ?? []), fact]);
      }
      const same = [...groups.values()].filter((group) => group.length > 1);
      const said = new Map(same.map((group) => {
        const latest = group.find((fact) => group.every((other) => other === fact || isLater(fact, other)));
        return [group[0].id, { ofLatest: latest && isLater(latest), ofAny: group.map((fact) => isLater(fact)) }];
      }));

      const { backupTable, deactivated } = run(db, counts);
      expect(deactivated).toBe(same.reduce((sum, group) => sum + group.length - 1, 0));
      for (const [oldest, ...others] of same) {
        const now = factOf(db, oldest.id);
        expect(now).toMatchObject({
          is_active: true, updated_at: oldest.updated_at, source_exchange_ids: [...new Set([oldest, ...others].flatMap((fact) => fact.source_exchange_ids))],
          consolidated_count: oldest.consolidated_count + (counts === 'sum' ? others.reduce((sum, fact) => sum + fact.consolidated_count, 0) : 0),
        });
        const { ofLatest, ofAny } = said.get(oldest.id)!;
        if (ofLatest !== undefined) expect(isLater(now)).toBe(ofLatest);
        else if (isLater(now) !== undefined && ofAny.some((later) => later !== undefined)) expect(isLater(now)).toBe(ofAny.includes(true));
        for (const { id } of others) expect(stateOf(db, id)).toEqual([false, undefined, undefined]);
      }
      expect(backupTable === null).toBe(same.length === 0);
      if (backupTable) restoreExactDedupe(db, backupTable);
      expect(factLayer(db)).toEqual(before);
      if (backupTable) expect(restoreExactDedupe(db, backupTable)).toEqual({ reactivated: 0, survivorsRestored: 0, skippedChanged: 0 });
      expect(factLayer(db)).toEqual(before);
    }, { runs: 150 });

  forAll('a run is taken back once, and only what it had switched off comes on again, in any order of runs, undos and other changes',
    [anyFacts, fc.array(fc.tuple(fc.constantFrom('sum', 'keep', 'undo', 'undo', 'confirm', 'edit'), fc.nat(9)), { maxLength: 7 })], (seeds, steps) => {
      const { db, ids } = seeded(seeds);
      const runs: Array<{ table: string; off: string[]; before: unknown; undone: boolean; isLast: boolean }> = [];
      const active = (): unknown[] => list(db, 'SELECT id FROM facts WHERE is_active = 1');
      steps.forEach(([what, n], minute) => {
        const before = factLayer(db);
        const on = active();
        const last = runs.at(-1);
        if (what === 'sum' || what === 'keep') {
          const { backupTable } = run(db, what, minute);
          if (backupTable) runs.push({ table: backupTable, off: on.filter((id) => !active().includes(id)) as string[], before, undone: false, isLast: true });
        } else if (what === 'undo' && last) {
          const chosen = runs[n % runs.length];
          restoreExactDedupe(db, chosen.table);
          if (chosen.undone) expect(factLayer(db)).toEqual(before);
          else if (chosen === last && last.isLast) expect(factLayer(db)).toEqual(chosen.before);
          expect(active().filter((id) => !on.includes(id) && !chosen.off.includes(id as string))).toEqual([]);
          chosen.undone = true;
        } else if (ids.length > 0) {
          change(db, 'facts', ids[n % ids.length], what === 'confirm' ? { consolidated_count: 7 } : { source_exchange_ids: '["new"]' });
        }
        if (what !== 'sum' && what !== 'keep' && last) last.isLast = false;
      });
    }, { runs: 150 });

  it('nothing is changed when a run fails, not even its own record', () => {
    const { db } = seeded([0, 1, 2].map((at) =>
      ({ fact: 'Use SQLite', project: '/p', at, contentAt: null, count: 1, kr: null, sources: [], isNewest: false, isOff: false })));
    const before = factLayer(db);
    db.exec(`CREATE TRIGGER no BEFORE UPDATE OF is_active ON facts WHEN NEW.created_at > '${day(1)}' BEGIN SELECT RAISE(ABORT, 'no'); END`);
    expect(() => run(db, 'sum')).toThrow('no');
    expect([factLayer(db), list(db, `SELECT name FROM sqlite_master WHERE name LIKE 'dedupe%'`)]).toEqual([before, []]);
  });
});

describe('turns that are indexed more than once', () => {
  const anyMalformed = mostly<string | null>('', '{}', '1', '"x"', 'null', '[1,null,{"a":1}]', ' ', null, '[');
  const anySources = fc.tuple(fc.uniqueArray(fc.nat(11), { maxLength: 4 }), anyMalformed).map(([picks, malformed]) => (malformed === '' ? picks : malformed));
  const anyEnds = fc.array(fc.integer({ min: 2, max: 9 }), { minLength: 1, maxLength: 4 });
  forAll('keep their longest row, and every fact and revision that named another one names it, whatever others write meanwhile and wherever it was cut off',
    [fc.array(anyEnds, { minLength: 1, maxLength: 4 }), fc.array(anySources, { minLength: 1, maxLength: 5 }), anyMeeting], async (turns, sources, meeting) => {
      const { m, db } = onDisk();
      const rows = turns.flatMap((ends, t) => ends.map((end, i) => ({ id: `r${t}-${i}`, t, end })));
      for (const { id, t, end } of rows) {
        addRow(db, { id, assistant_message: 'a'.repeat(end), archive_path: `/f${t % 2}`, line_start: 10 * t, line_end: 10 * t + end, last_indexed: end });
        insertRaw(db, 'tool_calls', { id: `call ${id}`, exchange_id: id, tool_name: 'Read', timestamp: 't' });
      }
      const keptOf = new Map(rows.map(({ id, t }) => {
        const copies = rows.filter((row) => row.t === t);
        const longest = Math.max(...copies.map((row) => row.end));
        return [id, copies.filter((row) => row.end === longest).at(-1)!.id];
      }));
      const facts = sources.map((given, i) => {
        const id = addFact(db, { fact: `fact ${i}` });
        const stored = Array.isArray(given) ? JSON.stringify([...new Set(given.map((n) => rows[n % rows.length].id))]) : given;
        change(db, 'facts', id, { source_exchange_ids: stored });
        return { id, stored, revision: addRevision(db, id, 'b', rows[i % rows.length].id) };
      });
      const gone = rows.filter(({ id }) => keptOf.get(id) !== id);
      expect(planSnapshotDedupe(db)).toMatchObject({ turns: new Set(gone.map(({ t }) => t)).size, extraRows: gone.length });

      const backup = path.join(m.dir, 'a.sqlite');
      const cleanUp = (to = backup): unknown => connected((own) => applySnapshotDedupe(own, to));
      const write = (other: Database.Database): void => {
        facts[0].stored = JSON.stringify(['meanwhile', rows[0].id]);
        change(other, 'facts', facts[0].id, { source_exchange_ids: facts[0].stored });
      };
      if (meeting.how === 'joined') await joinedAt(meeting.when, m.dbFile, write, () => cleanUp());
      else if (meeting.how === 'alone') cleanUp();
      else if (await diesAt(meeting.step, () => cleanUp())) cleanUp(`${backup}2`);
      const sourcesOf = (id: string): string | null => get(db, 'SELECT source_exchange_ids FROM facts WHERE id = ?', id) as string | null;
      expect(list(db, 'SELECT id FROM exchanges ORDER BY id')).toEqual(rows.filter(({ id }) => keptOf.get(id) === id).map(({ id }) => id).sort());
      facts.forEach(({ id, stored, revision }, i) => {
        const named = ((): unknown => { try { return JSON.parse(stored ?? ''); } catch { return null; } })();
        const moved = Array.isArray(named) ? [...new Set(named.map((source) => keptOf.get(source as string) ?? source))] : [];
        // Another process that writes when everything is done writes what it had read before.
        const isLate = i === 0 && meeting.how === 'joined' && sourcesOf(id) === stored;
        expect(sourcesOf(id)).toBe(isLate || !Array.isArray(named) || moved.join() === named.join() ? stored : JSON.stringify(moved));
        expect(get(db, 'SELECT source_exchange_id FROM fact_revisions WHERE id = ?', revision)).toBe(keptOf.get(rows[i % rows.length].id));
      });
      const copied = [backup, `${backup}2`].filter((name) => fs.existsSync(name)).flatMap((name) => {
        const copy = new Database(name, { readonly: true });
        try { return list(copy, 'SELECT e.id FROM exchanges e JOIN tool_calls t ON t.exchange_id = e.id'); } catch { return []; } finally { copy.close(); }
      });
      expect(gone.filter(({ id }) => !copied.includes(id))).toEqual([]);
      db.close();
    }, { runs: 100 });
});

describe('Korean sentences', () => {
  const anyFact = fc.record({
    text: fc.constantFrom('Use SQLite', 'Ship on Friday'), project: fc.constantFrom('/p', '/q', null), at: fc.nat(3), isActive: fc.boolean(),
    kr: fc.constantFrom(null, '  ', '문장 하나', '문장 둘', SECRET), revisions: fc.uniqueArray(fc.constantFrom('Use SQLite', 'Ship on Friday')),
  });
  forAll('come back from the merged fact that has them for exactly this sentence, and from no other; a fact that has changed meanwhile is left alone',
    [fc.array(anyFact, { maxLength: 8 }), fc.integer({ min: 1, max: 3 }), fc.option(fc.nat(7))], async (seeds, limit, changed) => {
      const db = emptyDb();
      const facts = seeds.map((seed) => {
        const id = addFact(db, { fact: seed.text, project: seed.project, at: day(seed.at) });
        change(db, 'facts', id, { fact_kr: seed.kr, is_active: Number(seed.isActive) });
        seed.revisions.forEach((revision) => addRevision(db, id, revision));
        return { ...seed, id };
      });
      const isWithout = ({ kr }: { kr: string | null }): boolean => (kr ?? '').trim() === '';
      const expected = facts.map((fact) => {
        if (!fact.isActive || !isWithout(fact) || !fact.revisions.includes(fact.text)) return fact.kr;
        if (facts.some((other) => other !== fact && other.revisions.includes(fact.text))) return fact.kr;
        const isPair = (other: typeof fact): boolean => other.text === fact.text && other.project === fact.project && other.revisions.length === 0;
        const donors = facts.filter((other) => !other.isActive && !isWithout(other) && isPair(other));
        const korean = donors.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))[0]?.kr;
        return korean && korean !== SECRET ? korean : fact.kr;
      });
      during.embedding = () => { if (changed !== null && facts[changed]) change(db, 'facts', facts[changed].id, { fact: 'Another sentence' }); };
      const passes = [await restoreKoreanFromMergedFacts(db, embed, { limit })];
      while (passes.at(-1)!.remaining > 0) passes.push(await restoreKoreanFromMergedFacts(db, embed, { limit }));
      delete during.embedding;
      const isBack = (i: number): boolean => expected[i] !== facts[i].kr && !(i === changed);
      expect(passes.reduce((sum, pass) => sum + pass.restored, 0)).toBe(facts.filter((_, i) => isBack(i)).length);
      facts.forEach(({ id, kr, at }, i) => {
        const now = db.prepare('SELECT fact_kr, updated_at FROM facts WHERE id = ?').get(id);
        expect(now).toEqual({ fact_kr: isBack(i) ? expected[i] : kr, updated_at: day(at) });
        expect(vectorOfRow(db, 'vec_facts_kr', id)).toEqual(isBack(i) ? storedAs(expected[i]!, 'vec_facts_kr') : undefined);
      });
      expect((await restoreKoreanFromMergedFacts(db, embed)).restored).toBe(0);
    }, { runs: 150 });

  /** What an earlier run has written: nothing, half a file, a failure from before they were counted, one with a bad count. */
  const FAILED = { pluginVersion: '1', at: 't', error: 'x' };
  const anyState = fc.constantFrom(null, '{', JSON.stringify(FAILED), JSON.stringify({ ...FAILED, failedPasses: -4 }));
  forAll('are looked for until one pass has got to its end; three failures in a row are enough for a version, and a held lock is none',
    [fc.array(fc.constantFrom('ends', 'stops', 'locked', 'fails', 'update'), { maxLength: 9 }), anyState], async (events, old) => {
      machine();
      const db = emptyDb();
      fs.mkdirSync(path.dirname(koreanRestoreStatePath()), { recursive: true });
      if (old) fs.writeFileSync(koreanRestoreStatePath(), old);
      let [version, failures, isDone] = [1, old?.includes('error') ? 1 : 0, false];
      for (const [i, event] of events.entries()) {
        if (event === 'update') {
          [version, failures, isDone] = [version + 1, 0, false];
          continue;
        }
        addRevision(db, addFact(db, { fact: `Sentence ${i}` }), `Sentence ${i}`);
        change(db, 'facts', addFact(db, { fact: `Sentence ${i}`, kr: `문장 ${i}` }), { is_active: 0 });
        during.embedding = () => {
          if (event === 'fails') throw new Error('no model');
          if (event === 'locked') throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
        };
        const pass = restoreKoreanOncePerVersion(db, String(version), embed, { limit: event === 'stops' ? 0 : 99 });
        const isOver = isDone || failures >= KOREAN_RESTORE_MAX_FAILED_PASSES;
        if (event === 'fails' && !isOver) failures++;
        if (isOver) expect(await pass).toBeNull();
        else if (event === 'fails' || event === 'locked') await expect(pass).rejects.toMatchObject({ retry: failures < KOREAN_RESTORE_MAX_FAILED_PASSES });
        else {
          expect((await pass)!.remaining === 0).toBe(event === 'ends');
          [failures, isDone] = [0, event === 'ends'];
        }
      }
      delete during.embedding;
    }, { runs: 80 });

  /** What the model says for a sentence, and what becomes of its fact while the model is at work. */
  const anyAnswer = fc.record({
    says: mostly<unknown>('문장', undefined, ' ', 7, SECRET), then: mostly<Row>({}, { fact: 'Another' }, { fact_kr: '이미' }, { is_active: 0 }),
  });
  forAll('of a model are stored with the fact whose sentence they translate, or not at all, whatever the model leaves out or says besides',
    [fc.array(anyAnswer, { maxLength: 8 })], (answers) => {
      const db = emptyDb();
      const facts = answers.map((_, i) => ({ id: addFact(db, { fact: `Sentence ${i}` }), fact: `Sentence ${i}` }));
      const said = answers.map(({ says }, i) => [i + 1, says === '문장' ? `문장 ${i}` : says]).filter(([, says]) => says !== undefined);
      answers.forEach(({ then }, i) => { if (Object.keys(then).length > 0) change(db, 'facts', facts[i].id, then); });
      const isRight = ({ says, then }: typeof answers[0]): boolean => says === '문장' && Object.keys(then).length === 0;
      const saved = saveTranslations(db, facts, `Here you are:\n${JSON.stringify(Object.fromEntries([...said.reverse(), [99, '남의 문장']]))}`);
      expect(saved).toBe(answers.filter(isRight).length);
      const stored = facts.map(({ id }) => get(db, 'SELECT fact_kr FROM facts WHERE id = ?', id));
      expect(stored).toEqual(answers.map((answer, i) => (isRight(answer) ? `문장 ${i}` : answer.then.fact_kr ?? null)));
      expect(['I cannot do that.', '["첫 문장", "둘째 문장"]'].map((other) => saveTranslations(db, facts, other))).toEqual([null, null]);
    });
});

describe('facts with the vector of the sentence they had before', () => {
  const anyFact = fc.record({
    now: fc.nat(2), vectorOf: fc.nat(2), revision: fc.option(fc.nat(2)), project: fc.constantFrom('/p', '/q'),
    kr: fc.boolean(), isOff: mostly(false, true), isOld: mostly(false, true), hasNoVector: mostly(false, true),
  });
  forAll('get the one of the sentence they have; nothing else changes, and a restore brings back every byte',
    [fc.array(anyFact, { maxLength: 6 }), fc.constantFrom('keep' as const, 'clear' as const), fc.option(fc.nat(5))], async (seeds, factKr, changed) => {
      const db = emptyDb();
      const text = (n: number): string => `Sentence ${n} of many`;
      const facts = seeds.map((seed) => {
        const id = addFact(db, { fact: text(seed.now), near: text(seed.vectorOf), project: seed.project, kr: seed.kr ? `옛 문장 ${seed.vectorOf}` : null });
        change(db, 'facts', id, { is_active: Number(!seed.isOff), ...(seed.isOld && { embedding_version: 0 }), ...(seed.hasNoVector && { embedding: null }) });
        if (seed.revision !== null) addRevision(db, id, text(seed.revision));
        return { ...seed, id };
      });
      const before = factLayer(db);
      const candidates = facts.filter((fact) => !fact.isOff && facts.some((other) => other.revision === fact.now && other.project === fact.project));
      const stale = candidates.filter((fact) => !fact.isOld && !fact.hasNoVector && fact.vectorOf !== fact.now);
      const check = await checkRewrittenFacts(db, embed);
      expect(check.stale.map(({ id }) => id).sort()).toEqual(stale.map(({ id }) => id).sort());
      expect([check.skippedOldVersion, check.skippedNoEmbedding])
        .toEqual([candidates.filter((fact) => fact.isOld).length, candidates.filter((fact) => !fact.isOld && fact.hasNoVector).length]);

      const { backupTable } = applyRewrittenFacts(db, check.stale, { factKr });
      expect(backupTable === null).toBe(stale.length === 0);
      for (const { id, now, kr } of stale) {
        expect(vectorOfRow(db, 'vec_facts', id)).toBe(storedAs(text(now)));
        const isKept = kr && factKr === 'keep';
        expect([get(db, 'SELECT fact_kr FROM facts WHERE id = ?', id) !== null, vectorOfRow(db, 'vec_facts_kr', id) !== undefined]).toEqual([isKept, isKept]);
      }
      const rewritten = changed === null ? undefined : stale[changed]?.id;
      if (rewritten) change(db, 'facts', rewritten, { fact: 'Another sentence' });
      const skippedChanged = rewritten ? 1 : 0;
      if (backupTable) expect(restoreRewrittenFacts(db, backupTable)).toEqual({ restored: stale.length - skippedChanged, skippedChanged });
      expect(rowsWithout(factLayer(db), [rewritten])).toEqual(rowsWithout(before, [rewritten]));
    }, { runs: 100 });
});

describe('small categories', () => {
  const anyCategory = fc.record({ domain: fc.nat(1), at: fc.nat(9), active: fc.nat(3), off: fc.nat(2), grows: mostly(false, true) });
  forAll('go into the nearest larger one of their domain; the log says which facts moved, no fact is left without its category, and a preview changes nothing',
    [fc.array(anyCategory, { maxLength: 7 }), fc.constantFrom(0, 1, 3), fc.boolean(), fc.option(fc.nat(6))], async (seeds, maxFacts, apply, failing) => {
      const db = emptyDb();
      const domains = [createDomain(db, 'Storage'), createDomain(db, 'Interface')];
      const attach = (category: string, isActive = true): unknown =>
        change(db, 'facts', addFact(db, { fact: 'A fact of a category' }), { ontology_category_id: category, is_active: Number(isActive) });
      const categories = seeds.map(({ domain, at, active, off }, i) => {
        const { id } = createCategory(db, domains[domain].id, `Category ${i}`);
        placed.set(`Category ${i}`, vecAt(at / 10, domain + 1));
        putVector(db, 'vec_categories', id, vecAt(at / 10, domain + 1));
        for (let n = 0; n < active + off; n++) attach(id, n < active);
        return { id, size: active + off };
      });
      const categoryOf = new Map(categories.map((category) => [category.id, category]));
      if (failing !== null && categories[failing]) {
        db.exec(`CREATE TRIGGER no BEFORE DELETE ON ontology_categories WHEN OLD.id = '${categories[failing].id}' BEGIN SELECT RAISE(ABORT, 'no'); END`);
      }
      // While the text of a category is embedded, others file facts under it.
      during.embedding = (text) => {
        const i = Number(text.split(' ')[1]);
        if (!apply || !seeds[i].grows) return;
        for (const _ of [1, 2]) attach(categories[i].id);
        categories[i].size += 2;
      };
      const before = db.serialize();
      const merge = mergeSmallCategories(db, embed, { apply, minSimilarity: 0.93, maxFacts, log: () => {} });
      const error = await merge.then(() => null, (e: Error) => e);
      delete during.embedding;
      if (error) expect(error.message).toBe('no');
      if (!apply) {
        expect(db.serialize().equals(before)).toBe(true);
        return;
      }

      const log = db.prepare('SELECT * FROM category_merge_log ORDER BY rowid').all() as Array<Record<string, string>>;
      const merged = log.map((entry) => entry.source_id);
      expect(list(db, 'SELECT id FROM ontology_categories').sort()).toEqual(categories.map(({ id }) => id).filter((id) => !merged.includes(id)).sort());
      expect(get(db, 'SELECT count(*) FROM facts WHERE ontology_category_id NOT IN (SELECT id FROM ontology_categories)')).toBe(0);
      const undone = new Map(db.prepare('SELECT id, ontology_category_id FROM facts').raw().all() as Array<[string, string]>);
      for (const entry of log.reverse()) {
        const [source, target] = [entry.source_id, entry.target_id].map((id) => categories.indexOf(categoryOf.get(id)!));
        const facts = JSON.parse(entry.fact_ids) as string[];
        expect([facts.length, categories[source].size <= maxFacts, categories[target].size > maxFacts]).toEqual([entry.facts_reassigned, true, true]);
        expect(seeds[target].domain).toBe(seeds[source].domain);
        expect(entry.similarity).toBeCloseTo(Math.cos((seeds[source].at - seeds[target].at) / 10), 1);
        for (const id of facts) undone.set(id, entry.source_id);
      }
      for (const { id, size } of categories) expect([...undone.values()].filter((category) => category === id)).toHaveLength(size);
    }, { runs: 100 });
});

describe('facts that carry a credential', () => {
  /** What becomes of a fact between the run and its undo. */
  const LATER: Record<string, string> = {
    edited: `UPDATE facts SET updated_at = 'now' WHERE id = ?`,
    'on again': 'UPDATE facts SET is_active = 1 WHERE id = ?',
    deleted: 'DELETE FROM facts WHERE id = ?',
  };
  const anyFact = fc.record({
    secretIn: fc.constantFrom('fact', 'fact_kr', null), isActive: fc.boolean(), kr: fc.boolean(), hasVector: fc.boolean(),
    later: mostly('nothing', ...Object.keys(LATER)),
  });
  forAll('are switched off without their vectors, and their text gets nowhere; an undo brings back what nobody has touched since, once, and keeps the rest',
    [fc.array(anyFact, { maxLength: 7 })], (seeds) => {
      const db = emptyDb();
      const facts = seeds.map((seed, i) => {
        const id = addFact(db, { fact: `Sentence ${i}`, kr: seed.kr ? `문장 ${i}` : null });
        change(db, 'facts', id, { is_active: Number(seed.isActive), ...(seed.secretIn && { [seed.secretIn]: SECRET }) });
        if (!seed.hasVector) db.prepare('DELETE FROM vec_facts WHERE id = ?').run(id);
        return { ...seed, id };
      });
      const before = factLayer(db);
      const undoFile = path.join(tempDir(), 'undo.jsonl');
      const off = facts.filter((fact) => fact.secretIn && fact.isActive);
      const { deactivated, backupTable } = deactivateSecretFacts(db, { undoFile, dbPath: 'db' });
      expect([deactivated, fs.existsSync(undoFile)]).toEqual([off.length, off.length > 0]);
      if (!backupTable) return;
      expect(fs.readFileSync(undoFile, 'utf8')).not.toMatch(/a1B2|Sentence|문장/);
      expect(fs.statSync(undoFile).mode & 0o777).toBe(0o600);
      expect(off.map(({ id }) => stateOf(db, id))).toEqual(off.map(() => [false, undefined, undefined]));

      const changed = off.filter(({ later }) => later !== 'nothing');
      for (const { id, later } of changed) db.prepare(LATER[later]).run(id);
      const counts = { of: off.length, changedSince: changed.length };
      expect(restoreSecretFacts(db, undoFile)).toMatchObject({ ...counts, restored: off.length - changed.length, already: 0 });
      expect(get(db, 'SELECT count(*) FROM sqlite_master WHERE name = ?', backupTable)).toBe(changed.length > 0 ? 1 : 0);
      const after = factLayer(db);
      expect(rowsWithout(after, changed.map(({ id }) => id))).toEqual(rowsWithout(before, changed.map(({ id }) => id)));
      expect(restoreSecretFacts(db, undoFile)).toMatchObject({ ...counts, restored: 0, already: off.length - changed.length });
      expect(factLayer(db)).toEqual(after);
      if (off.length === changed.length) return;
      // Without the vectors they are kept with, facts do not come back at all.
      const again = path.join(tempDir(), 'undo.jsonl');
      db.exec(`DROP TABLE ${deactivateSecretFacts(db, { undoFile: again, dbPath: 'db', now: new Date(2030, 1, 1) }).backupTable}`);
      const without = factLayer(db);
      expect(() => restoreSecretFacts(db, again)).toThrow(/is gone/);
      expect(factLayer(db)).toEqual(without);
    }, { runs: 100 });
});

describe('sessions marked as extracted before they were indexed', () => {
  const MARKED = Date.UTC(2026, 0, 1, 12);
  const MARKS = {
    zero: {}, 'zero, seen': { seen_exchanges: 3 }, 'zero, dropped': { dropped_batches: 1 },
    saved: { extracted: 2, saved: 2 }, claimed: { extracted: -3 }, none: null,
  };
  const anyTurn = fc.record({ side: mostly(false, true), indexed: mostly<number | null>(MARKED + 1000, MARKED + 9000, MARKED + 999, MARKED - 1, null) });
  const anySession = fc.record({
    mark: mostly('zero', ...Object.keys(MARKS)) as fc.Arbitrary<keyof typeof MARKS>, cwd: mostly('/w', '/x', '/x/sub', '/w/memory-bank-llm'),
    turns: fc.array(anyTurn, { minLength: 1, maxLength: 4 }),
  });
  const anyFact = fc.record({ session: fc.nat(3), turn: fc.nat(3), isReplaced: fc.boolean(), isActive: fc.boolean() });
  const anyWorld = fc.record({ sessions: fc.array(anySession, { minLength: 1, maxLength: 4 }), facts: fc.array(anyFact, { maxLength: 2 }) });
  type World = Made<typeof anyWorld>;
  /** Whether nothing of a session can have been read when it was marked, and an extraction would take it now. */
  function isWaiting({ sessions, facts }: World, s: number): boolean {
    const { mark, cwd, turns } = sessions[s];
    const main = turns.filter((turn) => !turn.side);
    return mark === 'zero' && cwd === '/w' && main.length >= 2 && main.every((turn) => turn.indexed !== null && turn.indexed >= MARKED + 1000)
      && !facts.some((fact) => fact.session === s && fact.turn < turns.length);
  }
  function add(db: Database.Database, { sessions, facts }: World): void {
    sessions.forEach(({ mark, cwd, turns }, s) => {
      const processed_at = new Date(MARKED + 500).toISOString();
      if (MARKS[mark]) insertRaw(db, 'extraction_log', { session_id: `s${s}`, processed_at, extracted: 0, saved: 0, ...MARKS[mark] });
      turns.forEach(({ side, indexed }, t) => {
        const id = addTurn(db, { id: `s${s}t${t}`, sessionId: `s${s}`, timestamp: day(s), isSidechain: side, cwd, archivePath: `/s${s}`, lineStart: t });
        change(db, 'exchanges', id, { last_indexed: indexed });
        insertRaw(db, 'exchange_repoints', { from_id: `old s${s}t${t}`, to_id: id, queued_at: 0 });
      });
    });
    facts.forEach(({ session, turn, isReplaced, isActive }, i) => {
      const id = addFact(db, { fact: `Sentence ${i}`, sources: ['another', `${isReplaced ? 'old ' : ''}s${session}t${turn}`] });
      change(db, 'facts', id, { is_active: Number(isActive) });
    });
  }

  forAll('wait again if nothing of them can have been read, as asked one by one, whatever happens between the look and the change; an undo puts the marks back',
    [anyWorld, fc.constantFrom('claims', 'saves a fact', 'indexes a turn', 'nothing'), anyMoment, fc.constantFrom(undefined, 1, 2, 3)],
    async (world, other, when, limit) => {
      process.env.BACKFILL_EXCLUDE_PROJECTS = '/x';
      const { m, db } = onDisk();
      ensureColumns(db, 'extraction_log', { seen_exchanges: 'INTEGER', dropped_batches: 'INTEGER' });
      add(db, world);
      const waiting = world.sessions.map((_, s) => s).filter((s) => isWaiting(world, s)).reverse().map((s) => `s${s}`);
      const before = db.prepare('SELECT * FROM extraction_log ORDER BY session_id').all() as Row[];
      const zeroMarkers = world.sessions.filter(({ mark }) => mark === 'zero').length;
      expect(surveyZeroMarkers(db)).toMatchObject({ targets: waiting, counts: { zeroMarkers, targets: waiting.length } });

      const [first] = waiting;
      let wasThere = false;
      const write = (process: Database.Database): void => {
        wasThere = first !== undefined && get(process, 'SELECT 1 FROM extraction_log WHERE session_id = ?', first) === 1;
        if (!wasThere || other === 'nothing') return;
        if (other === 'claims') process.prepare('UPDATE extraction_log SET extracted = -3 WHERE session_id = ?').run(first);
        else if (other === 'saves a fact') addFact(process, { fact: 'Saved meanwhile', sources: [`${first}t0`] });
        else addRow(process, { id: 'read', session_id: first, is_sidechain: 0, last_indexed: MARKED });
      };
      const undoFile = path.join(m.dir, 'undo.jsonl');
      let seen = waiting; // what the other did before the look is not among what it chooses from
      const onSurvey = ({ targets }: { targets: number }): void => { if (targets < waiting.length) seen = waiting.slice(1); };
      const { removed } = await joinedAt(when, m.dbFile, write, () => requeueZeroMarkers(db, { limit, undoFile, dbPath: 'db', onSurvey }));
      const left = list(db, 'SELECT session_id FROM extraction_log');
      const gone = waiting.filter((session) => !left.includes(session));
      expect(gone).toEqual(seen.slice(0, limit).filter((session) => session !== first || !wasThere || other === 'nothing'));
      expect([removed, jsonLines(undoFile).slice(1).map((row) => row.session_id)]).toEqual([gone.length, gone]);
      expect(left).toHaveLength(before.length - gone.length);
      if (removed > 0) expect(restoreZeroMarkers(db, undoFile)).toEqual({ restored: removed, of: removed });
      if (!wasThere || other !== 'claims') expect(db.prepare('SELECT * FROM extraction_log ORDER BY session_id').all()).toEqual(before);
      db.close();
      delete process.env.BACKFILL_EXCLUDE_PROJECTS;
    }, { runs: 150 });

  it('are looked for without the write lock and without a read of all turns', async () => {
    const { m, db } = onDisk();
    add(db, { sessions: [{ mark: 'zero', cwd: '/w', turns: [{ side: false, indexed: MARKED + 9000 }] }], facts: [] });
    const holder = new Database(m.dbFile);
    holder.exec('BEGIN IMMEDIATE');
    const asked = new Set<string>();
    await statements((sql) => { asked.add(sql); }, () => requeueZeroMarkers(db, { undoFile: '/not/used', dbPath: 'db', onSurvey: () => {} }));
    holder.close();
    const plans = [...asked].filter((sql) => /^\s*SELECT/.test(sql) && /exchanges/.test(sql)).flatMap((sql) =>
      db.prepare(`EXPLAIN QUERY PLAN ${sql.replace(/\?/g, 'NULL')}`).all() as Array<{ detail: string }>);
    expect(plans.length).toBeGreaterThan(3);
    expect(plans.filter(({ detail }) => /SCAN (e|x|exchanges)\b|SEARCH .*is_sidechain/.test(detail))).toEqual([]);
    db.close();
  });
});

describe('exchanges that should not have been indexed', () => {
  const FAMILIES = ['legacyPrompts', 'warmup', 'observer'] as const;
  const PROJECTS = [
    '-p', 'memory-bank-llm', '-me-memory-bank-llm', '-me-Memory-Bank-LLM', 'xmemory-bank-llm', 'Memory-bank-llm', '-memory-bank-llm-x', '-memory_bank_llm',
  ];
  const anyRow = fc.record({
    project: fc.constantFrom(...PROJECTS),
    question: fc.constantFrom('hello', WARMUP_MESSAGE, 'warmup', `${OBSERVER_PROMPT_PREFIX} x`, OBSERVER_PROMPT_PREFIX.toUpperCase(),
      ...WORKER_PROMPT_PREFIXES, WORKER_PROMPT_PREFIXES[0].toLowerCase()),
    side: fc.boolean(),
  });
  forAll('are the ones that indexing refuses today; they go into one file, each text of them once, before they are deleted, and what is written meanwhile is not lost',
    [fc.array(anyRow, { minLength: 1, maxLength: 8 }), fc.array(fc.subarray([...FAMILIES]), { minLength: 1, maxLength: 3 }), anyMoment],
    async (rows, runs, when) => {
      const { m, db } = onDisk();
      const ids = rows.map(({ project, question, side }, i) => addTurn(db, { id: `x${i}`, project, userMessage: question, isSidechain: side }));
      const backup = path.join(m.dir, 'backups', 'purge.sqlite');
      let isRewritten = false;
      for (const chosen of runs) {
        const families = Object.fromEntries(chosen.map((family) => [family, true]));
        const isRefused = ({ project, question, side }: typeof rows[0]): boolean => isExcludedProject(project, [])
          || (chosen.includes('legacyPrompts') && isWorkerPromptMessage(question))
          || (chosen.includes(question === WARMUP_MESSAGE ? 'warmup' : 'observer') && isNoiseExchange(question, side));
        const there = list(db, 'SELECT id FROM exchanges');
        const polluted = pollutedExchanges(db, families);
        expect(polluted.sort()).toEqual(ids.filter((id, i) => there.includes(id) && isRefused(rows[i])).sort());
        if (polluted.length === 0) continue;
        expect(countPollution(db, polluted)).toEqual({ exchanges: polluted.length, toolCalls: 0, vectors: polluted.length });
        const rewrite = (other: Database.Database): void => { isRewritten = change(other, 'exchanges', polluted[0], { assistant_message: 'new' }) > 0; };
        await joinedAt(when, m.dbFile, rewrite, () => {
          addToBackup(db, polluted, backup);
          deleteBackedUp(db, polluted, backup);
        });
        const copy = new Database(backup, { readonly: true });
        const left = list(db, 'SELECT id FROM exchanges');
        expect(left).toEqual(there.filter((id) => !polluted.includes(id as string) || (id === polluted[0] && left.includes(id))));
        const held = polluted.map((id) => list(copy, 'SELECT assistant_message FROM exchanges WHERE id = ?', id));
        if (!left.includes(polluted[0])) expect(held[0].includes('new')).toBe(isRewritten);
        for (const texts of held) expect([texts.length > 0, texts.length]).toEqual([true, new Set(texts).size]);
        expect(fs.readdirSync(path.dirname(backup))).toHaveLength(1);
        copy.close();
      }
      // What a purge has left is counted in each table by itself: a vector whose turn is gone too.
      db.exec('DELETE FROM exchanges');
      const vectors = get(db, 'SELECT count(*) FROM vec_exchanges_rowids');
      expect(countPollution(db, [...ids, 'nobody'])).toEqual({ exchanges: 0, toolCalls: 0, vectors });
      db.close();
    }, { runs: 80 });
});

describe('the commands', () => {
  /** A database in which every command finds one thing to do, as an older version has left it: opening it for writing changes it. */
  const world = (): Buffer => {
    const db = emptyDb();
    for (const at of [0, 1]) addFact(db, { fact: 'Use SQLite', at: day(at), kr: '문장', sources: ['short'] });
    change(db, 'facts', addFact(db, { fact: 'x marks it', kr: '문장' }), { fact: SECRET });
    addRevision(db, addFact(db, { fact: 'The sentence it has now', near: 'The one before', kr: '옛 문장' }), 'The sentence it has now');
    const { id: domain } = createDomain(db, 'Storage');
    const [small, large] = ['Small', 'Large'].map((name) => createCategory(db, domain, name, 'of the same').id);
    putVector(db, 'vec_categories', large, vectorOf('Small: of the same'));
    for (const category of [small, large, large]) change(db, 'facts', addFact(db, { fact: 'A fact of a category' }), { ontology_category_id: category });
    addRow(db, { id: 'short', line_end: 3 });
    addRow(db, { id: 'long', line_end: 4 });
    addTurn(db, { id: 'of a worker', project: 'memory-bank-llm' });
    for (const lineStart of [1, 9]) addTurn(db, { sessionId: 'waiting', archivePath: '/w', lineStart, cwd: '/w' });
    insertRaw(db, 'extraction_log', { session_id: 'waiting', processed_at: '2026-01-01T00:00:00Z', extracted: 0, saved: 0 });
    // 1.10.0 adds these with the first consolidation and the first category.
    db.exec('DROP INDEX idx_facts_tags; DROP TRIGGER facts_reworded_au; ALTER TABLE ontology_categories DROP COLUMN name_key');
    for (const column of ['content_at', 'statement_window', 'review_history']) db.exec(`ALTER TABLE facts DROP COLUMN ${column}`);
    return db.serialize();
  };
  const DRY = 'nothing is written';
  const COMMANDS: Array<[script: string, args: string, status: number, said: RegExp, written?: typeof DRY, env?: Record<string, string>]> = [
    ['dedupe-exact-facts', '', 0, /^db: .*\n.*same sentence\): 2\n[^]*3 would be deactivated, 2 stay[^]*dry run — nothing written/, DRY],
    ['dedupe-exact-facts', '--dry-run --list', 0, /2× keep .* \[project \/proj\] use sqlite/, DRY],
    ['dedupe-exact-facts', '--apply', 1, /--apply needs --counts sum\|keep/, DRY],
    ['dedupe-exact-facts', '--restore dedupe_exact_backup_20260101000000 --dry-run', 1, /--dry-run.*--restore \(it has no preview\)/, DRY],
    ['dedupe-exact-facts', '--restore facts', 1, /not a backup table of this script/, DRY],
    ['dedupe-exact-facts', '--apply --counts sum', 0, /merged 2 groups, deactivated 3 facts; 0 groups changed[^]*backup table: dedupe_exact_backup_\d{14} \(undo: --restore/],
    ['dedupe-exchange-snapshots', '', 0, /turns with more than one row: 1 \(in 1 files, up to 2 rows[^]*rows to remove: 1\n[^]*DRY-RUN/, DRY],
    ['dedupe-exchange-snapshots', '--create-index', 1, /--create-index changes the database — it needs --apply/, DRY],
    ['dedupe-exchange-snapshots', '--apply --create-index', 0, /backup: .*dedupe-snapshots-[^]*re-pointed 2 facts, deleted 1 rows; duplicate rows left: 0[^]*(built in|already present)/],
    ['purge-llm-sessions', '--warmup --observer', 0, /families: slug \+ warmup \+ observer\npolluted exchanges: 1\n[^]*DRY-RUN/, DRY],
    ['purge-llm-sessions', '--aply', 1, /purge-llm-sessions: .*--aply[^]*usage: purge-llm-sessions\.mjs/, DRY],
    ['purge-llm-sessions', '--apply', 0, /backed up 1 exchanges to .*purge-llm-backup\.sqlite\n  deleted 1\/1\n\npurged\. left of the 1 worklist ids — exchanges: 0, tool_calls: 0, vectors: 0\nbackup: /],
    ['redact-secret-facts', '', 0, /secret-\S+\tactive\tfact\nscanned 7 fact\(s\): 1 carry a credential-shaped string \(1 active, 0 inactive\)\ndry run/, DRY],
    ['redact-secret-facts', '--help', 0, /^Usage:\n/, DRY],
    ['redact-secret-facts', '--undo-file x', 1, /redact-secret-facts: --undo-file/, DRY],
    ['redact-secret-facts', '--undo /not/there', 1, /undo failed, no row changed: cannot read undo file/, DRY],
    ['redact-secret-facts', '--apply', 0, /deactivated 1 fact\(s\)\. undo file: .*redact-secret-facts-undo-\S+\.jsonl\nremoved 2 vector row\(s\)/],
    ['requeue-zero-markers', '', 0, /0-fact completion markers: 1\n[^]*sessions to requeue: 1 \(2 exchange\(s\)\)\ndry run/, DRY],
    ['requeue-zero-markers', '--limit 2', 1, /requeue-zero-markers: --limit/, DRY],
    ['requeue-zero-markers', '--apply --limit 0', 1, /--limit needs a positive integer/, DRY],
    ['requeue-zero-markers', '--apply --limit 1', 0, /removed 1 marker\(s\) \(--limit 1\)\. undo file: [^]*write lock held for about \d+ms/],
    ['reembed-rewritten-facts', '', 0, /revision's sentence\): 1\n  vector matches the sentence: 0\n  stale \(vector is another sentence's\): 1 — 1 of them have a fact_kr[^]*dry run/, DRY],
    ['reembed-rewritten-facts', '--apply', 1, /--apply needs --fact-kr clear\|keep/, DRY],
    ['reembed-rewritten-facts', '--apply --fact-kr clear', 0, /re-embedded 1 facts; fact_kr removed on 1; 0 changed[^]*fact_kr restored on 0 of 1 rewritten facts/],
    ['merge-singleton-categories', '', 0, /merge: 2 categories, 1 candidates \(<=1 facts\), sim>=0\.93 \[DRY_RUN\]\n  merge "Small" \(1f\) → "Large"[^]*dry run: nothing changed\. --apply merges the 1 category/, DRY],
    ['merge-singleton-categories', '--apply --dry-run', 1, /--apply cannot be used with --dry-run or DRY_RUN=1/, DRY],
    ['merge-singleton-categories', '--apply', 1, /--apply cannot be used with --dry-run or DRY_RUN=1/, DRY, { DRY_RUN: '1' }],
    ['merge-singleton-categories', '--apply', 0, /MERGE_MAX_FACTS=0: 1 is used[^]*merged 1 categories, reassigned 1 facts\. categories 2 → 1/, undefined, { MERGE_MAX_FACTS: '0' }],
    ['backfill-category-embeddings', '', 0, /1 to build \(1 already indexed\)\n.*done \(1 built, 2 total indexed\)/],
    ['measure-det-gate', '2', 0, /samples: 2\nthreshold \| fired/, DRY],
    ['translate-facts', '', 0, /TRANSLATE_CONCURRENCY=0: 1 is used[^]*Found 3 untranslated facts\nTranslated batch 1\/1 \(2 facts\) \[done 1\/1\]\nDone\. Remaining untranslated: 1/, undefined, { TRANSLATE_CONCURRENCY: '0' }],
  ];
  let bytes: Buffer;
  it.each(COMMANDS.map(([script, args, status], i) => [script, args, status, i] as const))('%s %s ends with %i', (_script, _args, _status, i) => {
    bytes ??= world();
    const [script, args, status, said, written, env] = COMMANDS[i];
    // The three ways to say where the database is: every command opens the same file.
    const { index, dbFile, dir } = machine();
    fs.mkdirSync(index);
    const file = i % 3 === 0 ? dbFile : path.join(dir, 'elsewhere.sqlite');
    fs.writeFileSync(file, bytes);
    const where = [{}, { MEMORY_BANK_DB_PATH: file }, { TEST_DB_PATH: file }][i % 3];
    const answer = '{"1": "하나", "3": "셋"}';
    const ran = runNode(`scripts/${script}.mjs`, args.split(' ').filter(Boolean), { env: { ...where, ...env }, answer });
    const texts = [ran.out + ran.err, ran.err + ran.out];
    expect([ran.status, texts.some((text) => said.test(text)) || texts[0]]).toEqual([status, true]);
    expect(fs.readFileSync(file).equals(bytes)).toBe(written === DRY);
  });

  const anySetting = fc.oneof(
    fc.constantFrom(undefined, '', '0', '-1', '1.5', '1e3', 'abc', '5abc', ' 5 ', 'Infinity', 'NaN', '５', '99999999999999999999'),
    fc.nat(40).map(String), fc.double({ min: 0, max: 30 }).map(String), fc.string(),
  );
  forAll('a number that is set is used if it is one within the bounds; otherwise one that is, and it is said', [anySetting, fc.boolean()], (raw, whole) => {
    const said = vi.spyOn(console, 'error').mockReset().mockReturnValue(undefined);
    const used = numberSetting('N', raw, { fallback: 5, min: 1, max: 20, whole });
    const isGood = /^\d+(\.\d+)?$/.test(raw ?? '') && Number(raw) >= 1 && Number(raw) <= 20 && (!whole || Number.isInteger(Number(raw)) && !raw!.includes('.'));
    expect(used >= 1 && used <= 20 && (!whole || Number.isInteger(used))).toBe(true);
    if (isGood) expect(used).toBe(Number(raw));
    if (!raw) expect(used).toBe(5);
    expect(said.mock.calls.length > 0).toBe(Boolean(raw) && String(used) !== raw);
    said.mockRestore();
  }, { runs: 300 });
});
