/** The two programs that extract facts while nobody watches: what they do with a session, and that their log says so. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type Database from 'better-sqlite3';
import { backfillSessions, extractEndedSession } from '../src/extract-workers.js';
import { claimSession } from '../src/extraction-claim.js';
import { pendingExtractionCoreQuery } from '../src/pending-extraction.js';
import { markSessionExcluded } from '../src/session-exclusion.js';
import type { PreindexResult } from '../src/session-preindex.js';
import { model } from './kit/llm.js';
import { forAll } from './kit/property.js';
import { turn } from './kit/transcript.js';
import { emptyDb, jsonLines, machine, putFile, REPO, runNode, tempDir, type Machine } from './kit/world.js';

vi.mock('../src/llm.js', async (real) => ({ ...(await real<object>()), callHaiku: (await import('./kit/llm.js')).callHaiku }));
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.mock('../src/ontology-classifier.js', () => ({ classifyAndLinkFacts: async () => {} }));
/** The database a worker gets, and what became of the indexing before it. */
const world: { open?: () => Database.Database; index: () => PreindexResult } = { index: () => ({ status: 'indexed' }) };
vi.mock('../src/db.js', async (real) => {
  const db = await real<typeof import('../src/db.js')>();
  return { ...db, initDatabase: () => (world.open ?? db.initDatabase)() };
});
vi.mock('../src/session-preindex.js', () => ({ preindexSession: async () => world.index() }));

type Db = Database.Database;
const SID = '11111111-2222-3333-4444-555555555555';
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
let n = 0;
/** Turns of a session. Each question names the `matter` it is about, by which the model answers. */
function addTurns(db: Db, sid: string, turns: number, { matter = 'x', age = 600 } = {}): void {
  const insert = db.prepare(`INSERT INTO exchanges (id, project, timestamp, user_message, assistant_message, archive_path, line_start, line_end,
    session_id, cwd, last_indexed) VALUES (?, '-p', ?, ?, 'It is settled now.', '/a', ?, 0, ?, '/p', ?)`);
  for (let i = 0; i < turns; i++) insert.run(`${sid}-${i}`, ago(age), `What about matter ${matter}?`, ++n, sid, i);
}
const setLog = (db: Db, sid: string, extracted: number, saved: number, seen: number | null = null, processedAt = ago(100)): void => {
  db.prepare('INSERT OR REPLACE INTO extraction_log (session_id, processed_at, extracted, saved, seen_exchanges) VALUES (?, ?, ?, ?, ?)')
    .run(sid, processedAt, extracted, saved, seen);
};
type LogRow = { extracted: number; saved: number } | undefined;
const logRow = (db: Db, sid = SID) => db.prepare('SELECT extracted, saved FROM extraction_log WHERE session_id = ?').get(sid) as LogRow;
const waits = (db: Db, sid: string): boolean => {
  const { sql, params } = pendingExtractionCoreQuery({ minExchanges: 2, quietMinutes: 0, excludeProjects: [] }, { sessionId: sid });
  return db.prepare(sql).get(...params) !== undefined;
};
const newDb = (): Db => {
  const db = emptyDb();
  for (const column of ['seen_exchanges INTEGER', 'seen_last TEXT', 'seen_versions TEXT']) db.exec(`ALTER TABLE extraction_log ADD COLUMN ${column}`);
  return db;
};
const A_FACT = { fact: 'The matter is settled for good', category: 'decision', scope_type: 'project', confidence: 0.9 };
const REPLIES: Record<string, object | string> = {
  facts: [A_FACT], none: [], outage: new Error('503 overloaded'), broken: 'no list here', lost: [A_FACT], known: [A_FACT],
};

let place: Machine;
let lines: string[];
const log = (line: string): void => { lines.push(line); };
/** A new machine with this database and this outcome of the indexing; nothing has been said or asked. */
function begin(db?: Db, indexing: PreindexResult = { status: 'indexed' }): void {
  place = machine();
  lines = [];
  model.asked.length = 0;
  world.open = db && (() => Object.assign(db, { close: () => db }));
  world.index = () => indexing;
}
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  begin();
});

