/**
 * Which turns of a session are extracted and by whom, what is stored of the replies, and what the log says afterwards.
 * monotonicity-ok: the fifteen named states of the log are every row of it in one test now, and two examples are part of a property.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import Database from 'better-sqlite3';
import { ClaimLostError, claimSession, SessionExcludedError, type SessionClaim } from '../src/extraction-claim.js';
import {
  buildExtractionPrompt, classifyExtractionFailure, isSubstantiveExchange, MAX_CALLS, normalizeFactText, runFactExtraction, selectFactsAcrossBatches,
  selectSpreadBatches, sessionFactCap, type ExtractionRunResult,
} from '../src/fact-extractor.js';
import { LlmRefusalError } from '../src/llm-error-class.js';
import { getExtractionConfig, isExcludedProjectPath, pendingExtractionCoreQuery, type ExtractionConfig } from '../src/pending-extraction.js';
import { exchangeProjectKeys } from '../src/project-canon.js';
import { markSessionExcluded } from '../src/session-exclusion.js';
import { during } from './kit/embeddings.js';
import { explore, note, sharedDb, type Exploration, type View } from './kit/interleave.js';
import { model } from './kit/llm.js';
import { everyList, forAll } from './kit/property.js';
import { emptyDb, REPO, tempDir } from './kit/world.js';

vi.mock('../src/llm.js', async (real) => ({ ...(await real<object>()), callHaiku: (await import('./kit/llm.js')).callHaiku }));
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.mock('../src/ontology-classifier.js', () => ({ classifyAndLinkFacts: async () => {} }));
vi.mock('node:crypto', async () => (await import('./kit/interleave.js')).cryptoModule);
vi.mock('crypto', async () => (await import('./kit/interleave.js')).cryptoModule);

type Db = Database.Database;
const SID = 'the-session';
const SECRET = '/x/secret'; // the folder that is not extracted
const minutesAgo = (n: number): string => new Date(Date.now() - n * 60_000).toISOString();

interface Row { id: string; name?: string; q?: string; cwd?: string | null; at?: string; side?: boolean; sid?: string | null; project?: string; file?: string }
let line = 0;
/** Turns as the index holds them. The question names the turn, so that a prompt shows which turns are in it. */
function addTurns(db: Db, ...rows: Row[]): void {
  const insert = db.prepare(`INSERT INTO exchanges (id, user_message, assistant_message, cwd, timestamp, is_sidechain, session_id, project,
    archive_path, line_start, line_end, last_indexed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`);
  for (const { id, name = id, q = `What about matter ${name}?`, cwd = '/proj', at = minutesAgo(600 - line), side, ...of } of rows) {
    const { sid = SID, project = '-proj', file = '/a.jsonl' } = of;
    insert.run(id, q, `Matter ${name} is settled.`, cwd, at, side ? 1 : 0, sid, project, file, ++line, Date.now() - 1e8 + line);
  }
}
const turnsIn = (prompt: string): string[] => [...prompt.matchAll(/matter (\w+)\?/g)].map((m) => m[1]);
const factAbout = (turn: string) => ({ fact: `The team settled matter ${turn}`, category: 'decision', scope_type: 'project', confidence: 0.9 });
type Outcome = 'ok' | 'empty' | 'refused' | 'outage' | 'odd' | 'broken';
/** The reply to a prompt: a fact for every turn in it, none, or one of the ways to fail. */
const reply = (outcome: Outcome, prompt: string): string | object | Error => ({
  ok: turnsIn(prompt).map(factAbout), empty: [], refused: new LlmRefusalError(), outage: new Error('503 overloaded'), odd: new Error('it went wrong'),
  broken: 'I could not find a list',
})[outcome];

interface LogRow {
  processed_at: string; extracted: number; saved: number; dropped_batches: number;
  claim_owner: string | null; seen_exchanges: number | null; seen_versions: string | null;
}
const logRow = (db: Db, sid = SID) => db.prepare('SELECT * FROM extraction_log WHERE session_id = ?').get(sid) as LogRow | undefined;
const setLog = (db: Db, row: Partial<LogRow>, sid = SID): void => {
  const full = { session_id: sid, processed_at: minutesAgo(0), extracted: 0, saved: 0, ...row };
  const columns = Object.keys(full);
  db.prepare(`INSERT OR REPLACE INTO extraction_log (${columns.join(', ')}) VALUES (${columns.map((column) => `@${column}`).join(', ')})`).run(full);
};
let schema: string[] | undefined;
/** A database in which this code has been at work, with only the tables that extraction touches: small, and so fast to copy. */
function usedDb(...turns: string[]): Db {
  const wanted = `SELECT sql FROM sqlite_master WHERE type = 'table' AND name IN ('exchanges', 'facts', 'extraction_log')`;
  schema ??= emptyDb().prepare(wanted).pluck().all() as string[];
  const db = new Database(':memory:');
  for (const sql of [...schema, 'CREATE INDEX idx_session_id ON exchanges(session_id)']) db.exec(sql);
  for (const table of ['vec_facts', 'vec_facts_kr']) db.exec(`CREATE TABLE ${table} (id TEXT, embedding BLOB)`);
  claimSession(db, 'nobody', 'hook');
  db.transaction(() => addTurns(db, ...turns.map((id) => ({ id }))))();
  return db;
}
const facts = (db: Db): string[] => db.prepare('SELECT fact FROM facts ORDER BY rowid').pluck().all() as string[];
const pendingRows = (db: Db, cfg: ExtractionConfig = { minExchanges: 1, excludeProjects: [], quietMinutes: 0 }, sessionId?: string) => {
  const { sql, params } = pendingExtractionCoreQuery(cfg, { sessionId });
  return db.prepare(`${sql} ORDER BY sid`).all(...params) as Array<{ sid: string }>;
};
const pending = (...of: Parameters<typeof pendingRows>): string[] => pendingRows(...of).map(({ sid }) => sid);
type Variant = 'hook' | 'worker';
type Result = Partial<ExtractionRunResult> & { failed?: string };
const extract = (db: Db, variant: Variant = 'hook', project: string | null = '/proj'): Promise<Result> => {
  model.asked.length = 0;
  return runFactExtraction(db, SID, project, undefined, { claimVariant: variant }).catch((error) => ({ failed: classifyExtractionFailure(error) }));
};

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('BACKFILL_EXCLUDE_PROJECTS', SECRET);
  model.answer = (prompt) => reply('ok', prompt);
  during.embedding = undefined;
});

