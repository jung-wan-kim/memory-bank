import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const IDLE_MS = 400;
const model = vi.hoisted(() => {
  Object.assign(process.env, { MEMORY_BANK_INJECT_IDLE_MS: '400', MEMORY_BANK_INJECT_RECLAIM_MS: '30' });
  return { ready: true, loads: 0 };
});
let db: Database.Database;
vi.mock('../src/search.js', () => ({ getSearchDb: () => db }));
vi.mock('../src/embeddings.js', async () => ({
  ...await import('./kit/embeddings.js'), embeddingsReady: () => model.ready, initEmbeddings: async () => { model.loads++; },
}));
import { startInjectDaemon } from '../src/inject-daemon.js';
import { getInjectLogPath } from '../src/inject-log.js';
import { loadLedger } from '../src/inject-ledger.js';
import {
  ANSWER_WAIT_MS, HANDOVER_MS, HOOK_BUDGET_MS, LOG_MARGIN_MS, millisecondsOf, MIN_COMPUTE_MS, patienceMs, WARMING_WAIT_MS,
} from '../src/inject-protocol.js';
import { injectSocketPathIn, MAX_UNIX_SOCKET_PATH_BYTES } from '../src/version-guard.js';
import { deadSocket, listening, pieces, shortConfig, talk } from './kit/daemon.js';
import { during, embedded } from './kit/embeddings.js';
import type { Exploration, View } from './kit/interleave.js';
import { forAll } from './kit/property.js';
import { addFact } from './kit/rows.js';
import { emptyDb, jsonLines, machine, putFile } from './kit/world.js';

const FACT = '배포는 Vercel 프리뷰로 먼저 확인한 다음 승격한다 🚀';
const QUESTION = '배포는 Vercel 프리뷰로 먼저 확인한 다음 승격하나?';

