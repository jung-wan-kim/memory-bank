/** What the start of a session does besides showing facts: it sets off what is due, tells of newer versions and ends old programs. */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import * as fc from 'fast-check';

/** What the scripts take for the folder of the plugin and for a node that can load the database, and what they start. */
const here: { install: string; node: string | null } = { install: '', node: null };
const started: string[] = [];
vi.mock('../src/proc.js', async (real) => {
  const proc = await real<typeof import('../src/proc.js')>();
  return {
    ...proc, get INSTALL_DIR() { return here.install; }, ownVersion: () => proc.packageAt(here.install)?.version ?? null,
    startDetached: (program: string, args: string[] = [], { by }: { by?: string } = {}) => { started.push([by, program, ...args].filter(Boolean).join(' ')); },
  };
});
vi.mock('../src/node-abi.js', () => ({ compatibleNode: () => { said.push('looked for a node'); return here.node; } }));
/** Steps of the maintenance that fail. */
const { failing, breakable } = vi.hoisted(() => {
  const failing = new Set<string>();
  type Module = Record<string, unknown>;
  const breakable = async (real: () => Promise<Module>, names: Record<string, string>): Promise<Module> => {
    const all = await real();
    return { ...all, ...Object.fromEntries(Object.entries(names).map(([name, step]) => [name, (...args: unknown[]) => {
      if (failing.has(step)) throw new Error(`${step} is broken`);
      return (all[name] as (...args: unknown[]) => unknown)(...args);
    }])) };
  };
  return { failing, breakable };
});
vi.mock('../src/db-maintenance.js', (real) => breakable(real, { reconcileFactVectors: 'vec reconcile', analyzeFactTables: 'analyze' }));
vi.mock('../src/passage-backfill.js', (real) => breakable(real, { passageBackfillPending: 'probe pendingPassages' }));
vi.mock('../src/db.js', (real) => breakable(real, { initDatabase: 'the database' }));
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));

import { filesInSync, lastSyncFile, maintenanceStamp, noteFilesRead, reasonNotToImport, reasonNotToMaintain, reasonNotToSync } from '../src/due.js';
import { fillFactVectors } from '../src/fact-vectors.js';
import { fillVectors } from '../src/index-exchanges.js';
import { PROBES, runMaintenance } from '../src/maintenance.js';
import { oweRelations } from '../src/ontology-relations.js';
import { cutPendingTurns, dropUnusedPassageTexts, recordPassageLines } from '../src/passage-backfill.js';
import { getIndexDir } from '../src/paths.js';
import { takeLock } from '../src/pid-lock.js';
import { DETACHED } from '../src/proc.js';
import { importFromSync } from '../src/sync-import.js';
import { putVector } from '../src/vectors.js';
import { compareVersions } from '../src/version-guard.js';
import { vectorOf } from './kit/embeddings.js';
import { forAll } from './kit/property.js';
import { proves } from './kit/prove.js';
import { addFact, addTurn, day } from './kit/rows.js';
import { emptyDb, jsonLines, machine, putFile, REPO, tempDir } from './kit/world.js';

const HOUR = 3_600_000;
const NOW = Date.parse(day(9));
const logOf = (name: string) => jsonLines(path.join(getIndexDir(), 'logs', `${name}.jsonl`));
let said: string[];
beforeEach(() => {
  started.length = 0;
  failing.clear();
  said = [];
  vi.spyOn(console, 'error').mockImplementation((line) => { said.push(String(line)); });
});

let sessions = 0;
/** Run the hook, in this process. Returns what it printed. */
async function startSession(): Promise<string[]> {
  const print = vi.spyOn(console, 'log').mockImplementation(() => {});
  await import(`${REPO}/scripts/session-start.js?session=${++sessions}`);
  const printed = print.mock.calls.map(([line]) => String(line));
  print.mockRestore();
  return printed;
}