describe('the session that has just ended', () => {
  /** What the log says before, and how many of the turns were not read then. */
  const LOGS: Record<string, { log: [number, number]; unread?: number } | null> = {
    'no row': null, done: { log: [1, 1], unread: 0 }, 'done before the last turn': { log: [1, 1], unread: 1 }, 'failed once': { log: [-4, 1] },
  };
  const INDEXING: PreindexResult[] = [
    { status: 'indexed' }, { status: 'no_transcript' }, { status: 'invalid_session_id' }, { status: 'excluded_marker' },
    { status: 'failed', error: 'disk full' },
  ];
  interface Expected { says: RegExp; warns?: boolean; asks?: number; attempts: number; left: boolean }
  /** The rules once more: the last line, a warning before it, the calls, the failed attempts so far, and whether the backfill has something to do. */
  function expected(status: string, turns: number, name: string, reply: string): Expected {
    const left = turns === 3 && name !== 'done';
    const attempts = name === 'failed once' ? 1 : 0;
    if (reply === 'no database') return { says: /ERROR \(db_open_failed\).*마커·재시도 예산은 그대로/, attempts, left };
    if (status === 'excluded_marker') return { says: /SKIPPED \(excluded_marker\)/, attempts: 0, left: false };
    if (status === 'failed' && left) return { says: /SKIPPED \(preindex_failed\).*backfill 이 세션 전체를 처리/, attempts, left };
    if (turns === 0) return { says: /SKIPPED \(not_indexed\)/, attempts, left };
    const warns = status === 'failed';
    if (name === 'done') return { says: /SKIPPED \(no_new_exchanges\)/, warns, attempts, left };
    if (reply === 'facts') return { says: new RegExp(`^worker: session=${SID} extracted=1 saved=1$`), warns, asks: 1, attempts: 0, left: false };
    if (reply === 'lost') return { says: /^worker: HANDOFF \(handoff\)(?!.*ERROR)/, warns, asks: 1, attempts: 0, left: false }; // another run took it
    if (reply === 'broken') return { says: /ERROR \(internal\).*예산 소모/, warns, asks: 1, attempts: attempts + 1, left };
    const when = left ? '세션이 조용해지면 backfill 이 다시 처리' : 'backfill 이 집을 세션이 아님';
    return { says: new RegExp(`ERROR \\(provider_transient\\).*${when}`), warns, asks: 1, attempts, left };
  }
  it('for every outcome of the indexing, state of the log and reply: what is asked, what is left, what is said', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const states = INDEXING.flatMap((indexing) => [0, 1, 3].flatMap((turns) => Object.keys(LOGS).map((name) => ({ indexing, turns, name }))));
    for (const { indexing, turns, name } of states) for (const reply of ['facts', 'outage', 'broken', 'lost', 'no database']) {
      const row = LOGS[name];
      const db = newDb();
      addTurns(db, SID, turns);
      if (row) setLog(db, SID, ...row.log, row.unread === undefined ? null : turns - row.unread);
      begin(db, indexing);
      const open = world.open!;
      let failures = { facts: 2, 'no database': 3 }[reply] ?? 0; // another process has it: two attempts more
      world.open = () => {
        if (failures-- > 0) throw new Error('database is locked');
        return open();
      };
      model.answer = () => {
        if (reply === 'lost') db.exec(`UPDATE extraction_log SET claim_owner = 'other'`);
        return REPLIES[reply];
      };
      const work = extractEndedSession({ id: SID, project: '/p', reason: 'exit' }, log);
      await vi.advanceTimersByTimeAsync(10_000);
      await work;

      const { says, warns = false, asks = 0, attempts, left } = expected(indexing.status, turns, name, reply);
      const about = `${indexing.status}, ${turns} turns, ${name}, ${reply}:\n${lines.join('\n')}`;
      const after = logRow(db);
      expect(lines.at(-1), about).toMatch(says);
      expect([lines.length, /WARN \(preindex_failed\).*색인된 만큼만 추출/.test(lines[2])], about).toEqual([warns ? 4 : 3, warns]);
      expect([model.asked.length, after?.extracted === -4 ? after.saved : 0, waits(db, SID)], about).toEqual([asks, attempts, left]);
      // An opt-out is on the disk before the database is needed, and a later run finds it there.
      const isStaged = fs.readdirSync(place.index).some((file) => file.includes('.excluded-'));
      expect([isStaged, after?.extracted === -5], about).toEqual(indexing.status === 'excluded_marker' ? [true, reply !== 'no database'] : [false, false]);
      expect(fs.readdirSync(path.join(place.index, 'extract-locks'))).toEqual([]);
    }
  });

  it('one worker at a time for a session; the lock of a dead one, of another session or none at all does not stop it', async () => {
    begin(newDb());
    const locks = path.join(place.index, 'extract-locks');
    const work = (id?: string) => extractEndedSession({ id, project: '/p', reason: 'two words' }, log);
    let lock = '';
    const index = vi.fn(async () => {
      if (lock) return { status: 'indexed' };
      lock = path.join(locks, fs.readdirSync(locks)[0]);
      for (const id of [SID, 'another']) await work(id); // while the first one is at it
      return { status: 'indexed' };
    });
    world.index = index as never;
    await work(SID);
    const refused = lines.filter((line) => line.includes('SKIPPED (already_running)'));
    expect(refused).toEqual([expect.stringMatching(`session=${SID} reason=unknown.*pid ${process.pid}`)]);
    expect([index.mock.calls.length, fs.readdirSync(locks)]).toEqual([2, []]);
    fs.writeFileSync(lock, '999999\n');
    await work(SID);
    fs.rmdirSync(locks);
    fs.writeFileSync(locks, ''); // nowhere to put one
    await work(SID);
    await work(undefined);
    expect([index.mock.calls.length, lines.filter((line) => line.includes('lock unavailable')).length, lines.at(-1)])
      .toEqual([4, 1, 'worker: SESSION_ID not set, exiting']);
  });
});