describe('one question to the daemon', () => {
  let config: ReturnType<typeof shortConfig>;
  let daemon: ReturnType<typeof startInjectDaemon>;
  let sessions = 0;
  beforeAll(async () => {
    db = emptyDb();
    addFact(db, { fact: FACT, project: null, near: QUESTION });
    config = shortConfig();
    machine(); // no database is named in the environment
    process.env.MEMORY_BANK_CONFIG_DIR = config.dir;
    daemon = startInjectDaemon();
    await vi.waitFor(() => expect(daemon.owning()).toBe(true));
  });
  /** The model is there and takes so long, or not yet there, or it fails. */
  const modelTakes = (ms: number, more: { isLoading?: true; fails?: true } = {}): void => {
    model.ready = !more.isLoading;
    during.embedding = () => new Promise((resolve, reject) => { setTimeout(() => (more.fails ? reject(new Error('no model')) : resolve()), ms); });
  };
  beforeEach(() => modelTakes(0));
  afterAll(() => daemon.close());

  const requestOf = (prompt: string, more = {}, env = {}): string => JSON.stringify({
    stdin: JSON.stringify({ prompt, cwd: '/proj 🚀', session_id: `session-${++sessions}`, ...more }), env, cwd: '', req_id: `r-${sessions}`, client_impl: 'node',
  });
  /** Nothing here says which project the question is about, and a daemon must not take its own. */
  const NO_FOLDER = [undefined, null, '', 'relative', 7, '/a\0b', `/${'x'.repeat(4096)}`];
  /** What is asked, what comes back, whether it is computed, the line in the log, and what is wrong with the model. */
  const kinds: Record<string, () => [string, RegExp, boolean, object?, Parameters<typeof modelTakes>[1]?]> = {
    'a question': () => [requestOf(QUESTION), /^ok \d+\n📌[^]*🚀[^]*\n$/, true, { project: '/proj 🚀', req_id: `r-${sessions}`, client_impl: 'node' }],
    'nothing to search for': () => [requestOf('응'), /^ok 0\n$/, false, { status: 'skipped', reason: 'short', via: 'client' }],
    'a question without a folder': () => [requestOf(QUESTION, { cwd: NO_FOLDER[sessions % 7] }), /^error bad-cwd\n$/, false, {}, { isLoading: true }],
    'a question about another database': () => [requestOf(QUESTION, {}, { TEST_DB_PATH: '/other.sqlite' }), /^error other-database\n$/, false],
    'a request of an older build': () => [JSON.stringify({ prompt: QUESTION, cwd: '/proj', session_id: 'old' }), /^error failed\n$/, false],
    'no JSON': () => [QUESTION, /^error failed\n$/, false],
    'a question while the model loads': () => [requestOf(QUESTION), /^warming\nok \d+\n📌/, true, {}, { isLoading: true }],
    'nothing to search for while the model loads': () => [requestOf('응'), /^ok 0\n$/, false, {}, { isLoading: true }],
    'a question the model fails on': () => [requestOf(QUESTION), /^error failed\n$/, false, { status: 'error', error: 'no model' }, { fails: true }],
  };
  const another = `${JSON.stringify({ stdin: QUESTION, env: {}, cwd: '/' })}\n`;
  forAll('each request has one answer, however it is cut into pieces and whatever comes after it',
    [fc.constantFrom(...Object.keys(kinds)), fc.array(fc.nat(600), { maxLength: 6 }), fc.constantFrom('', 'x', '\n', another)], async (kind, cuts, rest) => {
      const [line, answer, computed, logged = {}, trouble] = kinds[kind]();
      modelTakes(3, trouble);
      const before = embedded.length;
      const heard = await talk(config.socket, pieces(`${line}\n${rest}`, cuts));
      expect(heard).toMatch(answer);
      const [, length = 0, block = ''] = /(?:^|\n)ok (\d+)\n([^]*)$/.exec(heard) ?? [];
      expect([Buffer.byteLength(block), embedded.slice(before)]).toEqual([Number(length), computed ? [QUESTION] : []]);
      expect(jsonLines(getInjectLogPath()).at(-1) ?? {}).toMatchObject(logged);
    }, { runs: 90, examples: [['a question', [70, 71, 72, 73], '\n'], ['a question', [], another], ['a question', [220, 250], another]] });

  forAll('counts the facts as shown when it hears that the block is out, else not', [fc.constantFrom('delivered\n', 'delivered', '', 'no\n')], async (word) => {
    await talk(config.socket, [`${requestOf(QUESTION)}\n`], () => word);
    await talk(config.socket, [`${requestOf('응')}\n`]); // by then it has heard the word before
    expect(loadLedger(`session-${sessions - 1}`).size).toBe(word === 'delivered\n' ? 2 : 0);
  }, { runs: 12, examples: [['delivered\n'], ['']] });

  it('waits for nobody longer than the idle time, wherever in a request he stops, but the client may have to', async () => {
    /** Says something and then nothing until the daemon has had enough. */
    const isDropped = (say: string): Promise<boolean> => new Promise((resolve) => {
      let isIn = false;
      const conn = net.connect({ path: config.socket, allowHalfOpen: true }, () => { isIn = true; }).on('error', () => resolve(isIn)).resume();
      conn.write(say);
      setTimeout(() => { conn.write('x', (error) => { conn.destroy(); resolve(Boolean(error)); }); }, IDLE_MS * 2);
    });
    modelTakes(IDLE_MS * 2);
    const slow = talk(config.socket, [`${requestOf(QUESTION)}\n`]);
    const request = `${requestOf('응')}\n`;
    const dropped: Array<Promise<boolean>> = [];
    for (const say of [...Array.from({ length: request.length + 1 }, (_, n) => request.slice(0, n)), 'x'.repeat(4_000_001)]) {
      dropped.push(isDropped(say));
      await new Promise(setImmediate); // more than 128 at once are refused
    }
    expect((await Promise.all(dropped)).indexOf(false)).toBe(-1);
    expect(await slow).toMatch(/^ok \d+\n📌/);
  });
});