describe('runs that meet at one session', () => {
  /** At every moment: no fact is there twice, and a session is not said to be done while facts of it are missing. */
  function always({ db, done }: View): void {
    db((d) => {
      const [found, row] = [facts(d), logRow(d)];
      if (new Set(found).size < found.length) throw new Error(`twice: ${found.join(' | ')}`);
      const read = row && row.extracted > 0 ? JSON.parse(row.seen_versions!).doneTexts.length : found.length;
      if (found.length !== read) throw new Error(`${found.length} facts of ${read} turns`);
      if (done.has(91) && row?.extracted !== -5) throw new Error('the opt-out is gone');
    });
  }
  /** When everybody is gone: one run finished each turn, and what none has finished is waiting, unless the user or three failures say otherwise. */
  function finally_({ db, dead, notes, done }: View, outcomes: Record<number, Outcome>): void {
    const read: string[] = [];
    for (const [pid, result] of done as Map<number, Result | undefined>) {
      const asked = notes.flatMap(([asker, turns]) => (asker === pid ? turns as string[] : []));
      if (result?.skipped && result.skipped !== 'excluded_marker') expect([result.skipped === 'claim_error', asked]).toEqual([false, []]);
      if (result?.failed) expect(['handoff', { outage: 'provider_transient', broken: 'internal' }[outcomes[pid] as string]]).toContain(result.failed);
      if (result && !result.skipped && !result.failed) read.push(...asked);
    }
    expect(new Set(read).size, `finished: ${read}`).toBe(read.length);
    db((d) => {
      if (dead.length > 0) d.exec(`UPDATE extraction_log SET processed_at = '2020-01-01' WHERE extracted = -3`);
      const known = new Set([...read, ...facts(d).map((fact) => fact.split(' ').at(-1)!)]);
      const isLeft = known.size < (d.prepare('SELECT COUNT(*) FROM exchanges').pluck().get() as number);
      // For rows that were only indexed again the session is taken once more. Then the log knows them, and nobody was asked.
      if (!isLeft && pending(d).length > 0) expect(claimSession(d, SID, 'worker')).toBe('no_new_exchanges');
      expect(pending(d).includes(SID)).toBe(isLeft && ![-5, -2].includes(logRow(d)?.extracted ?? 0));
    });
  }
  /** `outcomes` says how the model treats each process (default: it answers). */
  const meet = (name: string, prepare: () => Db | Promise<Db>, processes: Exploration['processes'], outcomes: Record<number, Outcome> = {}, crashes = 0) =>
    it(name, async () => {
      const db = (await prepare()).serialize();
      model.answer = (prompt) => {
        note(turnsIn(prompt));
        return reply(outcomes[process.pid] ?? 'ok', prompt);
      };
      const { states } = await explore({ processes, db, nowMs: Date.now(), check: always, atEnd: (view) => finally_(view, outcomes), crashes });
      expect(states).toBeGreaterThan(20);
    }, 180_000);

  const run = (pid: number, variant: Variant) => ({ pid, run: () => extract(sharedDb(), variant) });
  const step = (pid: number, change: (db: Db) => void) => ({ pid, run: () => { change(sharedDb()); } });
  const both = [run(1, 'hook'), run(2, 'worker')];
  const leaseEnds = step(90, (db) => { db.exec(`UPDATE extraction_log SET processed_at = datetime('now', '-31 minutes') WHERE extracted = -3`); });
  const newSession = () => usedDb('a', 'b');
  const after = (change: (db: Db) => unknown) => async () => {
    const db = newSession();
    await change(db);
    return db;
  };
  const grown = after(async (db) => {
    await extract(db);
    addTurns(db, { id: 'c' });
  });
  const oldLog = after((db) => {
    const added = ['claim_owner', 'dropped_batches', 'seen_exchanges', 'seen_last', 'seen_versions'];
    for (const column of added) db.exec(`ALTER TABLE extraction_log DROP COLUMN ${column}`);
  });
  const twiceFailed = after((db) => setLog(db, { extracted: -4, saved: 2 }));
  meet('two hooks', newSession, [run(1, 'hook'), run(2, 'hook')]);
  meet('hook and backfill, one dies, a claim runs out', newSession, [...both, leaseEnds], {}, 1);
  meet('nothing worth storing, a claim runs out', newSession, [...both, leaseEnds], { 1: 'empty', 2: 'empty' });
  meet('an outage at the first, the second does it', newSession, [...both, leaseEnds], { 1: 'outage' });
  meet('new turns after a completion, an outage', grown, [...both, leaseEnds], { 1: 'outage' });
  meet('new turns after a completion, one dies', grown, [run(1, 'hook'), run(2, 'hook')], {}, 1);
  meet('a turn is indexed meanwhile', newSession, [...both, step(92, (db) => addTurns(db, { id: 'late' }))]);
  const rebuild = { pid: 93, run: () => {
    sharedDb().exec(`DELETE FROM exchanges WHERE id = 'a'`);
    addTurns(sharedDb(), { id: 'a' });
  } };
  meet('a rebuild empties the index and fills it again meanwhile', newSession, [...both, rebuild]);
  meet('new turns after a completion, a rebuild', grown, [run(1, 'worker'), rebuild]);
  meet('the third failure is the last', twiceFailed, [run(1, 'worker'), run(2, 'worker')], { 1: 'broken', 2: 'broken' });
  meet('the user opts out meanwhile', newSession, [...both, step(91, (db) => markSessionExcluded(db, SID))], { 2: 'outage' });
  meet('a log from before the claims', oldLog, both);
});