describe('the start of a session', () => {
  beforeEach(() => { Object.assign(process.env, { MEMORY_BANK_DRIFT_SWEEP: '0', MEMORY_BANK_DRIFT_REMOTE: 'off' }); });

  it('sets off what is due and nothing else, and looks for a node that can load the database only then (all 108 cases)', async () => {
    let cases = 0;
    for (const syncIsDue of [true, false]) for (const files of ['none', 'read', 'new']) for (const client of ['none', 'of older sources', 'is there'])
      for (const node of ['/a/node', null]) for (const hasCommands of [true, true, false]) {
        cases += 1;
        const m = machine();
        Object.assign(here, { install: tempDir('install'), node });
        [started.length, said.length] = [0, 0];
        putFile(path.join(here.install, 'native/inject-client/SRC_HASH'), 'abc123\n');
        if (hasCommands) fs.mkdirSync(path.join(here.install, 'commands'));
        if (!syncIsDue) fs.writeFileSync(lastSyncFile(), String(Date.now()));
        if (files !== 'none') putFile(path.join(getIndexDir(), 'sync', 'facts.jsonl'), '{}\n');
        if (files === 'read') noteFilesRead(filesInSync());
        const hash = client === 'is there' ? 'abc123' : '0ld';
        if (client !== 'none') putFile(path.join(getIndexDir(), 'bin', `memory-bank-inject-client-${hash}.srchash`), `${hash}\n`);

        expect(await startSession()).toEqual([]);
        const due = [...(syncIsDue ? ['dist/sync-cli.js'] : []), ...(files === 'new' ? ['scripts/sync-import-hook.js'] : [])];
        expect(started).toEqual([...(node ? due.map((program) => `${node} ${program}`) : []), ...(client === 'is there' ? [] : ['bash scripts/build-native-client.sh'])]);
        expect(said).toEqual([...(hasCommands ? [] : [expect.stringMatching(/^session-start: installCommands: ENOENT/)]), ...(due.length > 0 ? ['looked for a node'] : [])]);
        expect(fs.existsSync(m.dbFile)).toBe(false);
      }
    expect(cases).toBe(108);
  });

  const letters = (...units: string[]) => fc.string({ unit: fc.constantFrom(...units), minLength: 1, maxLength: 6 });
  forAll('puts the commands of the plugin among those of the user with its folder written into them, and writes them again only when that has moved', [
    fc.array(letters('a', ' ', '$', '&', '`', "'", '"', '\\', '가'), { minLength: 1, maxLength: 3 }),
    fc.array(fc.array(fc.constantFrom('${CLAUDE_PLUGIN_ROOT}', '$CLAUDE_PLUGIN_ROOT', '/ui/server.cjs', '$1', '$&', '\n', ' ', '가')).map((parts) => parts.join('')), { maxLength: 3 }),
    fc.boolean(),
  ], async (folders, texts, hostSaysWhere) => {
    const commands = path.join(machine().home, '.claude', 'commands');
    putFile(path.join(commands, 'own.md'), 'cd ${CLAUDE_PLUGIN_ROOT}');
    const state = () => fs.readdirSync(commands).sort().map((name) => {
      const { ino, mtimeNs, mode } = fs.statSync(path.join(commands, name), { bigint: true });
      return { name, text: fs.readFileSync(path.join(commands, name), 'utf8'), mode: Number(mode) & 0o777, file: `${ino} ${mtimeNs}` };
    });
    const own = state()[0];
    const top = tempDir('plugins');
    for (const folder of folders) {
      const root = path.join(top, folder);
      texts.forEach((text, i) => putFile(path.join(root, 'commands', `c${i}.md`), text));
      putFile(path.join(root, 'commands', 'notes.txt'), 'no command');
      here.install = hostSaysWhere ? REPO : root;
      if (hostSaysWhere) process.env.CLAUDE_PLUGIN_ROOT = root; else delete process.env.CLAUDE_PLUGIN_ROOT;
      const before = state();
      await startSession();
      const after = state();
      expect(after).toEqual([...texts.map((text, i) => ({ name: `c${i}.md`, text: text.split('${CLAUDE_PLUGIN_ROOT}').join(root), mode: 0o644, file: expect.any(String) })), own]);
      for (const { name, text, file } of before) if (after.find((now) => now.name === name)!.text === text) expect(after.find((now) => now.name === name)!.file).toBe(file);
    }
    delete process.env.CLAUDE_PLUGIN_ROOT;
  }, { runs: 60 });

  it('prints the line about a newer version, for that is what the host takes from it', async () => {
    machine();
    here.install = path.join(cacheWith({ name: '1.0.0', version: '1.0.0' }, { name: '2.0.0', version: '2.0.0' }), '1.0.0');
    const printed = await startSession();
    expect(printed.map((line) => JSON.parse(line).systemMessage)).toEqual(['[memory-bank] v2.0.0 available (this session runs v1.0.0)']);
  });
});