/** On files and sockets in memory. */
describe('every order of the steps of several processes', () => {
  const FOLDER = '/index';
  const SOCKET = `${FOLDER}/inject-daemon-2.sock`;
  const NOW = 1_000_000_000;
  let kit: typeof import('./kit/interleave.js');
  const load = async () => ({ ...await import('../src/socket-name.js'), ...await import('../src/inject-ledger.js'), ...await import('../src/inject-log.js') });
  let code: Awaited<ReturnType<typeof load>>;
  beforeAll(async () => {
    vi.resetModules();
    kit = await import('./kit/interleave.js');
    const files = kit.fsModule.default;
    /** A text of more than a thousand characters stands for one ten thousand times as long. */
    const statSync = (...given: never[]) => {
      const found = files.statSync(...given) as { size: number } | undefined;
      return found && { ...found, size: found.size > 1000 ? found.size * 10_000 : found.size };
    };
    const mocks = {
      'node:fs': { default: { ...files, statSync } }, 'node:net': kit.netModule, 'node:child_process': kit.processModule,
      '../src/paths.js': { getIndexDir: () => FOLDER, privateDir: (dir: string) => { files.mkdirSync(dir, { recursive: true }); return dir; } },
    };
    for (const [name, mock] of Object.entries(mocks)) vi.doMock(name, () => mock);
    code = await load();
    for (const name of Object.keys(mocks)) vi.doUnmock(name);
  });
  beforeEach(() => { vi.stubGlobal('setTimeout', (run: () => void) => { queueMicrotask(run); return { unref: () => {} }; }); });

  type Process = Exploration['processes'][number];
  const server = (pid: number, looks: number, end?: 'closed' | 'dead'): Process => ({ pid, run: async () => {
    const own = kit.netModule.createServer();
    const { listen } = own;
    let tries = 0;
    let begins = 0;
    const keeper = code.keepName(own as never, SOCKET, () => { if (++begins > tries) throw new Error('it begins again with the name it has'); });
    for (let look = 1; look <= looks; look++) {
      own.listen = (file) => { if (++tries > look) throw new Error('it listens again without a pause'); listen(file); };
      kit.note('looks');
      await keeper.look();
    }
    if (end === 'closed') { await keeper.close(); kit.note('closed'); }
    if (end === 'dead') kit.die();
  } });
  /** Somebody who deletes the file, and what a server of another version does when it has started. */
  const cleaner: Process = { pid: 50, run: () => { kit.fsModule.default.rmSync(SOCKET, { force: true }); kit.note('gone'); } };
  const older: Process = { pid: 52, run: () => kit.netModule.createServer().listen(SOCKET) }; // of a build that knows no lock
  const sweeper: Process = { pid: 51, run: async () => { await code.removeLeftovers(FOLDER, `${FOLDER}/inject-daemon-3.sock`); kit.note('gone'); } };

  const nobodyIsRobbed = ({ notes }: View): void => { expect(notes.filter(([pid, what]) => pid !== 50 && String(what).startsWith('took'))).toEqual([]); };
  /** Once every server that still runs has looked after the last thing that happened to the name, one of them has it. */
  const oneHasIt = (pids: number[]) => ({ notes, files }: View): void => {
    const last = notes.findLastIndex(([, what]) => ['gone', 'closed', 'dead'].includes(String(what)));
    const running = pids.filter((pid) => !notes.some(([p, what]) => p === pid && (what === 'closed' || what === 'dead')));
    const isDone = running.every((pid) => notes.some(([p, what], i) => i > last && p === pid && what === 'looks'));
    if (isDone && running.length > 0) expect(running.map((pid) => `socket ${pid}`)).toContain(files[SOCKET]);
  };
  const run = (processes: Process[], more: Partial<Exploration>): Promise<unknown> =>
    kit.explore({ processes, nowMs: NOW, check: nobodyIsRobbed, ...more, files: { [FOLDER]: null, ...more.files } });

  const DEAD = { [SOCKET]: 'socket 99' };
  const two = (): Process[] => [server(1, 1), server(2, 1)];
  it.each<[string, () => Process[], Partial<Exploration>]>([
    ['two start', two, {}],
    ['two find the socket of a killed one', two, { files: DEAD }],
    ['two find the socket and the lock of a killed one, by a clock that was ahead', two,
      { files: { ...DEAD, [`${SOCKET}.lock`]: '99' }, writtenAt: NOW + 3 * 3_600_000 }],
    ['one ends, one stays', () => [server(1, 1, 'closed'), server(2, 2)], {}],
    ['one is killed, one stays', () => [server(1, 1, 'dead'), server(2, 2)], {}],
    ['one may die between any two steps', two, { files: DEAD, crashes: 1, atEnd: undefined }],
    ['somebody deletes the file', () => [server(1, 2), server(2, 1), cleaner], {}],
    ['a server of another version clears up', () => [sweeper, server(2, 2)], { files: DEAD }],
    ['one of a build without locks may take the name (only the tries are counted)', () => [server(1, 1), older], { check: () => {}, atEnd: undefined }],
    ['one of a build without locks answers', () => [server(1, 2, 'closed'), server(2, 1)],
      { files: { [SOCKET]: 'socket 77' }, alive: { 77: 0 }, atEnd: ({ files }) => { expect(files[SOCKET]).toBe('socket 77'); } }],
  ])('%s: no server loses its name to another, and one has it in the end', async (_, cast, more) => {
    const processes = cast();
    await run(processes, { atEnd: oneHasIt(processes.map(({ pid }) => pid).filter((pid) => pid < 50)), ...more });
  }, 120_000);

  const LEDGER = `${FOLDER}/state/inject-ledger/session-1.json`;
  const LOG = `${FOLDER}/logs/inject-context.jsonl`;
  const FOLDERS = { [`${FOLDER}/state`]: null, [path.dirname(LEDGER)]: null, [path.dirname(LOG)]: null };
  const delivers = (pid: number): Process => ({ pid, run: () => {
    kit.note('begins');
    code.appendLedger('session-1', new Set(), [`fact-${pid}`, `t:${pid}`]);
  } });
  const compacts: Process = { pid: 9, run: () => { code.resetLedger('session-1'); kit.note('empty'); } };
  const keysIn = ({ files }: View): string[] => (files[LEDGER] ?? '').split('\n').filter(Boolean).flatMap((line) => JSON.parse(line) as string[]);

  it('blocks that are delivered at the same time are all remembered', async () => {
    for (const [files, old] of [[{ ...FOLDERS, [LEDGER]: '["old"]' }, ['old']], [{}, []]] as const) {
      const all = [1, 2, 3].flatMap((pid) => [`fact-${pid}`, `t:${pid}`]).concat(old);
      await run([1, 2, 3].map(delivers), { files, atEnd: (view) => { expect(keysIn(view).sort()).toEqual(all.sort()); } });
    }
  });
  it('what a compaction made the session forget does not come back, and what is delivered after it stays', async () => {
    await run([delivers(1), delivers(2), compacts], { files: { ...FOLDERS, [LEDGER]: '["old"]' }, check: (view) => {
      const at = view.notes.findIndex(([, what]) => what === 'empty');
      if (at < 0) return;
      const later = view.notes.slice(at + 1).filter(([pid]) => view.done.has(pid)).map(([pid]) => `fact-${pid}`);
      expect([keysIn(view), keysIn(view).includes('old')]).toEqual([expect.arrayContaining(later), false]);
    } });
  });
  it('a log that is full is moved once, whoever finds it full, and no line is lost', async () => {
    const full = `${'x'.repeat(1000)}\n`;
    const logs = (pid: number): Process => ({ pid, run: () => { code.appendInjectLog({ status: 'skipped', reason: `by ${pid}` }); } });
    await run([logs(1), logs(2)], { files: { ...FOLDERS, [LOG]: full, [`${LOG}.old`]: 'older\n' }, crashes: 1, atEnd: ({ files, dead }) => {
      const kept = [files[LOG], files[`${LOG}.old`]].join('');
      expect([kept.includes(full), [1, 2].filter((pid) => !dead.includes(pid) && !kept.includes(`by ${pid}`))]).toEqual([true, []]);
      if (dead.length === 0) expect(files[`${LOG}.old`]).toContain(full);
    } });
  }, 60_000);
});