describe('a run on every row of the log', () => {
  /** How a row tells how many of the turns a and b were read: by their versions, by their number as 1.9 did, or by its date as builds before that. */
  const READ = [['told', 1], ['told', 2], ['put off', 2], ['counted', 1], ['counted', 2], ['told, then counted', 2], ['dated', 2]] as const;
  interface Case { extracted?: number; saved: number; isHeld: boolean; hasDate: boolean; how: string; n: number; variant: Variant; outcome: Outcome }
  /** The rules once more, apart from the code: does the session wait for the backfill? */
  function waits({ extracted, saved, isHeld, how, n }: Case): boolean {
    if (extracted === -5 || (extracted === -3 && isHeld)) return false;
    if (extracted === undefined || extracted === -3) return true;
    return extracted === -4 ? saved < 3 : how !== 'dated' && n < 2;
  }
  /** And what comes of a run? `row`: what the log says then, if not the same as before. */
  function expected(session: Case): { result: string; asked?: string[]; row?: Partial<LogRow> } {
    const { extracted, saved, isHeld, hasDate, how, n, variant, outcome } = session;
    if (extracted === -5) return { result: 'excluded_marker' };
    if ((extracted === -3 && isHeld) || (variant === 'worker' && !waits(session))) return { result: 'claim_not_acquired' };
    const finished = extracted !== undefined && extracted >= -2;
    const isTold = how !== 'dated' || (finished && extracted > -2 && hasDate);
    if (finished && isTold && n === 2) return { result: 'no_new_exchanges' };
    const attempts = { [-3]: saved + 1, [-4]: saved }[extracted!] ?? 0;
    if (attempts >= 3) return { result: 'retries_exhausted', row: { extracted: -2, saved: 0 } };
    const read = isTold && how !== 'put off' ? n : 0;
    const asked = ['a', 'b'].slice(read);
    const count = asked.length;
    if (count === 0 || outcome === 'ok') return { asked, result: `saved ${count}`, row: { extracted: count, saved: count, dropped_batches: 0 } };
    if (outcome === 'refused') return { asked, result: 'saved 0', row: { extracted: 0, saved: 0, dropped_batches: 1 } };
    if (outcome === 'broken') return { asked, result: 'internal', row: attempts === 2 ? { extracted: -2, saved: 0 } : { extracted: -4, saved: attempts + 1 } };
    return { asked, result: 'provider_transient', row: finished && extracted > -2 ? { extracted: -4, saved: 0 } : undefined };
  }
  it('whether the session waits, what is asked, what comes back and what the log says then', async () => {
    const plain = (n: number): string => minutesAgo(n).replace('T', ' ').slice(0, 19); // as SQLite writes a time
    const held = [minutesAgo(0), minutesAgo(29), plain(29)]; // times of a claim whose owner may be alive
    const times = [...held, minutesAgo(31), plain(31), minutesAgo(-600), 'garbage', ''];
    const finished = usedDb('a', 'b');
    await extract(finished);
    const { done } = JSON.parse(logRow(finished)!.seen_versions!) as { done: string[] };
    for (const extracted of [undefined, -5, -4, -3, -2, -1, 0, 2]) for (const saved of [0, 1, 2, 3]) for (const at of times) for (const [how, n] of READ) {
      const saysNothing = (saved > 0 && extracted !== -3 && extracted !== -4) || (at !== times[0] && extracted !== -3 && how !== 'dated');
      if (saysNothing || (extracted === undefined && how !== 'dated')) continue; // the same as another case
      for (const variant of ['hook', 'worker'] as const) for (const outcome of ['ok', 'refused', 'outage', 'broken'] as const) {
        const db = usedDb('a', 'b');
        const told = { told: done.slice(0, n), 'told, then counted': done.slice(0, 1) }[how as string];
        const seen = how === 'put off' ? { done: [], deferred: done } : told && { done: told, deferred: [] };
        const known = { seen_exchanges: how === 'dated' ? null : n, seen_versions: seen ? JSON.stringify(seen) : null };
        if (extracted !== undefined) setLog(db, { extracted, saved, processed_at: at, claim_owner: 'other', ...known });
        const before = logRow(db);
        const session = { extracted, saved, isHeld: held.includes(at), hasDate: !Number.isNaN(Date.parse(at)), how, n, variant, outcome };
        const { result, asked = [], row } = expected(session);
        const about = JSON.stringify({ ...session, at });
        expect([pending(db), pending(db, undefined, SID)], about).toEqual(waits(session) ? [[SID], [SID]] : [[], []]);
        model.answer = (prompt) => reply(outcome, prompt);
        const { failed, skipped, saved: stored } = await extract(db, variant);
        expect([failed ?? skipped ?? `saved ${stored}`, model.asked.flatMap(({ text }) => turnsIn(text))], about).toEqual([result, asked]);
        const noted = result === 'no_new_exchanges' ? { ...before, seen_exchanges: 2, seen_last: 'b', seen_versions: expect.any(String) } : before;
        expect(logRow(db), about).toEqual(row ? expect.objectContaining({ ...row, claim_owner: null }) : noted);
        expect(facts(db), about).toEqual(outcome === 'ok' ? asked.map((id) => factAbout(id).fact) : []);
      }
    }
  }, 180_000);

  it('a run that has lost the session changes nothing any more, whatever it does and whatever became of the session', () => {
    for (const late of ['renew', 'complete', 'fail', 'release'] as const) for (const extracted of [undefined, -5, -4, -3, -2, 0, 2]) {
      const db = usedDb('a', 'b');
      const claim = claimSession(db, SID, 'hook') as SessionClaim;
      db.exec('DELETE FROM extraction_log');
      if (extracted !== undefined) setLog(db, { extracted, claim_owner: 'other' });
      const before = logRow(db);
      const act = (): unknown => claim[late](1, 1, 0);
      if (late === 'fail' || late === 'release') act();
      else expect(act, `${late}, ${extracted}`).toThrow(extracted === -5 ? SessionExcludedError : ClaimLostError);
      expect(logRow(db), `${late}, ${extracted}`).toEqual(before);
    }
  });

  it('an opted-out row survives what older builds do to the log', () => {
    const held = `extraction_log.extracted = -3 AND datetime(extraction_log.processed_at) > datetime('now', '-30 minutes')`;
    const writes = [`, claim_owner = excluded.claim_owner WHERE NOT (${held})`, ', claim_owner = NULL', ' WHERE extraction_log.extracted <> -3'];
    for (const to of [-4, -3, -2, 0, 5]) for (const write of writes) for (const from of [-5, -4, 3]) {
      const db = usedDb();
      setLog(db, { extracted: from });
      const { changes } = db.prepare(`INSERT INTO extraction_log (session_id, processed_at, extracted, saved, claim_owner) VALUES (?, '2026-01-01', ?, 0, 'old')
        ON CONFLICT(session_id) DO UPDATE SET processed_at = excluded.processed_at, extracted = excluded.extracted, saved = 0${write}`).run(SID, to);
      expect([changes, logRow(db)!.extracted]).toEqual(from === -5 ? [0, -5] : [1, to]);
    }
  });
});