describe('what is due', () => {
  proves('what was done last does not keep the next one away for longer than its interval, and not at all when that is ahead of the clock', ({ Int, And, Implies, Not }) => {
    const [time, now, later, ms] = ['time', 'now', 'later', 'ms'].map((name) => Int.const(name));
    const isWithin = (at: typeof now) => And(time.le(at), at.sub(time).lt(ms)); // due.ts
    return And(Implies(And(isWithin(now), later.ge(now.add(ms))), Not(isWithin(later))), Implies(time.gt(now), Not(isWithin(now))));
  });

  const age = fc.option(fc.oneof(fc.integer({ min: -100, max: 100 }), fc.integer({ min: -3000, max: 3000 })), { nil: undefined, freq: 6 });
  forAll('is a sync and a maintenance after their interval, the latter sooner when a step of the last one failed', [
    age, age, fc.constantFrom('', '0', '5', '600', '90', '86401', '-1', 'soon', '1e999'), fc.constantFrom('ran', 'partial', 'a date'),
  ], (syncMinutes, maintainMinutes, setting, how) => {
    const m = machine();
    const at = (minutes: number): number => NOW - minutes * 60_000;
    Object.assign(process.env, { MEMORY_BANK_SYNC_MIN_INTERVAL_S: setting, MEMORY_BANK_MAINTENANCE_INTERVAL_MIN: setting });
    const n = Number(setting || NaN);
    const [seconds, minutes] = [Number.isInteger(n) && n >= 0 && n <= 86_400 ? n : 600, n >= 0 && n < Infinity ? n : 360];
    expect([reasonNotToSync(NOW), reasonNotToMaintain(NOW)], 'nothing was done before').toEqual([null, null]);
    if (syncMinutes !== undefined) fs.writeFileSync(lastSyncFile(), String(at(syncMinutes)));
    const waitsForSync = syncMinutes !== undefined && syncMinutes >= 0 && syncMinutes * 60 < seconds;
    expect(reasonNotToSync(NOW)).toEqual(waitsForSync ? `last sync finished ${syncMinutes * 60}s ago (min interval ${seconds}s)` : null);
    if (maintainMinutes !== undefined) {
      putFile(maintenanceStamp(), how === 'a date' ? day(1) : JSON.stringify({ at: day(1), action: how }));
      fs.utimesSync(maintenanceStamp(), at(maintainMinutes) / 1000, at(maintainMinutes) / 1000);
    }
    const waits = maintainMinutes !== undefined && maintainMinutes >= 0 && maintainMinutes < (how === 'partial' ? Math.min(60, minutes) : minutes);
    expect(reasonNotToMaintain(NOW)).toEqual(waits ? expect.stringContaining(`last run ${maintainMinutes}m ago`) : null);
    expect(fs.existsSync(m.dbFile), 'no database is made or opened to find that out').toBe(false);
  }, { runs: 300 });

  forAll('is an import when the files in sync/ are others than those that were read, and once a day', [
    fc.array(fc.constantFrom('write', 'touch', 'remove', 'a day passes', 'the note is lost', 'import'), { minLength: 1, maxLength: 8 }),
  ], async (events) => {
    const file = path.join(machine().index, 'sync', 'facts.jsonl');
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    let [n, isRead] = [0, false];
    for (const event of ['write', ...events]) {
      vi.setSystemTime(Date.now() + (event === 'a day passes' ? 24 * HOUR : 1000));
      const isThere = fs.existsSync(file);
      if (event === 'write') putFile(file, `{"id":"f${++n}"}\n`);
      if (event === 'touch' && isThere) fs.utimesSync(file, ++n, n);
      if (event === 'remove') fs.rmSync(file, { force: true });
      if (event === 'the note is lost') putFile(path.join(getIndexDir(), 'state', 'sync-read.json'), '{');
      if (event === 'import') await importFromSync();
      isRead = event === 'import' ? isThere : isRead && event === 'touch' && !isThere;
      expect([event, reasonNotToImport() === null]).toEqual([event, !isRead && fs.existsSync(file)]);
    }
    vi.useRealTimers();
  }, { runs: 60 });
});