describe('the socket on a real disk', () => {
  const name = fc.oneof({ weight: 4, arbitrary: fc.stringMatching(/^inject-daemon-[0-9A-Za-z.+-]{1,9}\.sock$/) }, fc.constantFrom('inject-daemon-1 2.sock', 'mb-shared-1.sock'));
  const other = fc.record({ name, is: fc.constantFrom('dead', 'dead', 'young', 'alive', 'a file') });
  forAll('the second server takes over from the first, keeps its name when the first ends, and leaves nothing dead behind', [
    fc.uniqueArray(other, { minLength: 1, maxLength: 5, selector: (one) => one.name.toLowerCase() }),
  ], async (others) => {
    const { dir, index, socket } = shortConfig();
    process.env.MEMORY_BANK_CONFIG_DIR = dir;
    await deadSocket(socket);
    fs.writeFileSync(`${socket}.lock`, '999999'); // no process has that number
    for (const { name: file, is } of others.map((one) => ({ ...one, name: path.join(index, one.name) }))) {
      await (is === 'alive' ? listening(file, () => {}) : is === 'a file' ? putFile(file, '') : deadSocket(file));
      if (is !== 'young') fs.utimesSync(file, 0, 0);
    }
    const left = others.filter((one) => one.is !== 'dead' || !/^inject-daemon-\S+$/.test(one.name)).map((one) => one.name).sort();
    model.loads = 0;
    const [first, second] = [startInjectDaemon(), startInjectDaemon()];
    const hasIt = ({ owning }: typeof first) => vi.waitFor(() => expect(owning()).toBe(true), 10_000);
    const sockets = (): string[] => fs.readdirSync(index).filter((file) => /\.sock/.test(file) && !file.startsWith(path.basename(socket))).sort();
    await hasIt(first);
    await vi.waitFor(() => expect(sockets()).toEqual(left), 10_000);
    expect([second.owning(), model.loads, (fs.statSync(socket).mode & 0o777).toString(8)]).toEqual([false, 1, '600']);
    await first.close();
    await hasIt(second);
    fs.unlinkSync(socket);
    await hasIt(second);
    await second.close();
    await vi.waitFor(() => expect([sockets(), fs.existsSync(socket), fs.existsSync(`${socket}.lock`)]).toEqual([left, false, false]), 10_000);
  }, { runs: 5, timeout: 120_000 });

  const version = fc.oneof(fc.stringMatching(/^[0-9A-Za-z.+-]{1,32}$/), fc.string());
  forAll('a socket has a name of its own version in the folder, no longer than a socket path may be',
    [version, version, fc.integer({ min: 1, max: 130 })], (one, other, length) => {
      const folder = `/${'가'.repeat(length / 3)}${'d'.repeat(length % 3)}`;
      const [a, b] = [one, other].map((v) => injectSocketPathIn(folder, v));
      for (const name of [a, b]) if (name !== null) expect([path.dirname(name), Buffer.byteLength(name) <= MAX_UNIX_SOCKET_PATH_BYTES]).toEqual([folder, true]);
      if (length < 50 && one !== other && [one, other].every((v) => /^[0-9A-Za-z.+-]{1,32}$/.test(v))) expect(a).not.toBe(b);
      expect(a === null).toBe(length + '//inject-daemon.sock'.length > MAX_UNIX_SOCKET_PATH_BYTES);
    }, { runs: 300 });

  it('without a name that is short enough there is no daemon, and it says so', () => {
    const say = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.MEMORY_BANK_CONFIG_DIR = path.join(shortConfig().dir, 'x'.repeat(MAX_UNIX_SOCKET_PATH_BYTES));
    expect(startInjectDaemon().owning()).toBe(false);
    expect(say.mock.calls.join()).toMatch(new RegExp(`inject daemon off: .*\\(${MAX_UNIX_SOCKET_PATH_BYTES} bytes\\)`));
  });
});

