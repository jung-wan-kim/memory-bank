import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as fc from 'fast-check';
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.mock('../src/llm.js', async (real) => ({ ...(await real<object>()), callHaiku: (await import('./kit/llm.js')).callHaiku }));
import {
  backoff, consolidateHealthPath, consolidateLockPath, healthAfter, loadConsolidateHealth, moveConsolidationTo, reasonToSkipConsolidation, RETRIED_AT_ONCE, waitAfter,
  type ConsolidateHealth,
} from '../src/consolidate-health.js';
import { runConsolidation } from '../src/consolidate-worker.js';
import { initDatabase } from '../src/db.js';
import { EMBEDDING_VERSION } from '../src/embedding-version.js';
import { deactivateFact } from '../src/fact-db.js';
import { setFactTags } from '../src/fact-tags.js';
import { factTextKey } from '../src/fact-text.js';
import { predictIntent } from '../src/intent-predictor.js';
import { ownVersion } from '../src/proc.js';
import { detectRepeat } from '../src/repeat-detector.js';
import { getLastSessionContext } from '../src/session-continuity.js';
import { getTopFacts } from '../src/top-facts.js';
import { model } from './kit/llm.js';
import { forAll } from './kit/property.js';
import { addFact, addTurn, day, vecAt } from './kit/rows.js';
import { emptyDb, jsonLines, machine, REPO, runNode } from './kit/world.js';

const HOUR = 3_600_000;
const version = ownVersion();
beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });

describe('the runs of the worker', () => {
  it('wait after others that ended stuck: not at all after five, then twice as long each time, and never longer than six hours: every number of them', () => {
    const now = new Date(day(3));
    let before = { consecutiveFailures: 0, firstFailureAt: day(0) } as ConsolidateHealth;
    for (let n = 1; n <= 1100; n++) { // from 1,030 on the power is Infinity
      before = healthAfter(before, { progressed: false, failure: { factId: null, kind: 'fatal', message: '' } }, now, version)!;
      const wait = n <= 5 ? 0 : Math.min(5 * 60_000 * 2 ** (n - 6), 6 * HOUR);
      expect(before).toMatchObject({ consecutiveFailures: n, nextAttemptAt: wait > 0 ? new Date(now.getTime() + wait).toISOString() : null });
      const at = (time: number, by: string | null = version) => backoff(before, new Date(now.getTime() + time), by);
      expect([at(0), at(wait - 1), at(wait), at(-7 * HOUR), at(0, '0.0.1'), at(0, null)], 'by this version, when its clock is right')
        .toEqual(wait > 0 ? ['running', 'running', 'over', 'unbelievable', 'over', 'over'] : new Array(6).fill('over'));
    }
  });

  const good = { firstFailureAt: day(1), consecutiveFailures: 7, factId: 'f', kind: 'internal', message: 'm', nextAttemptAt: null, pluginVersion: '1.0.0' };
  const sound = JSON.stringify(good);
  const noTime = [undefined, '', 'some day', 0, {}];
  const wrong = { firstFailureAt: noTime, consecutiveFailures: [undefined, null, '7', 0, -1, 1.5], nextAttemptAt: noTime, pluginVersion: [undefined, 7, {}] };
  const broken = Object.entries(wrong).flatMap(([name, values]) => values.map((value) => JSON.stringify({ ...good, [name]: value })));
  const content = fc.oneof(fc.string(), fc.json(), fc.constantFrom('', 'null', '[]', '7', sound), fc.constantFrom(...broken));
  forAll('do not read a broken record without a word', [fc.option(content), fc.boolean()], async (text, folder) => {
    const { index } = machine();
    const file = consolidateHealthPath();
    fs.mkdirSync(folder ? file : path.dirname(file), { recursive: true });
    if (!folder && text !== null) fs.writeFileSync(file, text);
    const { value, problem } = loadConsolidateHealth();
    expect(value).toEqual(!folder && text === sound ? good : null);
    expect(problem).toEqual(!folder && (text === null || text === sound) ? null : expect.stringMatching(/./));
    fs.writeFileSync(path.join(index, 'fact-consolidate-cursor.txt'), 'broken'); // how far a version up to 1.10.0 came
    const lines: string[] = [];
    await runConsolidation((line) => lines.push(line));
    const says = (what: string): boolean => lines.some((line) => line.includes(what));
    expect([says('health record unreadable'), says('cursor file unusable')]).toEqual([problem !== null, true]);
  }, { examples: [['{"consecutiveFailures":3}', false], [null, true], [sound, false]] });

  const kinds = fc.constantFrom('fine', 'fine', 'outage', 'outage', 'refused', 'no merge', 'no position', 'no database');
  const step = fc.record({ kind: kinds, after: fc.constantFrom(0, 0, 0, 1), hours: fc.constantFrom(-30, 0, 0, 0, 1, 7) });
  forAll('leave one line for a failure; those in a row are counted and spaced out', [fc.array(step, { minLength: 1, maxLength: 12 })], async (steps) => {
    const { index, dbFile } = machine();
    const db = initDatabase();
    const folder = path.join(index, 'folder');
    fs.mkdirSync(folder);
    vi.useFakeTimers({ toFake: ['Date'] });
    let [now, row, since, next, n] = [Date.parse(day(100)), 0, 0, 0, 0];
    for (const { kind, after, hours } of steps) {
      now += hours * HOUR;
      vi.setSystemTime(now);
      for (let i = 0; i < 2; i++) addFact(db, { fact: `line one ${++n}`, at: day(n), near: vecAt(0) });
      const broken = { 'no merge': 'UPDATE OF is_active ON facts', 'no position': 'INSERT ON fts_meta' }[kind];
      if (broken) db.exec(`CREATE TRIGGER broken BEFORE ${broken} BEGIN SELECT RAISE(ABORT, 'it is\nbroken'); END`);
      let calls = 0;
      model.answer = () => {
        if (calls++ < after || kind === 'fine') return { relation: 'INDEPENDENT' };
        if (broken) return { relation: 'DUPLICATE' };
        throw kind === 'outage' ? Object.assign(new Error('the\n  service is overloaded'), { status: 503 }) : Object.assign(new Error('no'), { status: 400 });
      };
      const lines: string[] = [];
      vi.stubEnv('MEMORY_BANK_DB_PATH', kind === 'no database' ? folder : dbFile);
      await runConsolidation((line) => lines.push(line));
      db.exec('DROP TRIGGER IF EXISTS broken');
      const record = loadConsolidateHealth().value;

      if (next > now && next - now <= 6 * HOUR) {
        expect([lines, calls], 'nothing is done while it waits').toEqual([[], 0]);
        continue;
      }
      const errors = lines.filter((line) => /ERROR|FATAL/.test(line));
      expect(errors).toHaveLength(Number(kind !== 'fine'));
      expect(errors.join()).not.toContain('\n');
      expect(lines.some((line) => line.includes('further ahead of the clock'))).toBe(next - now > 6 * HOUR);
      const summary = /processed=(\d+) haiku=(\d+)/.exec(lines.join('\n'));
      expect(Number(summary?.[2] ?? 0)).toBe(calls);
      const progressed = Number(summary?.[1] ?? 0) > 0;
      const held = kind !== 'fine' && !errors[0].includes('skipped past');
      if (kind !== 'no database' && kind !== 'fine') {
        const fact = /fact=(\S+) kind=(\w+) msg=(.*)/.exec(errors[0])!;
        expect(db.prepare('SELECT 1 FROM facts WHERE id = ?').get(fact[1])).toBeDefined();
        expect(fact[2]).toBe({ outage: 'transient', refused: 'deterministic' }[kind] ?? 'internal');
      }
      if (!held) [row, next] = [0, 0];
      else {
        const first = row === 0 || progressed || since > now;
        row = progressed ? 1 : row + 1;
        if (first) since = now;
        next = row <= RETRIED_AT_ONCE ? 0 : now + waitAfter(row);
      }
      const time = (ms: number): string => new Date(ms).toISOString();
      const written = { consecutiveFailures: row, firstFailureAt: time(since), nextAttemptAt: next ? time(next) : null };
      expect(record).toEqual(held ? expect.objectContaining(written) : null);
      expect(lines.some((line) => line.includes(`held consecutive_failures=${row} `))).toBe(held);
    }
    db.close();
  }, { runs: 40, examples: [[Array.from({ length: 9 }, () => ({ kind: 'outage', after: 0, hours: 0 }))]] });

  it('are one at a time, for whoever starts them, and each is for the database it is given', () => {
    const { dbFile, dir, index } = machine();
    const db = initDatabase();
    for (const i of [1, 2]) addFact(db, { fact: `fact ${i}`, at: day(i), near: vecAt(0) });
    db.close();
    const answer = JSON.stringify({ relation: 'INDEPENDENT' });
    fs.writeFileSync(consolidateLockPath(), String(process.pid)); // held by a process that lives: this one
    expect(runNode('scripts/fact-consolidate-worker.js', [], { answer })).toMatchObject({ status: 0, asked: [], out: '' });
    // A copy of the database elsewhere has a lock, a position and a record of its own.
    const copy = path.join(dir, 'copy', 'db.sqlite');
    fs.mkdirSync(path.dirname(copy));
    fs.copyFileSync(dbFile, copy);
    expect(runNode('scripts/fact-consolidate-worker.js', [], { failure: 'API Error: 503', env: { MEMORY_BANK_DB_PATH: copy } }).asked).not.toEqual([]);
    const records = [path.join(path.dirname(copy), 'state', 'fact-consolidate-health.json'), consolidateHealthPath()];
    expect(records.map((file) => fs.existsSync(file))).toEqual([true, false]);
    fs.unlinkSync(consolidateLockPath());
    expect(runNode('scripts/fact-consolidate-worker.js', [], { answer }).asked).toHaveLength(2);
    expect(runNode('scripts/fact-consolidate-worker.js', [], { answer }).asked, 'compared already').toHaveLength(0);
    const left = [consolidateLockPath(), path.join(index, 'state', 'fact-kr-restore.json')];
    expect(left.map((file) => fs.existsSync(file)), 'no lock, and the Korean sentences are seen to').toEqual([false, true]);
    const told = fs.readFileSync(path.join(index, 'fact-consolidate-cursor.txt'), 'utf8');
    expect(JSON.parse(told), 'for versions up to 1.10.0').toMatchObject({ createdAt: day(2) });
    fs.copyFileSync(copy, dbFile); // a backup is put back
    expect(runNode('scripts/fact-consolidate-worker.js', [], { answer }).asked, 'compared again').toHaveLength(2);
  });

  forAll('are worth a process when a fact that is there was stored after the last one compared, and finding that out reads only what was stored since', [
    fc.array(fc.boolean(), { maxLength: 5 }), fc.nat(5),
  ], (areThere, compared) => {
    machine();
    const db = emptyDb();
    db.exec('CREATE INDEX IF NOT EXISTS idx_facts_active ON facts(is_active)'); // versions up to 1.7 bring it back
    const ids = areThere.map((isThere, i) => { const id = addFact(db, { fact: `fact ${i}` }); if (!isThere) deactivateFact(db, id); return id; });
    if (ids[compared]) moveConsolidationTo(db, ids[compared]);
    const prepare = vi.spyOn(db, 'prepare');
    const isWaiting = areThere.slice(ids[compared] ? compared + 1 : 0).includes(true);
    expect(reasonToSkipConsolidation(db, new Date(), version)).toBe(isWaiting ? null : 'no pending facts');
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${prepare.mock.lastCall![0]}`).all(1);
    expect(plan[0]).toMatchObject({ detail: 'SEARCH facts USING INTEGER PRIMARY KEY (rowid>?)' });
  }, { runs: 100 });
});

describe('the hook at the start of a session', () => {
  const PROJECT = '/tmp/proj';
  const settings = { MEMORY_BANK_SESSION_START_SPAWN: '0', MEMORY_BANK_SESSION_CONTINUITY: '1', MEMORY_BANK_INTENT_PROFILE: '1', CWD: PROJECT };
  const anyFact = fc.record({ words: fc.integer({ min: 1, max: 60 }), global: fc.boolean(), count: fc.integer({ min: 1, max: 1000 }), verified: fc.boolean() });
  const session = fc.constantFrom<unknown>('session-0001', 'session-0001', undefined, '../../etc/passwd', 12345);
  forAll('what it shows is what it remembers and what its log says, whether or not it arrives', [
    fc.array(anyFact, { maxLength: 14 }), session, fc.constantFrom('arrives', 'arrives', 'nobody listens', 'breaks afterwards', 'no database'),
  ], (facts, sessionId, what) => {
    const m = machine();
    const db = what === 'no database' ? null : initDatabase();
    for (const [i, f] of facts.entries()) {
      const id = db && addFact(db, { fact: `number ${i} ${'word '.repeat(f.words)}`.trim(), project: f.global ? null : PROJECT, count: f.count, at: day(i) });
      if (db && f.verified) setFactTags(db, id!, ['verified']);
    }
    if (db) addTurn(db, { project: '-tmp-proj', sessionId: 'before', userMessage: 'Fix it' });
    const wanted = db ? getTopFacts(db, PROJECT, 10, { globalMax: 3 }) : [];
    db?.exec('BEGIN IMMEDIATE'); // somebody writes all the while, and the hook has five seconds
    onTestFinished(() => { db?.close(); });
    const input = sessionId === undefined ? 'run by hand' : JSON.stringify({ session_id: sessionId, cwd: PROJECT, source: 'startup' });
    let [out, last] = ['', ''];
    if (what === 'nobody listens') {
      spawnSync('/bin/sh', ['-c', '"$0" "$1" | true', process.execPath, path.join(REPO, 'scripts/fact-consolidate-hook.js')],
        { input, env: { ...process.env, ...settings } });
    } else {
      const preload = path.join(m.dir, 'close.mjs');
      const library = path.join(REPO, 'node_modules/better-sqlite3/lib/index.js');
      fs.writeFileSync(preload, `import D from ${JSON.stringify(library)};\nD.prototype.close = () => { throw new Error('broken afterwards'); };`);
      const env = { ...settings, ...(what === 'breaks afterwards' && { NODE_OPTIONS: `--import ${preload}` }) };
      const ran = runNode('scripts/fact-consolidate-hook.js', [], { input, env });
      expect(ran.err.includes('would start scripts/fact-consolidate-worker.js')).toBe(db !== null && facts.length > 0);
      expect(ran.err).toContain('would start scripts/session-start-maintenance.js');
      [out, last = ''] = ran.out.split('\n📋');
    }
    expect(last.includes('마지막 요청: "Fix it..."'), 'the session before').toBe(what === 'arrives');
    const lines = out.split('\n').filter((line) => line.startsWith('- ['));
    const shown = lines.map((line) => wanted.find((f) => f.fact.startsWith(`${/number \d+ /.exec(line)![0]}`))!);
    expect(shown, 'the first of them, as many as fit').toEqual(wanted.slice(0, shown.length));
    lines.forEach((line, i) => { expect(line).toMatch(new RegExp(`\\(consolidated count: ${shown[i].consolidated_count}\\)$`)); });
    expect(out).not.toMatch(/confirm|확인|verified/i);
    expect(lines.join('\n').length).toBeLessThanOrEqual(1500);
    if (lines.length < wanted.length && what === 'arrives') expect(lines.join('\n').length + 160 + 60).toBeGreaterThan(1500);

    const [entry, ...more] = jsonLines(path.join(m.index, 'logs', 'inject-context.jsonl'));
    expect(more).toEqual([]);
    const ids = shown.map((f) => f.id.slice(0, 12));
    const said = shown.length > 0 ? { injected: shown.length, injected_ids: ids, chars: out.length } : { injected: 0 };
    if (sessionId !== undefined) expect(entry.source).toBe('startup');
    expect(entry).toMatchObject({ via: 'session-start', project: PROJECT, plugin_version: version, has_session: sessionId !== undefined, ...{
      'arrives': { status: shown.length > 0 ? 'injected' : 'no-match', ...said },
      'nobody listens': wanted.length > 0 ? { status: 'error', injected: 0, error: 'stdout write failed' } : { status: 'no-match', injected: 0 },
      'breaks afterwards': { status: 'error', error: 'broken afterwards', ...said },
      'no database': { status: 'skipped', reason: 'no-db' },
    }[what] });
    const folder = path.join(m.index, 'state', 'inject-ledger');
    const ledgers = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
    const kept = shown.length > 0 && what === 'arrives' && sessionId === 'session-0001';
    if (kept) expect(JSON.parse(fs.readFileSync(path.join(folder, ledgers[0]), 'utf8'))).toEqual(shown.flatMap((f) => [f.id, factTextKey(f)]));
    if (what === 'nobody listens' || shown.length === 0) expect(ledgers).toEqual([]);
  }, { runs: 14, timeout: 240_000, examples: [
    [[{ words: 3, global: false, count: 4, verified: true }], 'session-0001', 'breaks afterwards'],
    [[{ words: 3, global: true, count: 2, verified: true }], 'session-0001', 'nobody listens'],
    [Array.from({ length: 14 }, () => ({ words: 60, global: false, count: 1, verified: false })), 'session-0001', 'arrives'],
  ] });
});

describe('what a session can be told about the turns before it', () => {
  const anyPath = fc.array(fc.stringMatching(/^[\w가-힣 .+@-]{1,8}$/), { minLength: 1, maxLength: 4 }).map((parts) => `/${parts.join('/')}`);
  const turn = fc.record({ mine: fc.boolean(), angle: fc.integer({ min: 0, max: 14 }), vector: fc.constantFrom('new', 'new', 'old', 'none') });
  const nearer = { mine: false, angle: 0, vector: 'new' };
  forAll('the turns with the most similar questions are found among those of the project, however near others are', [
    anyPath, fc.array(turn, { maxLength: 90 }), fc.integer({ min: 1, max: 3 }), fc.constantFrom(0.8, 0.95), fc.boolean(),
  ], async (project, turns, limit, threshold, anywhere) => {
    const db = emptyDb();
    const slug = project.replace(/[^a-zA-Z0-9]/g, '-'); // what Claude Code names the folder of its transcripts
    const all = turns.map(({ mine, angle, vector }, i) => {
      const id = addTurn(db, { project: mine ? slug : '-other', vector: vecAt(angle / 20, 1 + i) });
      if (vector === 'old') db.prepare('UPDATE exchanges SET embedding_version = ? WHERE id = ?').run(EMBEDDING_VERSION - 1, id);
      if (vector === 'none') db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run(id);
      return { id, mine: mine || anywhere, similarity: Math.cos(angle / 20), vector };
    });
    const best = all.filter((t) => t.mine && t.vector === 'new' && t.similarity >= threshold + 0.004).map((t) => t.similarity).sort((a, b) => b - a);
    const found = await detectRepeat('', anywhere ? null : project, limit, threshold, { embedding: vecAt(0), db });
    expect(found.length).toBeGreaterThanOrEqual(Math.min(limit, best.length));
    found.forEach((match, i) => {
      const t = all.find(({ id }) => id === match.exchangeId)!;
      expect([t.mine, t.vector]).toEqual([true, 'new']);
      if (i < best.length) expect(Math.abs(match.similarity - best[i])).toBeLessThan(0.01);
    });
  }, { runs: 60, examples: [['/a', [...Array.from({ length: 80 }, () => nearer), { ...nearer, mine: true, angle: 3 }], 2, 0.8, false]] });

  const tool = fc.constantFrom('Agent', 'Skill', 'mcp__x_y__find', 'Bash', 'Read', 'TaskUpdate');
  const use = fc.record({ session: fc.constantFrom('a', 'b', 'c', null), at: fc.nat(30), side: fc.boolean(), tools: fc.array(tool, { maxLength: 6 }) });
  forAll('the last session is another one than this, and one tool follows another only when nothing is between them', [
    fc.array(use, { maxLength: 25 }), fc.constantFrom('a', 'c', undefined),
  ], (uses, current) => {
    machine();
    const db = initDatabase();
    for (const [i, { session, at, side, tools }] of uses.entries()) {
      // Tools that are used in one message have one time.
      const [id, sessionId] = [`turn ${i}`, session ?? undefined];
      const toolCalls = tools.map((toolName, k) => ({ id: `${i}-${k}`, exchangeId: id, toolName, isError: false, timestamp: day(at + (k >> 1)) }));
      addTurn(db, { id, project: '-tmp-proj', sessionId, timestamp: day(at + i / 100), userMessage: id, isSidechain: side, toolCalls });
    }
    db.close();
    const main = uses.map((u, i) => ({ ...u, i, time: u.at + i / 100 })).filter((u) => u.session && u.session !== current && !u.side);
    const last = main.reduce<(typeof main)[number] | null>((l, u) => (l && l.time > u.time ? l : u), null);
    const said = last && { sessionId: last.session, exchangeCount: main.filter((u) => u.session === last.session).length, lastUserMessage: `turn ${last.i}` };
    expect(getLastSessionContext('/tmp/proj', current)).toEqual(said && expect.objectContaining(said));

    const pairs = new Map<string, number>();
    for (const { tools } of uses) for (let k = 0; k + 1 < tools.length; k++) {
      if (tools.slice(k, k + 2).some((name) => ['Bash', 'Read'].includes(name))) continue; // what every session uses
      const pair = `${tools[k]} → ${tools[k + 1]}`.replace(/mcp__x_y__/g, '');
      pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
    }
    const patterns = predictIntent('/tmp/proj').commonPatterns;
    const often = [...pairs].filter(([, n]) => n >= 3);
    expect(patterns).toHaveLength(Math.min(5, often.length));
    for (const p of patterns) expect(often.map(([pair, n]) => `${pair} (${n}x)`)).toContain(p);
  }, { runs: 60 });
});