describe('the maintenance', () => {
  const anyFact = fc.record({ category: fc.constantFrom(null, 'gone', 'c'), version: fc.constantFrom(0, 1), isActive: fc.boolean(), owes: fc.nat(2).map((hours) => hours * HOUR) });
  const anyTurn = fc.record({ version: fc.constantFrom(0, 1), vector: fc.boolean(), passages: fc.boolean() });
  forAll('starts a worker when it has something to do and only then: after it has run nothing is found any more', [
    fc.array(anyFact, { maxLength: 3 }), fc.array(anyTurn, { maxLength: 3 }),
  ], async (facts, turns) => {
    const db = emptyDb();
    db.exec(`INSERT INTO ontology_domains (id, name, created_at) VALUES ('d', 'Work', '${day(0)}');
      INSERT INTO ontology_categories (id, domain_id, name, created_at) VALUES ('c', 'd', 'Ports', '${day(0)}')`);
    for (const [i, { category, version, isActive, owes }] of facts.entries()) {
      const id = addFact(db, { fact: `port ${i} is open` });
      db.prepare('UPDATE facts SET ontology_category_id = ?, is_active = ?, embedding_version = embedding_version * ? WHERE id = ?').run(category, Number(isActive), version, id);
      oweRelations(db, owes ? [id] : []);
      db.prepare('UPDATE owed_relations SET since = since - ? WHERE fact_id = ?').run(owes, id);
    }
    for (const [i, { version, vector, passages }] of turns.entries()) {
      const id = addTurn(db, { userMessage: `question ${i}`, archivePath: `/gone/${i}.jsonl` });
      db.prepare('UPDATE exchanges SET embedding_version = embedding_version * ? WHERE id = ?').run(version, id);
      if (!vector) db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run(id);
      if (!passages) db.prepare('DELETE FROM passage_owners WHERE exchange_id = ?').run(id);
    }
    const work = {
      pendingFact: () => fillFactVectors(db), pendingEx: () => fillVectors(db),
      pendingPassages: async () => { const lines = await recordPassageLines(db); return cutPendingTurns(db) + lines.unavailable + (await recordPassageLines(db)).unavailable + dropUnusedPassageTexts(db); },
    };
    const isFound = (name: keyof typeof PROBES): boolean => PROBES[name].isPending(db);
    expect(isFound('pendingOnto')).toBe(facts.some((f) => f.owes || f.category === 'gone' || (f.isActive && !f.category)));
    for (const [name, run] of Object.entries(work) as Array<[keyof typeof work, () => Promise<number>]>) {
      const [before, done] = [isFound(name), await run()];
      expect([name, before, isFound(name)]).toEqual([name, done > 0, false]);
    }
  }, { runs: 60 });

  const anyRun = fc.record({
    broken: fc.subarray(['vec reconcile', 'analyze', 'probe pendingPassages', 'the database']), waits: fc.nat(8).map((n) => n * 50), other: fc.constantFrom('none', 'none', 'alive', 'dead', 'no place for it'),
  });
  forAll('is done once in its interval and by one process, tells what failed, and leaves a line about every start', [fc.array(anyRun, { minLength: 1, maxLength: 4 })], (runs) => {
    machine();
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    process.env.MEMORY_BANK_MAINTENANCE_INTERVAL_MIN = '300';
    const claim = path.join(path.dirname(maintenanceStamp()), 'session-start-maintenance.claim');
    let last: { action: string; minutes: number } | null = null;
    for (const { broken, waits, other } of runs) {
      vi.setSystemTime(Date.now() + waits * 60_000);
      if (last) last.minutes += waits;
      failing.clear();
      for (const step of broken) failing.add(step);
      started.length = 0;
      fs.rmSync(claim, { recursive: true, force: true });
      if (other === 'alive' || other === 'dead') takeLock(claim, { directory: true, text: String(other === 'alive' ? process.ppid : 99_999_999) });
      const state = path.dirname(claim);
      const [isDue, isHeld]: boolean[] = [last === null || last.minutes >= (last.action === 'partial' ? 60 : 300), other === 'alive'];
      if (other === 'no place for it' && isDue) { fs.rmSync(state, { recursive: true, force: true }); fs.writeFileSync(state, ''); }
      runMaintenance();
      const isDone = isDue && !isHeld;
      const isStuck = isDue && other === 'no place for it';
      if (isStuck) { fs.rmSync(state); fs.mkdirSync(state); last = null; }
      const action = !isDone ? 'skipped' : isStuck || broken.includes('the database') ? 'failed' : broken.length > 0 ? 'partial' : 'ran';
      const failures = isStuck ? [expect.stringMatching(/^cannot take the maintenance lock: EEXIST/)] : action === 'failed' ? ['the database is broken'] : broken.map((step) => `${step}: ${step} is broken`);
      expect(logOf('maintenance').at(-1)).toEqual(expect.objectContaining(isDone ? { action, failures, interval_min: 300 } : { action, reason: expect.stringMatching(isDue ? /in progress/ : /last run \d+m ago/) }));
      expect([started, fs.existsSync(claim)]).toEqual([[], !isDone && (isHeld || other === 'dead')]);
      if (action !== 'failed' && isDone) {
        last = { action, minutes: 0 };
        fs.utimesSync(maintenanceStamp(), Date.now() / 1000, Date.now() / 1000);
      }
    }
    expect(logOf('maintenance')).toHaveLength(runs.length);
    vi.useRealTimers();
  }, { runs: 40 });

  it('starts each worker once that a probe finds something for', () => {
    machine();
    const db: Database.Database = emptyDb();
    addFact(db, { fact: 'port 80 is open' });
    db.exec('UPDATE facts SET embedding_version = 0');
    addTurn(db, { id: 't' });
    db.exec('DELETE FROM vec_exchanges; DELETE FROM passage_owners');
    putVector(db, 'vec_facts', 'of no fact', vectorOf('gone'));
    fs.writeFileSync(path.join(getIndexDir(), 'db.sqlite'), db.serialize());
    process.env.MEMORY_BANK_MAINTENANCE_INTERVAL_MIN = 'soon';
    runMaintenance();
    expect(started).toEqual(['scripts/reembed-worker.js', 'scripts/backfill-ontology-worker.js', 'scripts/passage-backfill-worker.js']);
    const [{ compaction, ...entry }] = logOf('maintenance');
    expect(entry).toMatchObject({
      action: 'ran', spawned: started.map((program) => path.basename(program)), vec_reconcile: expect.arrayContaining([expect.objectContaining({ table: 'vec_facts', removed: 1 })]), analyze: { tables: expect.any(Number) },
      interval_min: 360, warning: 'invalid MEMORY_BANK_MAINTENANCE_INTERVAL_MIN=soon — using 360',
    });
    expect((compaction as Array<{ table: string; action: string }>).map(({ table }) => table)).toEqual(expect.arrayContaining(['vec_facts', 'vec_facts_kr']));
  });
});