describe('the sessions that were left', () => {
  /** What becomes of a session, and what the log and the summary make of it. */
  const FATES: Record<string, { says?: string; counts?: 'transient' | 'handoff' | 'budget'; alarm?: boolean; saved?: number; row?: [number, number] }> = {
    facts: { says: 'extracted=1 saved=1', saved: 1, row: [1, 1] },
    none: { row: [0, 0] },
    outage: { says: 'ERROR (provider_transient)', counts: 'transient' },
    broken: { says: 'ERROR (internal)', counts: 'budget', alarm: true, row: [-4, 1] },
    died: { says: 'ERROR (retries_exhausted)', counts: 'budget', alarm: true, row: [-2, 0] }, // its third attempt left a claim behind
    lost: { says: 'HANDOFF (handoff)', counts: 'handoff', row: [-3, 0] }, // another run takes it while the model is asked
    // after the session was chosen:
    taken: { says: 'SKIPPED (claim_not_acquired)', counts: 'handoff', row: [-3, 0] },
    excluded: { says: 'SKIPPED (excluded_marker)', row: [-5, 0] },
    gone: { says: 'SKIPPED (not_indexed)' },
    unreadable: { says: 'ERROR (claim_error)', counts: 'transient', alarm: true, row: [-4, 0] },
    // A fact names one of its turns. When there is a log, that says nothing: the fact may have come from another device.
    known: { says: 'extracted=1 saved=1', saved: 1, row: [1, 1] },
  };
  /** Without a log, the facts are older than that: the session is finished, and none of those this run has to do. */
  const OLDER: (typeof FATES)[string] = { row: [-1, -1] };
  const usually = (...values: string[]) => fc.oneof({ weight: 3, arbitrary: fc.constant('') }, fc.constantFrom(...values));
  forAll('every session the settings allow is tried once, its row and one line say what became of it, and the summary adds up', [
    fc.array(fc.constantFrom(...Object.keys(FATES)), { maxLength: 12 }), fc.integer({ min: 1, max: 8 }),
    fc.tuple(usually('1', '3', 'x'), usually('0', '700', 'x'), usually('/p', '/q')),
    fc.constantFrom(null, '', '{', '[]', '"x"', '["nowhere"]', '[1,null]'), fc.boolean(),
  ], async (fates, concurrency, settings, oddSources, isHookFirst) => {
    ['MIN_EXCHANGES', 'QUIET_MINUTES', 'EXCLUDE_PROJECTS'].forEach((name, i) => vi.stubEnv(`BACKFILL_${name}`, settings[i]));
    const isAllowed = !['3', '700', '/p'].some((value) => settings.includes(value));
    const db = newDb();
    const addFact = db.prepare(`INSERT INTO facts (id, fact, category, scope_type, source_exchange_ids, created_at, updated_at)
      VALUES (?, 'f', 'decision', 'global', ?, '', '')`);
    addFact.run('odd', oddSources);
    const before: Record<string, (sid: string) => void> = {
      died: (sid) => setLog(db, sid, -3, 2),
      unreadable: (sid) => setLog(db, sid, -4, 0),
      known: (sid) => addFact.run(sid, JSON.stringify(['nowhere', `${sid}-1`])),
    };
    const isNewLog = !fates.some((fate) => fate === 'died' || fate === 'unreadable');
    const FATE = { ...FATES, ...(isNewLog ? { known: OLDER } : {}) };
    const later: Record<string, (sid: string) => void> = {
      taken: (sid) => setLog(db, sid, -3, 0, null, ago(0)),
      excluded: (sid) => markSessionExcluded(db, sid),
      gone: (sid) => db.prepare('DELETE FROM exchanges WHERE session_id = ?').run(sid),
      unreadable: (sid) => db.prepare(`UPDATE extraction_log SET seen_versions = '{' WHERE session_id = ?`).run(sid),
    };
    fates.forEach((fate, i) => {
      addTurns(db, `s${i}-`, 2, { matter: `${fate}${i}` });
      before[fate]?.(`s${i}-`);
    });
    begin(db);
    if (isHookFirst) claimSession(db, 'a session that is not indexed', 'hook');
    model.answer = (prompt) => {
      const [, fate, i] = /matter ([a-z]+)(\d+)/.exec(prompt)!;
      if (fate === 'lost') db.prepare(`UPDATE extraction_log SET claim_owner = 'other' WHERE session_id = ?`).run(`s${i}-`);
      return REPLIES[fate];
    };
    await backfillSessions(db, (line) => {
      log(line);
      if (line.includes('sessions this run')) fates.forEach((fate, i) => later[fate]?.(`s${i}-`));
    }, { max: 40, concurrency });

    const chosen = isAllowed ? fates.filter((fate) => FATE[fate] !== OLDER) : [];
    expect(lines).toContain(`backfill-extract: ${chosen.length} sessions this run (concurrency ${concurrency})`);
    expect(model.asked.length).toBe(chosen.filter((fate) => fate in REPLIES).length);
    fates.forEach((fate, i) => {
      const { says, row } = FATE[fate];
      const said = lines.filter((line) => line.startsWith(`session s${i}-`));
      expect(said, lines.join('\n')).toEqual(says && isAllowed ? [expect.stringContaining(says)] : []);
      if (isAllowed) expect(logRow(db, `s${i}-`), fate).toEqual(row && { extracted: row[0], saved: row[1] });
    });
    const sum = (count: (fate: (typeof FATES)[string]) => number | boolean = () => 1) => chosen.reduce((total, fate) => total + Number(count(FATE[fate])), 0);
    const number = (what: string) => Number(new RegExp(`${what} (\\d+)`).exec(lines.at(-1)!)?.[1] ?? 0);
    expect(['\\(sessions', 'facts saved', 'transient-deferred', 'handoff', 'budget-burned', 'INTERNAL failures'].map(number)).toEqual([
      sum(), sum(({ saved = 0 }) => saved), ...['transient', 'handoff', 'budget'].map((kind) => sum(({ counts }) => counts === kind)),
      sum(({ alarm = false }) => alarm),
    ]);
  }, { runs: 100, examples: [[Object.keys(FATES), 3, ['', '', ''], null, true], [['known', 'facts'], 1, ['', '', ''], '["nowhere"]', false]] });

  it('sessions that fail every time do not keep the others from their turn', async () => {
    const db = newDb();
    for (let i = 0; i < 10; i++) addTurns(db, `failing${i}`, 2, { matter: 'outage', age: 100 + i });
    for (let i = 0; i < 6; i++) addTurns(db, `old${i}`, 2, { matter: 'none', age: 9000 + i });
    model.answer = (prompt) => REPLIES[/matter (\w+)/.exec(prompt)![1]];
    const extracted = () => db.prepare('SELECT COUNT(*) FROM extraction_log').pluck().get();
    // Two of the eight places go to any of the ten others: that one of the six is not drawn in 200 runs has a chance of 10^-19.
    for (let runs = 0; runs < 200 && extracted() !== 6; runs++) await backfillSessions(db, () => {}, { max: 8, concurrency: 4 });
    expect(extracted()).toBe(6);
  });
});