describe('which sessions wait', () => {
  const anyTurn = fc.record({
    cwd: fc.constantFrom(SECRET, `${SECRET}/deep`, `${SECRET}-other`, '/proj', null, '/tmp/t1/memory-bank-llm'), side: fc.boolean(),
    age: fc.constantFrom(5, 59, 61, 500, -0.5, -9000, null), // of a clock that was ahead; null: a time nobody can read
  }).map((turn) => ({ ...turn, at: turn.age === null ? 'garbage' : minutesAgo(turn.age) }));
  const SIDS = ['', '%', "it's", 's_'];
  const anyConfig = fc.record({
    minExchanges: fc.integer({ min: 1, max: 3 }), quietMinutes: fc.constantFrom(0, 60),
    excludeProjects: fc.constantFrom<string[]>([], [SECRET], [SECRET, '/proj']),
  });
  forAll('a session waits when enough of its own turns are quiet, whatever else is in the index', [
    fc.array(fc.array(anyTurn, { maxLength: 5 }), { maxLength: 4 }), fc.array(anyTurn, { maxLength: 3 }), anyConfig,
  ], (sessions, strays, cfg) => {
    const db = usedDb();
    [...sessions, strays].forEach((turns, i) => addTurns(db, ...turns.map(({ cwd, side, at }, k) => (
      { id: `s${i}x${k}`, sid: turns === strays ? null : SIDS[i], cwd, side, at }))));
    const isExcluded = (cwd: string | null) => cfg.excludeProjects.some((folder) => cwd === folder || cwd?.startsWith(`${folder}/`) === true);
    for (const { cwd } of [...sessions.flat(), ...strays]) expect(isExcludedProjectPath(cwd, cfg)).toBe(isExcluded(cwd));
    const want = sessions.flatMap((turns, i) => {
      const own = turns.filter(({ side, cwd }) => !side && !isExcluded(cwd));
      const isInUse = cfg.quietMinutes > 0 && own.some(({ age }) => age !== null && age > -1 && age < cfg.quietMinutes);
      const waits = own.length >= cfg.minExchanges && !isInUse && !turns.some(({ cwd }) => cwd?.endsWith('/memory-bank-llm'));
      return waits ? [{ sid: SIDS[i], ts: own.map(({ at }) => at).sort().at(-1), n: own.length }] : [];
    });
    expect([pendingRows(db, cfg), sessions.flatMap((_, i) => pendingRows(db, cfg, SIDS[i]))]).toEqual([want, want]);
  }, { runs: 300 });

  it('one session is asked about without a look at the turns of another', () => {
    for (const quietMinutes of [0, 60]) for (const excludeProjects of [[], [SECRET]]) {
      const { sql, params } = pendingExtractionCoreQuery({ minExchanges: 2, quietMinutes, excludeProjects }, { sessionId: SID });
      const plan = emptyDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
      const ofTurns = plan.map(({ detail }) => detail).filter((step) => /^(?:SCAN|SEARCH) (?:exchanges|e|own)\b/.test(step));
      expect(ofTurns).toEqual(Array(4).fill(expect.stringMatching(/\((?:session_id|rowid)=\?\)$/)));
    }
  });

  const anySetting = fc.oneof(
    fc.integer({ min: -5, max: 12_000 }).map(String), fc.constantFrom('', ' 7 ', '1e3', '12.9', 'abc', '0x10', '９', '1; DROP TABLE facts'), fc.string(),
  );
  forAll('a setting nobody can read is the default, and none gets into the query', [anySetting, anySetting, fc.anything()], (min, quiet, given) => {
    vi.stubEnv('BACKFILL_MIN_EXCHANGES', min);
    vi.stubEnv('BACKFILL_QUIET_MINUTES', quiet);
    const read = (text: string, lowest: number, highest: number, otherwise: number) => {
      const n = /^\d+$/.test(text.trim()) ? Number(text) : -1;
      return n >= lowest && n <= highest ? n : otherwise;
    };
    vi.stubEnv('BACKFILL_EXCLUDE_PROJECTS', `${SECRET}// , /other`);
    const excludeProjects = [SECRET, '/other'];
    expect(getExtractionConfig()).toEqual({ minExchanges: read(min, 1, 1000, 2), quietMinutes: read(quiet, 0, 10_080, 60), excludeProjects });
    const cfg = { minExchanges: given as number, quietMinutes: given as number, excludeProjects: [] };
    expect(pending(usedDb(), cfg)).toEqual([]);
    const numbered = [0, 60, given as number].map((quietMinutes) => pendingExtractionCoreQuery({ ...cfg, quietMinutes }).sql.replace(/\d+/g, '#'));
    expect(numbered.slice(0, 2)).toContain(numbered[2]);
  }, { runs: 300 });
});