/** The plugin cache of Claude Code: <plugins>/cache/<marketplace>/<plugin>/<version>. This one has names a pattern could trip over. */
const MARKET = 'dev (1.x)+[a]';
interface Install { name: string; version?: string; dependencies?: Record<string, string> }
function cacheWith(...installs: Install[]): string {
  const cache = path.join(tempDir('plugins'), 'cache', MARKET, 'memory-bank');
  for (const { name, version, dependencies } of installs) {
    putFile(path.join(cache, name, 'dist', 'x.js'), name);
    const repository = { type: 'git', url: 'git+https://example.invalid/never-asked.git' };
    if (version) putFile(path.join(cache, name, 'package.json'), JSON.stringify({ name: 'memory-bank', version, dependencies, files: ['dist/'], repository }));
  }
  return cache;
}
const checkVersion = async (): Promise<string | null> => ((await import('../scripts/version-drift-check.js')) as { checkVersion: () => Promise<string | null> }).checkVersion();
/** A git that says what is in a file, or fails without one, and notes that it was asked. One for all: macOS looks through every new program. */
const [BIN, REAL_PATH] = [tempDir('bin'), process.env.PATH];
fs.writeFileSync(path.join(BIN, 'git'), `#!/bin/sh\necho "$*" >> "${BIN}/asked"\ncat "${BIN}/listing" 2>/dev/null || { echo "fatal: unable to access" >&2; exit 128; }\n`, { mode: 0o755 });
function gitThatSays(listing: string | null): () => number {
  for (const name of ['asked', 'listing']) fs.rmSync(path.join(BIN, name), { force: true });
  if (listing !== null) fs.writeFileSync(path.join(BIN, 'listing'), `${listing}\n`);
  process.env.PATH = `${BIN}:${REAL_PATH}`;
  return () => (fs.existsSync(path.join(BIN, 'asked')) ? fs.readFileSync(path.join(BIN, 'asked'), 'utf8').split('\n').length - 1 : 0);
}
const listingOf = (tags: string[]): string => tags.map((tag, i) => `${String(i).padStart(40, '0')}\trefs/tags/${tag}`).join('\n');