describe('the programs', () => {
  const kit = { NODE_OPTIONS: `--import ${path.join(REPO, 'test/kit/child.mjs')}` }; // for the worker the hook starts, too
  const said = (): string => {
    const file = path.join(place.index, 'fact-extract.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };

  it('the hook does not wait for the model, and the session it was called for is indexed and extracted after it', async () => {
    const folder = path.join(place.projects, '-p');
    fs.mkdirSync(folder, { recursive: true });
    const transcript = turn('What about the matter of the deploy port?', 'Port 8080 is settled.').replaceAll('"timestamp"', '"cwd":"/p","timestamp"');
    fs.writeFileSync(path.join(folder, `${SID}.jsonl`), transcript);
    const input = JSON.stringify({ session_id: SID, cwd: '/p', reason: 'exit' });
    const hook = runNode('scripts/fact-extract-hook.js', [], { input, answer: JSON.stringify([A_FACT]), env: { ...kit, MB_TEST_DELAY_MS: '3000' } });
    expect([hook.status, hook.out]).toEqual([0, `fact-extract: queued session ${SID}\n`]);
    expect(said()).not.toContain('extracted=');
    for (let i = 0; i < 1200 && !said().includes('extracted='); i++) await new Promise((resolve) => { setTimeout(resolve, 25); });
    expect(said()).toMatch(new RegExp(`extracting session=${SID} project=/p reason=exit[^]*extracted=1 saved=1`));
    // What this session has said is on its way to the other devices now, not after the next one.
    for (let i = 0; i < 400 && !said().includes('sync-export:'); i++) await new Promise((resolve) => { setTimeout(resolve, 25); });
    expect(said()).toContain('sync-export: 1 facts, 0 domains, 0 relations (wrote facts.jsonl,');
    expect(jsonLines(path.join(place.index, 'sync/facts.jsonl'))).toEqual([expect.objectContaining({ fact: A_FACT.fact })]);
  }, 60_000);

  it('none that a hook starts fails, whatever it is given and whatever is wrong with the index: every program and every place in it', async () => {
    const programs = [...new Set([...fs.readFileSync(path.join(REPO, 'hooks/hooks.json'), 'utf8').matchAll(/scripts\/[\w-]+\.js/g)].map(([name]) => name))]
      .concat('scripts/inject-context.js', 'scripts/fact-extract-worker.js');
    const good = JSON.stringify({ session_id: SID, cwd: '/p', reason: 'exit', source: 'startup', prompt: 'how did we decide to compact the tables?' });
    const places = ['.', 'logs', 'state', 'sync', 'extract-locks', 'inject-ledger', 'fact-extract.log/x', 'db.sqlite/x']; // a file for a folder, or the other way round
    for (const [input, file] of [...['', 'null', '5', '{"cwd":"/p"}', 'not json'].map((input) => [input]), ...places.map((file) => [good, file])]) {
      const dir = tempDir('wrong');
      if (file) putFile(path.join(dir, 'conversation-index', file), 'text');
      const env = { ...process.env, ...kit, SESSION_ID: SID, CWD: '/p', MEMORY_BANK_CONFIG_DIR: dir, MEMORY_BANK_SESSION_START_SPAWN: '0', MEMORY_BANK_DRIFT_REMOTE: 'off', MEMORY_BANK_DRIFT_SWEEP: '0' };
      const ends = await Promise.all(programs.map((program) => new Promise((resolve) => {
        execFile(process.execPath, [path.join(REPO, program)], { env }, (error) => resolve([program, error?.code ?? 0])).stdin!.end(input);
      })));
      expect([input, file, ends]).toEqual([input, file, programs.map((program) => [program, 0])]);
    }
  }, 60_000);
});