describe('a session over its runs', () => {
  const outcomes = fc.array(fc.constantFrom<Outcome>('ok', 'ok', 'ok', 'refused', 'outage', 'odd', 'broken'), { minLength: 1, maxLength: 3 });
  const anyStep = fc.oneof(
    { weight: 3, arbitrary: fc.record({ add: fc.array(fc.constantFrom('plain', 'plain', 'plain', 'trivial', 'excluded'), { minLength: 1, maxLength: 9 }) }) },
    { weight: 1, arbitrary: fc.record({ replace: fc.nat(30) }) },
    { weight: 4, arbitrary: fc.record({ calls: fc.integer({ min: 1, max: 3 }), outcomes, variant: fc.constantFrom<Variant>('hook', 'hook', 'worker') }) },
  );
  const KINDS: Record<string, Partial<Row>> = { plain: {}, trivial: { q: 'thanks!' }, excluded: { cwd: `${SECRET}/sub` } };
  /** The rules once more: what a run asks, of the turns that are not done, and what is left for the next one. */
  function planned(open: string[], putOff: Set<string>, calls: number): string[][] {
    const fresh = open.filter((id) => !putOff.has(id));
    const again = open.filter((id) => putOff.has(id)).slice(0, Math.max(0, calls * 5 - fresh.length));
    const ids = open.filter((id) => fresh.includes(id) || again.includes(id));
    return selectSpreadBatches(ids.flatMap((_, i) => (i % 5 === 0 ? [ids.slice(i, i + 5)] : [])), calls);
  }
  forAll('every version of a turn goes to the model once, unless its run failed: new ones first, then what was put off', [
    fc.array(anyStep, { minLength: 4, maxLength: 14 }),
  ], async (steps) => {
    const db = usedDb();
    const turns: Array<Row & { plain: boolean }> = [];
    const done = new Set<string>();
    const stored: string[] = [];
    let putOff = new Set<string>();
    let failures = 0, finished = false, completed = false, n = 0;
    let known = new Set<string>(); // what the log names, done or put off, when it says that the session is finished
    for (const step of steps) {
      if ('add' in step) {
        const rows = step.add.map((kind) => ({ id: `t${++n}`, plain: kind === 'plain', at: minutesAgo(9000 - n), ...KINDS[kind] }));
        addTurns(db, ...rows);
        turns.push(...rows);
      } else if ('replace' in step) { // the turn went on: another id, a longer answer
        const turn = turns[step.replace % (turns.length || 1)];
        if (!turn) continue;
        db.prepare('DELETE FROM exchanges WHERE id = ?').run(turn.id);
        turn.id = `t${++n}`;
        addTurns(db, turn);
      } else {
        vi.stubEnv('MEMORY_BANK_MAX_EXTRACT_CALLS', String(step.calls));
        const outcomeOf = (call: number): Outcome => step.outcomes[call % step.outcomes.length];
        model.answer = (prompt) => reply(outcomeOf(model.asked.length - 1), prompt);
        const isAsBefore = finished && turns.every(({ id }) => known.has(id));
        expect(pending(db)).toEqual(turns.length > 0 && !isAsBefore ? [SID] : []);
        const result = await extract(db, step.variant);
        const asked = model.asked.map(({ text }) => turnsIn(text));
        if (turns.length === 0 || isAsBefore) {
          const reason = step.variant === 'worker' ? 'claim_not_acquired' : 'no_new_exchanges';
          expect([asked, result.skipped]).toEqual([[], turns.length === 0 ? 'not_indexed' : reason]);
          continue;
        }
        const open = turns.filter(({ id, plain }) => plain && !done.has(id)).map(({ id }) => id);
        const plan = planned(open, putOff, step.calls);
        const failed = plan.findIndex((_, i) => ['outage', 'odd', 'broken'].includes(outcomeOf(i)));
        expect(asked).toEqual(failed < 0 ? plan : plan.slice(0, failed + 1));
        const rest = new Set(open.filter((id) => !plan.flat().includes(id)));
        const all = new Set(turns.map(({ id }) => id));
        if (failed < 0) {
          const answered = plan.filter((_, i) => outcomeOf(i) === 'ok').flat();
          expect(result).toMatchObject({ extracted: answered.length, saved: answered.length });
          stored.push(...answered.map((id) => factAbout(id).fact));
          plan.flat().forEach((id) => done.add(id));
          [putOff, failures, finished, completed, known] = [rest, 0, true, true, all];
        } else if (outcomeOf(failed) === 'broken') {
          expect(result).toEqual({ failed: 'internal' });
          [putOff, finished, completed] = [rest, false, false];
          if (++failures === 3) [putOff, failures, finished, known] = [new Set(open), 0, true, all];
        } else {
          expect(result).toEqual({ failed: 'provider_transient' });
          if (completed) [putOff, finished, completed] = [rest, false, false]; // it waits for the backfill now
        }
      }
      expect(facts(db)).toEqual(stored);
    }
  }, { runs: 200 });
});

describe('a session whose turns come and go', () => {
  const step = fc.oneof(
    fc.record({ says: fc.array(fc.nat(40), { minLength: 1, maxLength: 5 }) }), // which matters; the same words may be said again
    fc.record({ clear: fc.array(fc.nat(40), { minLength: 1, maxLength: 9 }) }), // a rebuild is emptying the index
    fc.record({ fill: fc.constantFrom('here', 'at another place', 'at another place too') }),
    fc.record({ goesOn: fc.nat(40) }), // a turn gets one more tool call: another id, the same words
    { weight: 2, arbitrary: fc.record({ run: fc.constantFrom<Variant>('hook', 'worker') }) },
  );
  forAll('is asked about once for each of them, whatever of it is in the index at the time, and at whatever places the archive was', [
    fc.array(step, { minLength: 3, maxLength: 11 }),
  ], async (steps) => {
    const db = usedDb();
    const said: string[] = [];
    const asked: string[] = [];
    const toolCalls: Record<number, number> = {};
    let place = 0;
    const idOf = (i: number): string => `at${place}n${i}with${toolCalls[i] ?? 0}`;
    const isThere = db.prepare('SELECT 1 FROM exchanges WHERE id = ?');
    const remove = (i: number) => db.prepare('DELETE FROM exchanges WHERE id = ?').run(idOf(i));
    const fill = (from = 0): void => said.forEach((name, i) => {
      if (i >= from && !isThere.get(idOf(i))) addTurns(db, { id: idOf(i), name, at: minutesAgo(600 - i), file: `/archive${place}/a.jsonl` });
    });
    const run = async (variant: Variant): Promise<void> => {
      await extract(db, variant);
      asked.push(...model.asked.flatMap(({ text }) => turnsIn(text)));
    };
    for (const one of steps) {
      if ('says' in one) fill(said.push(...one.says.map((n) => `m${n}`)) - one.says.length);
      else if ('clear' in one) one.clear.forEach(remove);
      else if ('run' in one) await run(one.run);
      else if ('goesOn' in one) {
        const i = one.goesOn % (said.length || 1);
        remove(i);
        toolCalls[i] = (toolCalls[i] ?? 0) + 1;
        fill(i);
      } else {
        if (one.fill === 'at another place') db.exec('DELETE FROM exchanges');
        if (one.fill !== 'here') place++;
        fill();
      }
    }
    fill();
    for (let runs = 0; runs < 2 && pending(db).length > 0; runs++) await run('worker');
    const times = (list: string[], name: string): number => list.filter((other) => other === name).length;
    const wrong = said.filter((name) => times(asked, name) < 1 || times(asked, name) > times(said, name));
    expect([pending(db), wrong], asked.join(' ')).toEqual([[], []]);
  }, { runs: 200 });
});