describe('newer versions', () => {
  beforeEach(() => { process.env.MEMORY_BANK_DRIFT_SWEEP = '0'; });
  const version = fc.constantFrom('1.9.0', '1.10.0', '1.10.1', '2.0.0');
  forAll('are told of in one line of JSON, wherever they are known from, and that there is none is never said', [
    version, fc.uniqueArray(version, { maxLength: 3 }), fc.option(version), fc.constantFrom('answers', 'fails', 'has no releases', 'off'),
    fc.uniqueArray(fc.constantFrom('v1.9.0', '1.10.1', 'v1.10.0', 'v2.0.1', 'v9.0.0-beta.1', 'nightly', 'v3.0'), { minLength: 1, maxLength: 4 }),
  ], async (own, others, cloned, remote, tags) => {
    machine();
    const cache = cacheWith(...[...new Set([own, ...others])].map((name) => ({ name, version: name })));
    here.install = path.join(cache, own);
    if (cloned) putFile(path.join(cache, '../../../marketplaces', MARKET, 'package.json'), JSON.stringify({ version: cloned }));
    gitThatSays(remote === 'fails' ? null : listingOf(remote === 'answers' ? tags : ['nightly', 'v9.0.0-beta.1']));
    process.env.MEMORY_BANK_DRIFT_REMOTE = remote === 'off' ? 'off' : '';
    const releases = remote === 'answers' ? tags.filter((tag) => /^v?\d+\.\d+\.\d+$/.test(tag)).map((tag) => tag.replace('v', '')) : [];
    const released = releases.sort(compareVersions).at(-1) ?? null;
    /** Newer ones, each than those before it. */
    let newest: string = own;
    const known = [[others.toSorted(compareVersions).at(-1), 'is installed. Restart the session'], [cloned, 'is in the marketplace clone'], [released, 'is released but this machine has']]
      .filter(([found]) => { const isNewer = Boolean(found) && compareVersions(found!, newest) > 0; if (isNewer) newest = found!; return isNewer; });

    await checkVersion(); // older folders get this version's code, which is told once
    const line = await checkVersion();
    expect(await checkVersion(), 'the same text is not shown twice, a changed one is').toBe(line);
    if (known.length === 0) expect(line).toBeNull();
    else {
      expect(line).not.toContain('\n');
      const { systemMessage, hookSpecificOutput: { hookEventName, additionalContext } } = JSON.parse(line!);
      expect([hookEventName, systemMessage]).toEqual(['SessionStart', `[memory-bank] v${newest} available (this session runs v${own})`]);
      const told = additionalContext.split('\n');
      expect(told).toEqual(known.map(([found, words]) => expect.stringContaining(`v${found} ${words}`)));
      expect(told.every((text: string) => text.includes(`claude plugin update memory-bank@${MARKET}`))).toBe(true);
    }
    if (remote !== 'off') expect(fs.readFileSync(path.join(BIN, 'asked'), 'utf8')).toMatch(/ -- https:\/\/example\.invalid\/never-asked\.git\n/); // the one of package.json
    const status = remote === 'off' ? 'off' : released ? 'cached' : 'unknown';
    const last = logOf('version-drift').at(-1)!;
    expect(last).toMatchObject({ version: own, marketplace_version: cloned, remote_status: status, remote_latest: released });
    expect(typeof last.remote_error).toBe(status === 'unknown' ? 'string' : 'undefined');
  }, { runs: 60 });

  const check = fc.record({ waits: fc.constantFrom(0, 0.5, 1, 23.9, 24, -5), says: fc.constantFrom('tags', 'tags', 'nothing'), url: fc.constantFrom('a', 'a', 'a', 'b') });
  forAll('are looked for upstream once a day, and an hour after that failed', [fc.array(check, { minLength: 2, maxLength: 6 })], async (checks) => {
    machine();
    here.install = path.join(cacheWith({ name: '1.0.0', version: '1.0.0' }), '1.0.0');
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    let last: { at: number; url: string; isKnown: boolean } | null = null;
    for (const { waits, says, url } of checks) {
      vi.setSystemTime(Date.now() + waits * HOUR);
      const timesAsked = gitThatSays(says === 'tags' ? listingOf(['v1.0.0']) : null);
      process.env.MEMORY_BANK_DRIFT_REMOTE = url;
      await checkVersion();
      const isKept: boolean = last !== null && last.url === url && Date.now() >= last.at && Date.now() - last.at < (last.isKnown ? 24 : 1) * HOUR;
      expect(timesAsked()).toBe(isKept ? 0 : 1);
      if (!isKept) last = { at: Date.now(), url, isKnown: says === 'tags' };
      expect(logOf('version-drift').at(-1)!.remote_status).toBe(!last!.isKnown ? 'unknown' : isKept ? 'cached' : 'ok');
    }
    vi.useRealTimers();
  }, { runs: 30 });

  it.each<[how: string, signal: NodeJS.Signals | null]>([['when it takes too long', null], ['when this program is ended', 'SIGTERM'], ['when it is killed', 'SIGKILL']])(
    'leave nothing of git behind %s', async (_, signal) => {
      machine();
      const silent = net.createServer(() => { /* takes the connection and says nothing */ }).listen(0, '127.0.0.1');
      onTestFinished(() => { silent.close(); });
      await new Promise((resolve) => { silent.on('listening', resolve); });
      const url = `http://127.0.0.1:${(silent.address() as net.AddressInfo).port}/${path.basename(tempDir('remote'))}.git`;
      const git = (): string[] => spawnSync('pgrep', ['-f', url], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
      const program = spawn(process.execPath, [path.join(REPO, 'scripts/version-drift-check.js')], { env: { ...process.env, PATH: REAL_PATH, MEMORY_BANK_DRIFT_REMOTE: url }, stdio: 'ignore' });
      const ended = new Promise((resolve) => { program.on('exit', (code, by) => resolve(by ?? code)); });
      while (git().length < 2) await sleep(20); // git and the helper that talks HTTP
      if (signal) program.kill(signal);
      expect(await ended).toBe(signal ?? 0);
      // At once, or when nobody is left to end it by itself: after five seconds in which nothing came.
      for (let i = 0; i < (signal ? 100 : 5) && git().length > 0; i++) await sleep(100);
      expect(git()).toEqual([]);
      if (!signal) expect(logOf('version-drift').at(-1)).toMatchObject({ remote_status: 'unknown', remote_error: 'timed out after 3000ms' });
    }, 60_000);
});

describe('programs of older versions', () => {
  it('are ended when their folder has older code, whatever its name says, and nothing else is', async () => {
    machine();
    const cache = cacheWith({ name: '2.0.0', version: '2.0.0' }, { name: '1.4.0', version: '1.4.0', dependencies: { other: '1' } }, { name: '1.5.0', version: '1.5.0' }, { name: '1.6.0' });
    here.install = path.join(cache, '2.0.0');
    process.env.MEMORY_BANK_DRIFT_REMOTE = 'off';
    delete process.env.MEMORY_BANK_DRIFT_SWEEP;
    fs.mkdirSync(path.join(cache, '1.7.0'));
    const running = new Map<string, number>();
    const run = (folder: string, program: string, { flags = [] as string[], text = 'setInterval(() => {}, 1000)', by = process.execPath } = {}): void => {
      const file = path.join(cache, folder, program);
      putFile(file, text);
      const child = spawn(by, [...flags, file], { stdio: 'ignore' });
      onTestFinished(() => { child.kill('SIGKILL'); });
      running.set(`${folder} ${path.basename(by)} ${program}`, child.pid!);
    };
    // In 1.4.0 the code is old and stays so, for it needs other packages. 1.5.0 is about to get the new code, and 1.7.0 has lost its package.json.
    for (const program of DETACHED) run('1.4.0', program);
    run('1.4.0', 'scripts/reembed-worker.js', { flags: ['--no-warnings'], text: "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" });
    const stay: Array<[string, string, object?]> = [
      ['1.4.0', 'dist/shared-server.js'], ['1.4.0', 'cli/mcp-server-wrapper.js'], ['1.4.0', 'scripts/fact-extract-worker.js', { by: '/usr/bin/tail', flags: ['-f'] }],
      ['1.5.0', 'dist/sync-cli.js'], ['2.0.0', 'dist/sync-cli.js'],
    ];
    for (const [folder, program, how] of stay) run(folder, program, how);
    await sleep(500);
    const line = await checkVersion();
    const left = [...running].filter(([, pid]) => { try { process.kill(pid, 0); return isAlive(pid); } catch { return false; } }).map(([name]) => name);
    expect(left).toEqual(['1.4.0 node dist/shared-server.js', '1.4.0 node cli/mcp-server-wrapper.js', '1.4.0 tail scripts/fact-extract-worker.js', '1.5.0 node dist/sync-cli.js', '2.0.0 node dist/sync-cli.js']);
    expect(JSON.parse(line!).systemMessage).toContain(`swept ${DETACHED.length + 1} stale-version worker(s) (running < v2.0.0)`);
  }, 60_000);
});
/** A child that ended stays in the list of processes until its parent has asked how. */
const isAlive = (pid: number): boolean => !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim());