forAll('the model is loaded once for all who ask at the same time, and again only when that failed',
  [fc.array(fc.tuple(fc.integer({ min: 1, max: 4 }), fc.boolean()), { maxLength: 5 })], async (rounds) => {
    const now = { loads: 0, works: false };
    vi.resetModules();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('MEMORY_BANK_EMBEDDING_MODEL', 'some/model'); // one that transformers.js loads
    vi.doMock('@xenova/transformers', () => ({ env: {}, pipeline: async () => { now.loads++; if (!now.works) throw new Error('no model'); return () => {}; } }));
    const { embeddingsReady, initEmbeddings } = await vi.importActual<typeof import('../src/embeddings.js')>('../src/embeddings.js');
    for (const [round, [callers, works]] of rounds.entries()) {
      const tried = rounds.slice(0, round + 1).findIndex(([, isThere]) => isThere) + 1; // the round in which it was there
      now.works = works;
      const ends = await Promise.allSettled(Array.from({ length: callers }, () => initEmbeddings()));
      expect([now.loads, embeddingsReady(), ends.every(({ status }) => (status === 'fulfilled') === tried > 0)]).toEqual([tried || round + 1, tried > 0, true]);
    }
  }, { runs: 30 });

describe('the time of a hook', () => {
  forAll('a time from the environment is a positive number a timer can wait for, else the default', [
    fc.oneof(fc.constantFrom(undefined, '', '0', '-5', 'abc', 'NaN', '1e400', '9'.repeat(30)), fc.integer().map(String), fc.double().map(String), fc.string()),
  ], (raw) => { expect(millisecondsOf(raw, 7)).toBe(Number(raw) > 0 ? Math.min(Number(raw), 2 ** 31 - 1) : 7); }, { runs: 500 });

  it('after the longest wait there is time to hand over, to compute the block and to say how it went; of a short budget half is left', () => {
    for (let budget = 1; budget <= 200_000; budget++) {
      const left = budget - patienceMs(budget);
      if (left !== Math.min(HANDOVER_MS + MIN_COMPUTE_MS + LOG_MARGIN_MS, budget / 2)) throw new Error(`${left} of ${budget}`);
    }
    expect(patienceMs(HOOK_BUDGET_MS)).toBeGreaterThanOrEqual(ANSWER_WAIT_MS + WARMING_WAIT_MS); // the model may take all of its time
  });
});