describe('what is stored of the replies', () => {
  const token = ['ghp', '4fQ9xT2mZ7kL0pW8sR3vB6nY1cD5hJ7gA2eU'].join('_'); // made up
  type Item = { kind: 'fact' | 'spoilt' | 'refused' | 'secret'; item: unknown; reason?: string };
  const whole = { category: 'decision', scope_type: 'project', confidence: 0.9 };
  /** The same number makes the same sentence, however it is written. */
  const good = fc.record({
    n: fc.nat(99), gap: fc.constantFrom(' ', '  ', '\n'), end: fc.constantFrom('', '.', ' ', '!', ' .', '。\n'), loud: fc.boolean(),
    confidence: fc.constantFrom(1, 0.9, 0.8, 0.7, 0.7, 0.69), scope_type: fc.constantFrom('project', 'global'),
  }).map(({ n, gap, end, loud, ...rest }): Item => {
    const fact = `Service ${n}${gap}answers on port 80${end}`;
    return { kind: 'fact', item: { ...whole, fact: loud ? fact.toUpperCase() : fact, ...rest } };
  });
  const unsure = ['0.9', true, [0.9], null, undefined].map((confidence) => ({ ...whole, fact: 'Use the port 80 for it', confidence }));
  const spoilt = [...unsure, { fact: 'Use the port 81 for it', confidence: 1 }, { ...whole, fact: ' ' }, 'text', null];
  const bad = fc.constantFrom<Item>(
    ...spoilt.map((item): Item => ({ kind: 'spoilt', item, reason: 'unreadable-item' })),
    { kind: 'refused', item: { ...whole, fact: '...' }, reason: 'fact-punctuation-only' },
    { kind: 'refused', item: { ...whole, fact: 'Use port 82 for it', category: 'a|b|c' }, reason: 'category-template-syntax' },
    { kind: 'refused', item: { ...whole, fact: 'Use port 83 for it', scope_type: 'team' }, reason: 'invalid-scope' },
    { kind: 'secret', item: { ...whole, fact: `CI logs in with ${token}` } },
    { kind: 'secret', item: { ...whole, fact: 'CI logs in with a token', fact_kr: `CI 는 ${token} 로 로그인한다` } },
  );
  const anyReplies = (batches: number, items: number) => fc.array(fc.record({
    items: fc.array(fc.oneof({ weight: 4, arbitrary: good }, bad), { minLength: items, maxLength: 11 }),
    as: fc.constantFrom('a list', 'a list', 'a list', 'wrapped', 'a refusal'),
  }), { minLength: batches, maxLength: 6 });
  /** One from every batch, the surest first, round after round; where places run out, the surer and then the later go first. */
  function roundRobin<T extends { confidence: number }>(found: T[][], cap: number): T[] {
    const queues = found.map((of) => [...of].sort((a, b) => b.confidence - a.confidence));
    const kept = new Set<T>();
    while (kept.size < cap && queues.some((q) => q.length > 0)) {
      const round = queues.flatMap((q, batch) => (q.length > 0 ? [{ next: q.shift()!, batch }] : []));
      round.sort((a, b) => b.next.confidence - a.next.confidence || b.batch - a.batch);
      for (const { next } of round) if (kept.size < cap) kept.add(next);
    }
    return found.flat().filter((one) => kept.has(one));
  }
  forAll('the good facts of all batches, or nothing when one could not be read, and the claim is kept all the while', [
    fc.oneof(anyReplies(1, 0), anyReplies(4, 9)), // the second are more than there are places for
  ], async (replies) => {
    const sources = replies.map((_, b) => [0, 1, 2, 3, 4].map((k) => `b${b}k${k}`));
    const db = usedDb(...sources.flat());
    const almostLost = (): void => { // half an hour is a long time for one call or one vector
      expect(Date.now() - Date.parse(logRow(db)!.processed_at)).toBeLessThan(60_000);
      db.prepare('UPDATE extraction_log SET processed_at = ?').run(minutesAgo(29));
    };
    during.embedding = almostLost;
    model.answer = () => {
      almostLost();
      const { items, as } = replies[model.asked.length - 1];
      const list = items.map(({ item }) => item);
      return { 'a list': list, wrapped: { facts: list } }[as] ?? new LlmRefusalError();
    };
    const answers = replies.map(({ items, as }) => (as === 'a refusal' ? [] : items));
    const unread = answers.findIndex((items) => items.length > 0 && items.every(({ kind }) => kind === 'spoilt'));
    const result = await extract(db);
    if (unread >= 0) {
      expect([result, model.asked.length, facts(db)]).toEqual([{ failed: 'internal' }, unread + 1, []]);
      return;
    }
    const found = answers.map((items, batch) => items.filter(({ kind }) => kind === 'fact').map(({ item }) => item as { fact: string; confidence: number })
      .filter(({ confidence }) => confidence >= 0.7).map(({ fact, confidence }) => ({ fact, confidence, batch, key: fact.split(/\s/)[1] })));
    const isLast = (one: { key: string }): boolean => found.flat().findLast(({ key }) => key === one.key) === one; // said again: the last time counts
    const single = found.map((of) => of.filter(isLast));
    const kept = roundRobin(single, Math.min(60, Math.max(20, 5 * replies.length)));
    const rows = db.prepare('SELECT fact, source_exchange_ids AS sources, scope_project AS project, scope_type AS scope FROM facts ORDER BY rowid')
      .all() as Array<Record<string, string | null>>;
    expect(rows.map((row) => [row.fact, JSON.parse(row.sources!)])).toEqual(kept.map(({ fact, batch }) => [fact, sources[batch]]));
    expect(rows.every(({ project, scope }) => project === (scope === 'global' ? null : '/proj'))).toBe(true);
    const lost: Record<string, number> = {};
    for (const { reason } of answers.flat()) if (reason) lost[reason] = (lost[reason] ?? 0) + 1;
    const { rejectedInvalid = {}, rejectedSecrets = 0, truncated = 0, saved } = result;
    expect({ rejectedInvalid, rejectedSecrets, truncated, saved }).toEqual({
      rejectedInvalid: lost, rejectedSecrets: answers.flat().filter(({ kind }) => kind === 'secret').length,
      truncated: single.flat().length - kept.length, saved: kept.length,
    });
    expect(logRow(db)).toMatchObject({ saved: kept.length, dropped_batches: replies.filter(({ as }) => as === 'a refusal').length });
  }, { runs: 250 });

  const anyFound = fc.array(fc.array(fc.integer({ min: 70, max: 74 }), { maxLength: 9 }), { maxLength: 60 });
  forAll('the places of a session go round its batches', [anyFound, fc.integer({ min: 1, max: 70 })], (given, cap) => {
    const found = given.map((batch) => batch.map((confidence) => ({ confidence })));
    const chosen = selectFactsAcrossBatches(found, cap);
    expect(chosen).toEqual(roundRobin(found, cap));
    expect(chosen.length).toBe(Math.min(cap, found.flat().length));
    if (cap >= found.length) expect(found.every((batch) => batch.length === 0 || batch.some((one) => chosen.includes(one)))).toBe(true);
  }, { runs: 300, examples: everyList(everyList([70, 71], 2), 3).flatMap((found) => [1, 2, 3, 4, 5, 6, 7].map((cap): [number[][], number] => [found, cap])) });

  it('two sentences that differ only in how they end are one', () => {
    for (const text of everyList(['a', 'B', ' ', '.', '!', '。', '\n'], 5).map((signs) => signs.join(''))) {
      const key = normalizeFactText(text);
      if ([key, `${text} .`, `${text}\n`].some((other) => normalizeFactText(other) !== key)) throw new Error(JSON.stringify(text));
    }
    expect(normalizeFactText('Use  engine\nX. ')).toBe('use engine x');
  });

  it('for every number of batches and calls: different ones, in order, the first and the last among them, and a place for a fact of each', () => {
    for (let n = 1; n <= 1500; n++) {
      const batches = Array.from({ length: n }, (_, i) => i);
      for (let calls = 1; calls <= MAX_CALLS; calls++) {
        const chosen = selectSpreadBatches(batches, calls);
        const hasEnds = chosen[0] === 0 && (calls === 1 || chosen.at(-1) === n - 1);
        const inOrder = chosen.length === Math.min(n, calls) && chosen.every((b, i) => i === 0 || b > chosen[i - 1]);
        if (!hasEnds || !inOrder || sessionFactCap(chosen.length) < chosen.length) throw new Error(`${n} batches, ${calls} calls: ${chosen}`);
      }
    }
  });

  const anyLimit = fc.oneof(fc.integer({ min: 0, max: 99 }).map(String), fc.constantFrom('', ' 3 ', '1e3', '12.9', '-1', 'abc', '99999'));
  forAll('the number of calls is the setting, if that is a number, and never above the ceiling', [
    anyLimit, fc.constantFrom(1, 30, 61),
  ], async (limit, batches) => {
    vi.stubEnv('MEMORY_BANK_MAX_EXTRACT_CALLS', limit);
    const said = vi.mocked(console.error).mockClear();
    model.answer = () => [];
    await extract(usedDb(...Array.from({ length: batches * 5 }, (_, i) => `t${i}`)));
    const asked = /^\d+$/.test(limit.trim()) && Number(limit) > 0 ? Number(limit) : 12;
    expect(model.asked.length).toBe(Math.min(batches, asked, 60));
    expect(said.mock.calls.flat().some((text) => /above the ceiling — 60 of 61/.test(String(text)))).toBe(asked > 60 && batches > 60);
  }, { runs: 40, examples: [['99999', 61], ['60', 61], ['61', 61]] });
});

describe('what the model is shown', () => {
  const long = fc.tuple(fc.constantFrom('', 'x', 'xy'), fc.string({ unit: 'binary', minLength: 1, maxLength: 5 }), fc.integer({ min: 1, max: 900 }))
    .map(([before, piece, times]) => before + piece.repeat(times));
  forAll('a long message from both ends, a short one whole, and never half a character', [
    fc.array(fc.tuple(long, long), { minLength: 1, maxLength: 5 }),
  ], (turns) => {
    const whole = (part: string) => part.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
    const cut = (text: string): string => (text.length <= 2000 ? text : `${whole(text.slice(0, 500))}\n[…]\n${whole(text.slice(-1500))}`);
    const prompt = buildExtractionPrompt(turns.map(([user_message, assistant_message]) => ({ user_message, assistant_message })));
    expect(prompt).toBe(turns.map(([user, answer], i) => `### Exchange ${i + 1}\nUser: ${cut(user)}\nAssistant: ${cut(answer)}`).join('\n\n'));
    expect(prompt.isWellFormed()).toBe(true);
  }, { runs: 150, examples: [[[['😀'.repeat(1001), `x${'😀'.repeat(1001)}`]]]] });

  it('turns without anything to learn from are not sent', () => {
    const [short, long] = ['It is done.', 'x'.repeat(200)];
    const words = ['ok', 'Okay', 'yes', 'thanks', 'thank you', 'go', 'continue', '네', '넵', 'ㅇㅇ', '좋아요', '감사합니다', '해줘', '진행해줘', '계속'];
    for (const word of words) for (const end of ['', '.', '!!', '~', ' ']) {
      const turns = [[word + end, short], [word + end, long], [`${word} 포트는 8080 으로${end}`, short]];
      expect(turns.map(([user, answer]) => isSubstantiveExchange(user, answer)), word + end).toEqual([false, true, true]);
    }
    const harness = ['', '  ', '/clear', '/codex:review', '<command-name>x', '<local-command-stdout>x', '<local-command-caveat>x', 'Caveat: x'];
    expect(harness.some((user) => isSubstantiveExchange(user, long))).toBe(false);
    const answersToWhy = [79, 80].map((length) => isSubstantiveExchange('왜?', long.slice(0, length)));
    expect([...answersToWhy, isSubstantiveExchange('/clear 뒤에도 남나?', short)]).toEqual([false, true, true]);
  });
});

describe('where the facts of a session belong', () => {
  let home: string;
  /** Folders, and where the facts of a session in them belong: a linked worktree is part of its repository, unless that is excluded. */
  let belongs: Record<string, string>;
  beforeAll(() => {
    home = fs.realpathSync(tempDir('repos'));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' };
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=me', '-c', 'user.email=me@x.test', ...args], { cwd: home, env });
    for (const [repository, worktree] of [['app', 'of-app'], ['hidden', 'of-hidden']]) {
      git('init', '-q', repository);
      git('-C', repository, 'commit', '-q', '--allow-empty', '-m', 'x');
      git('-C', repository, 'worktree', 'add', '-q', path.join(home, worktree));
    }
    fs.mkdirSync(path.join(home, 'of-app/src'));
    const places = { app: 'app', 'app/docs': 'app/docs', 'of-app': 'app', 'of-app/src': 'app', 'of-hidden': 'of-hidden', gone: 'gone' };
    belongs = Object.fromEntries(Object.entries(places).map((names) => names.map((name) => path.join(home, name))));
  });
  forAll('to the folder most of its turns were in, of equal ones the last; a turn that does not say was where the session ended or its project is', [
    fc.array(fc.nat(7), { minLength: 1, maxLength: 7 }), fc.nat(5), fc.constantFrom('plain', 'hidden/sub'),
  ], async (folders, end, others) => {
    vi.stubEnv('BACKFILL_EXCLUDE_PROJECTS', path.join(home, 'hidden'));
    const [slug] = exchangeProjectKeys(path.join(home, others));
    const excluded = path.join(home, 'hidden/sub');
    const cwds = folders.map((i) => [...Object.keys(belongs), null, excluded][i]);
    const known = cwds.filter((cwd): cwd is string => cwd !== null && cwd !== excluded).reverse();
    const times = (cwd: string) => known.filter((other) => other === cwd).length;
    const main = known.find((cwd) => known.every((other) => times(other) <= times(cwd)));
    for (const [variant, project] of [['hook', Object.keys(belongs)[end]], ['worker', null]] as const) {
      const db = usedDb();
      addTurns(db, ...cwds.map((cwd, i) => ({ id: `t${i}`, cwd, project: slug })));
      addTurns(db, ...cwds.concat('more').map((_, i) => ({ id: `other${i}`, sid: 'another', cwd: path.join(home, others), project: slug })));
      const { scopeProject, skipped } = await extract(db, variant, project);
      const unsaid = project ?? path.join(home, others);
      const own = cwds.filter((cwd) => (cwd ?? unsaid) !== excluded).length;
      const want = belongs[main ?? unsaid] ?? unsaid;
      expect(new Set(db.prepare('SELECT scope_project FROM facts').pluck().all()), variant).toEqual(new Set(own > 0 ? [want] : []));
      expect([scopeProject, skipped]).toEqual([want === project ? undefined : want, own > 0 ? undefined : 'excluded_project']);
      expect(logRow(db)).toMatchObject({ extracted: own, claim_owner: null });
    }
  }, { runs: 80, examples: [[[6], 5, 'plain'], [[6], 0, 'hidden/sub'], [[7], 3, 'plain'], [[4], 4, 'plain']] });

  it('nowhere, when it was in a checkout of this plugin, wherever that is: unless the setting names other folders, nothing is asked', async () => {
    const { name, repository } = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
    const PACKAGES = { ours: { name, repository }, 'of the same name': { name, repository: { ...repository, url: 'https://x.test/y' } }, none: undefined };
    for (const [whose, json] of Object.entries(PACKAGES)) for (const below of ['', 'src', '.claude/worktrees/gone']) for (const setting of ['', ' , ', '/x']) {
      const checkout = path.join(tempDir('home'), 'any-name');
      fs.mkdirSync(path.join(checkout, 'src'), { recursive: true });
      if (json) fs.writeFileSync(path.join(checkout, 'package.json'), JSON.stringify(json));
      vi.stubEnv('BACKFILL_EXCLUDE_PROJECTS', setting);
      const want = whose === 'ours' && setting !== '/x' ? ['excluded_project', 0, []] : [undefined, 1, []];
      for (const variant of ['hook', 'worker'] as const) {
        const db = usedDb();
        addTurns(db, { id: 'a', cwd: path.join(checkout, below) });
        const { skipped } = await extract(db, variant, null);
        expect([skipped, model.asked.length, pending(db)], `${whose}, ${below}, ${setting}`).toEqual(want);
      }
    }
  });
});

it('whatever is read before it is written is read under the write lock', async () => {
  const said: string[] = [];
  const logs = [undefined, { extracted: 2, saved: 2, seen_exchanges: 1 }, { extracted: -4, saved: 2 }];
  for (const outcome of ['ok', 'empty', 'refused', 'outage', 'broken'] as const) for (const log of logs) {
    const db = new Database(usedDb('a', 'b').serialize(), { verbose: (sql) => said.push(String(sql)) });
    if (log) setLog(db, log);
    model.answer = (prompt) => reply(outcome, prompt);
    await extract(db, 'worker');
  }
  // Two transactions that begin by reading cannot both go on to write: SQLite refuses the second one at once, without waiting for the first.
  expect(new Set(said.filter((sql) => /^BEGIN/.test(sql)))).toEqual(new Set(['BEGIN IMMEDIATE']));
});
