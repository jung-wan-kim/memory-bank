import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';

/** What the relay finds outside: a lock, the processes, the code on disk. */
const outside = vi.hoisted(() => ({
  spawn: (_program: string): unknown => { throw new Error('nothing to start'); },
  lock: (): object => ({ acquired: true, release: () => {} }),
  running: new Map<number, string>(),
  /** Null: it cannot be read. */
  identity: 'a'.repeat(64) as string | null,
  otherNode: null as string | null,
}));
vi.mock('node:net', async () => (await import('./kit/sockets.js')).netModule);
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: (program: string) => outside.spawn(program) }));
vi.mock('../src/pid-lock.js', () => ({ takeLock: () => outside.lock() }));
vi.mock('../src/node-abi.js', () => ({ compatibleNodeFor: () => outside.otherNode }));
vi.mock('../src/proc.js', async (real) => ({
  ...(await real<object>()), isRunning: (pid: number) => outside.running.has(pid), commandLineOf: (pid: number) => outside.running.get(pid) ?? '',
}));
vi.mock('../src/shared-mode.js', async (real) => ({ ...(await real<object>()), sharedMode: () => {
  if (outside.identity === null) throw new Error('ENOENT');
  return { kind: 'shared', identity: outside.identity };
} }));
vi.mock('../src/unix-socket.js', async (real) => {
  const { sockets } = await import('./kit/sockets.js');
  return {
    ...(await real<object>()), nameExists: (p: string) => sockets.has(p),
    socketIdentity: (p: string) => (sockets.has(p) ? { id: sockets.get(p), mtimeMs: 0 } : null),
  };
});

import { answersWithinMs, Relay, relayTimes, type Shared } from '../src/relay.js';
import { sessionLlmEnv, type SessionContext } from '../src/session-context.js';
import { childEnvFor, distFingerprint, serverEnvFor, serverEnvKind, sharedPidPath, sharedServerIdentity, spawnEnvFor } from '../src/shared-identity.js';
import { readHello, startSharedServer } from '../src/shared-server-core.js';
import { onLines, LastingSession } from '../src/wrapper-core.js';
import { pass, useClock } from './kit/clock.js';
import { everyOf, forAll } from './kit/property.js';
import { connect, onConnect, sockets, type FakeSocket } from './kit/sockets.js';
import { tempDir } from './kit/world.js';

const IDENTITY = 'a'.repeat(64);
const SOCKET = path.join(tempDir('relay'), 's.sock');
const READY = { protocolVersion: '1', capabilities: {}, serverInfo: { name: 'memory-bank', version: '1' } };
const T = relayTimes({});
/** Longer than anything a relay does before it settles down. */
const LONG = 20 * 60_000;
const MODE: Shared = {
  kind: 'shared', socketPath: SOCKET, indexDir: tempDir('relay'), identity: IDENTITY, version: '1', serverEnv: {}, serverEntry: '/plugin/dist/shared-server.js',
};
const upTo = (max: number): fc.Arbitrary<number> => fc.integer({ min: 0, max });

/** How a server process does. */
interface Behaviour {
  /** How long it takes until it listens, or ends with `exit` instead. */
  up: number;
  exit?: number | NodeJS.Signals;
  /** What it says to a hello instead of the right answer, and to a handshake that is not the client's first (null: nothing). */
  hello?: object;
  handshake?: object | null;
  /** How long an answer takes. */
  answersIn?: number;
  /** How long it has listened when it ends by itself, or stops to answer anything. */
  dies?: number;
  hangs?: number;
}

/** A server process, as far as a relay can see it. */
class Process extends EventEmitter {
  /**
   * The calls it got; how silent it had been at every ping, null when it owed nothing; its connections, and when it
   * refused one. What it says in the very millisecond of a ping nobody can have heard yet.
   */
  readonly got: Array<{ id: number; at: number }> = [];
  readonly refused: number[] = [];
  readonly pings: Array<number | null> = [];
  readonly links: Array<{ from: number; to: number; ready: boolean }> = [];
  wronged = false;
  gone = false;
  private listensSince = Infinity;
  private readonly open: FakeSocket[] = [];

  constructor(readonly how: Behaviour, readonly pid: number, private readonly isGreeted: () => boolean) {
    super();
    outside.running.set(pid, `node ${MODE.serverEntry} --mb-shared=${IDENTITY.slice(0, 8)}`);
    setTimeout(() => this.listen(), how.up);
  }
  unref(): void {}
  kill(signal: NodeJS.Signals): void {
    if (this.listensSince < Infinity && !this.hung()) this.wronged = true;
    if (signal === 'SIGKILL' || !this.hung()) this.end(signal);
  }
  private hung(): boolean { return Date.now() >= this.listensSince + (this.how.hangs ?? Infinity); }

  private listen(): void {
    const { exit, dies } = this.how;
    if (this.gone) return;
    if (exit !== undefined || sockets.get(SOCKET)) return this.end(exit ?? 76);
    this.listensSince = Date.now();
    fs.writeFileSync(sharedPidPath(SOCKET), `${this.pid}`);
    sockets.set(SOCKET, (socket) => this.take(socket));
    if (dies !== undefined) setTimeout(() => this.end('SIGKILL'), dies);
  }

  private end(how: number | NodeJS.Signals): void {
    if (this.gone) return;
    this.gone = true;
    outside.running.delete(this.pid);
    if (this.listensSince < Infinity) sockets.set(SOCKET, null); // it leaves its file
    for (const socket of this.open) socket.destroy();
    queueMicrotask(() => this.emit('exit', ...(typeof how === 'number' ? [how, null] : [null, how])));
  }

  private take(socket: FakeSocket): void {
    const link = { from: Date.now(), to: Infinity, ready: false };
    const owed = new Set<number>();
    let quietSince = 0;
    let quietBefore = 0;
    const say = (message: object): void => {
      if (this.hung()) return;
      if (Date.now() > quietSince) quietBefore = Date.now() - quietSince;
      quietSince = Date.now();
      socket.write(`${JSON.stringify(message)}\n`);
    };
    this.open.push(socket);
    socket.on('close', () => { link.to = Date.now(); });
    onLines(socket as never, (line) => {
      const { mb_relay, ping, id, method } = JSON.parse(line);
      if (ping) this.pings.push(quietSince === Date.now() ? quietBefore : owed.size > 0 ? Date.now() - quietSince : null);
      if (ping) return say({ mb_relay, pong: ping });
      if (mb_relay && !this.hung()) this.how.hello ? this.refused.push(Date.now()) : this.links.push(link);
      if (mb_relay) return say(this.how.hello ?? { mb_relay, ok: true, pid: this.pid, version: '1' });
      this.got.push({ id, at: Date.now() });
      if (owed.size === 0) quietSince = Date.now();
      owed.add(id);
      const answer = method === 'initialize' && this.isGreeted() ? this.how.handshake : undefined;
      if (answer === null) return;
      setTimeout(() => {
        if (this.hung()) return;
        owed.delete(id);
        link.ready ||= id === 1 && answer === undefined;
        say({ id, ...(answer ?? { result: READY }) });
      }, this.how.answersIn ?? 5);
    });
  }
}

/** A session with its relay. The n-th server that is started does as `behave(n)` says. */
function setUp(behave: (n: number) => Behaviour | undefined = () => undefined, youngMs = T.youngMs) {
  useClock();
  sockets.clear();
  fs.rmSync(sharedPidPath(SOCKET), { force: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('MEMORY_BANK_RELAY_YOUNG_MS', String(youngMs));
  const servers: Process[] = [];
  const programs: string[] = [];
  const connects: number[] = [];
  const told: Array<{ id: number; at: number; error?: { code: number; message: string } }> = [];
  const ended: number[] = [];
  onConnect.call = () => { connects.push(Date.now()); };
  outside.spawn = (program) => {
    programs.push(program);
    servers.push(new Process(behave(servers.length) ?? { up: 300 }, 1_000 + servers.length, () => told.some((m) => m.id === 1)));
    return servers.at(-1);
  };
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    const server = servers.find((s) => s.pid === pid && !s.gone);
    if (!server) throw new Error('ESRCH');
    server.kill(signal as NodeJS.Signals);
    return true;
  });
  const session = new LastingSession((line) => { told.push({ ...JSON.parse(line), at: Date.now() }); });
  const relay = new Relay(MODE, { cwd: '/work', env: {}, envMissing: [], locale: null }, session, (code) => { ended.push(code); });
  const ask = (id: number, method = 'tools/call'): void => session.fromClient(JSON.stringify({ id, method }));
  return { servers, programs, connects, told, ended, relay, ask, start: Date.now() };
}

afterEach(() => {
  outside.running.clear();
  outside.lock = () => ({ acquired: true, release: () => {} });
  outside.identity = IDENTITY;
  outside.otherNode = null;
});

describe('the relay', () => {
  const anyBehaviour: fc.Arbitrary<Behaviour> = fc.tuple(fc.record({ up: upTo(40_000), answersIn: upTo(60_000) }), fc.oneof(
    fc.constant({}),
    fc.record({ exit: fc.constantFrom<number | NodeJS.Signals>(0, 1, 69, 76, 'SIGKILL') }),
    { weight: 3, arbitrary: fc.record({ dies: upTo(20_000) }) },
    fc.record({ hangs: upTo(60_000) }),
    fc.constantFrom({ handshake: null }, { handshake: { result: {} } }, { handshake: { error: { code: 1, message: 'no' } } }),
    fc.constantFrom({ hello: {} }, { hello: { mb_relay: 1, ok: false, error: 'bad-env' } }),
  )).map(([how, end]) => ({ ...how, ...end }));

  forAll('whatever servers do, each call is answered once and run once at most, and servers are asked, pinged, ended and started only when it is time',
    [fc.array(anyBehaviour, { maxLength: 8 }), fc.array(upTo(50_000), { maxLength: 6 })], async (behaviours, pauses) => {
      const { told, servers, connects, ask, relay, start } = setUp((n) => behaviours[n], 1);
      const asked = [{ id: 1, at: start }];
      ask(1, 'initialize');
      for (const [i, pause] of pauses.entries()) {
        await pass(pause);
        asked.push({ id: i + 2, at: Date.now() });
        ask(i + 2);
      }
      await pass(LONG);
      for (let id = 100; id < 110; id++) { // from here on what is started works
        asked.push({ id, at: Date.now() });
        ask(id);
        await pass(100_000);
      }
      relay.stop();
      // One that hears a session and does not serve it in time is not ended: it may have others.
      const isStuck = servers.some(({ gone, how }) => !gone && (how.hello || how.handshake !== undefined || how.answersIn! >= T.helloMs));
      assert(isStuck || !told.at(-1)!.error, 'it does not find a server again');
      const links = servers.flatMap((s) => s.links);
      for (const { id, at } of asked) {
        const [answer, ...others] = told.filter((m) => m.id === id);
        assert(answer && others.length === 0, `${others.length + Number(!!answer)} answers to ${id}`);
        const runs = servers.flatMap((s) => s.got.filter((call) => call.id === id && id !== 1));
        assert(runs.length <= 1, `${id} was given to ${runs.length} servers`);
        if (answer.error) assert(runs.every((run) => run.at <= answer.at), `${id} was run after its error`);
        const refusal = told.findLast((m) => m.at < at && m.error?.code === -32003);
        if (refusal && !links.some(({ from }) => from > refusal.at && from <= at)) assert.equal(answer.at, at, `${id} waited, although there was no server`);
      }
      const greetedAt = told.find((m) => m.id === 1)!.at;
      for (const { got, how, pings, refused, wronged } of servers) {
        for (const [i, at] of refused.slice(1).entries()) assert(at - refused[i] >= Math.min(30_000, 1_000 * 2 ** i), `refusal ${i + 2} came at once`);
        assert(refused.length <= 11 + asked.length, 'it goes on asking although nobody calls');
        for (const silent of pings) assert(silent !== null && silent >= T.pingAfterMs && silent <= T.pingAfterMs + 5_000, `pinged after ${silent}ms`);
        assert(!wronged, 'a server that answers was ended');
        if (got.length === 0 || got[0].at <= greetedAt) continue;
        assert.equal(got[0].id, 1, 'a server did not hear the handshake first');
        if (how.handshake !== undefined) assert(got.every(({ id }) => id === 1), 'a server got calls before it took the handshake');
      }
      let quick = 0;
      for (const { from, to, ready } of links) {
        quick = to - from >= T.stableMs && (ready || from <= greetedAt) ? 0 : quick + 1;
        const pause = (connects.find((at) => at > to) ?? Infinity) - to;
        assert(quick < 2 || pause >= Math.min(30_000, 1_000 * 2 ** (quick - 1)), `on again after ${pause}ms, although ${quick} connections ended quickly`);
      }
    }, { runs: 150, timeout: 600_000 });

  it('passes nothing on before it hears the one right answer to its hello: every combination of what an answer can hold', async () => {
    const answers = [null, [], 'ok'].map((answer) => ({ text: JSON.stringify(answer), right: false }));
    for (const text of ['HTTP/1.1 400 Bad Request', '{"mb_relay":1']) answers.push({ text, right: false });
    for (const mb_relay of [1, 2, undefined]) for (const ok of [true, false, 'yes']) for (const version of ['1', '2', undefined]) {
      for (const pid of [1, 4_194_304, 0, -1, 1.5, '7', 2 ** 60, undefined]) {
        const right = mb_relay === 1 && ok === true && version === '1' && (pid === 1 || pid === 4_194_304);
        answers.push({ text: JSON.stringify({ mb_relay, ok, version, pid }), right });
      }
    }
    for (const { text, right } of answers) {
      const { ask, ended, relay } = setUp();
      let lines = 0;
      sockets.set(SOCKET, (socket) => onLines(socket as never, () => { if (++lines === 1) socket.write(`${text}\n`); }));
      ask(1, 'initialize');
      await pass(100);
      relay.stop();
      assert.deepEqual([lines, ended], right ? [2, []] : [1, [69]], text);
    }
  });

  // monotonicity-ok: somebody else who listens on the socket had a property of his own; he is one of the behaviours of the first one now
  it('has a server or says that there is none within its time: every way three starts can go', async () => {
    const ways: Behaviour[] = [{ up: 300 }, { up: 60_000 }, { up: 29_000, hangs: 0 }, { up: 0, hangs: 0 }, { up: 100, exit: 76 }, { up: 29_000, exit: 76 }];
    for (const first of ways) for (const second of ways) for (const third of ways) {
      const { ask, told, relay } = setUp((n) => [first, second][n] ?? third, 1);
      ask(1, 'initialize');
      await pass(answersWithinMs(T));
      relay.stop();
      assert.equal(told.length, 1, `no answer after ${answersWithinMs(T)}ms: ${JSON.stringify([first, second, third])}`);
    }
  }, 600_000);

  const CRASHES: Array<number | NodeJS.Signals> = ['SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGABRT', 'SIGTRAP', 'SIGFPE'];
  const KILLS: Array<number | NodeJS.Signals> = [0, 'SIGKILL', 'SIGTERM', 'SIGINT', 'SIGHUP'];
  // monotonicity-ok: eight ways a server can end had a case each; every exit code and signal is tried now
  it('whose servers do not come up ends within the time of one start with the code that says what can help, an old one only if something can', async () => {
    for (const exit of [...Array(256).keys(), ...CRASHES, ...KILLS]) for (const isOld of [false, true]) {
      if (exit === 76) continue; // there is a server, by another relay: it is waited for
      const { ended, servers, relay } = setUp((n) => (isOld && n === 0 ? { up: 50, dies: 60_000 } : { up: 50, exit }));
      await pass(T.startWaitMs + (isOld ? 60_000 : 0));
      relay.stop();
      let code = 69;
      if (exit === 70 || exit === 78 || CRASHES.includes(exit)) code = 70;
      if (exit === 77) code = 77;
      const goesOn = isOld && code === 69;
      assert.deepEqual(ended, goesOn ? [] : [code], `${exit}, old: ${isOld}`);
      if (!goesOn) assert.equal(servers.length - Number(isOld), KILLS.includes(exit) ? 3 : 1, `servers that ended with ${exit}`);
      const said = vi.mocked(console.error).mock.calls.join('\n');
      if (exit !== 78) assert(said.includes(typeof exit === 'number' ? `(code ${exit})` : `(${exit})`), `nobody says ${exit}`);
    }
  }, 600_000);

  it.each([[78, '/other/node'], ...KILLS.map((how) => [how, process.execPath] as const)] as const)(
    'starts another server after one that ended with %s while it started, under a node that fits', async (exit, node) => {
      outside.otherNode = '/other/node';
      const { ask, told, programs } = setUp((n) => (n === 0 ? { up: 50, exit } : undefined));
      ask(1, 'initialize');
      await pass(2_000);
      expect([programs, told.length]).toEqual([[process.execPath, node], 1]);
    });

  it('waits for the relay that is starting a server, but not for one that has the lock for too long', async () => {
    const { servers, start } = setUp();
    outside.lock = () => ({ acquired: false, holder: { pid: 7, text: '7', ageMs: Date.now() - start } });
    await pass(44_000);
    expect(servers).toHaveLength(0);
    await pass(3_000);
    expect(servers).toHaveLength(1);
  });

  it('ends a server that answers nothing when its pid file and its command line say that it is one, and signals nothing else', async () => {
    const own = `node ${MODE.serverEntry} --mb-shared=${IDENTITY.slice(0, 8)}`;
    const strangers = ['', 'vi shared-server.js', `node ${MODE.serverEntry} --mb-shared=bbbbbbbb`, `node other.js --mb-shared=${IDENTITY.slice(0, 8)}`];
    const ways = [['4242', own], ...strangers.map((command) => ['4242', command]), ...['', '1', '-4242', 'x'].map((text) => [text, own])];
    for (const [text, command] of ways) {
      const { ask, told, relay } = setUp();
      ask(1, 'initialize');
      fs.writeFileSync(sharedPidPath(SOCKET), text);
      for (const pid of [-4242, 0, 1, 4242]) outside.running.set(pid, command);
      sockets.set(SOCKET, () => {});
      await pass(60_000);
      relay.stop();
      const signalled = new Set(vi.mocked(process.kill).mock.calls.map(([pid]) => pid));
      assert.deepEqual([...signalled], text === '4242' && command === own ? [4242] : [], `${text}: ${command}`);
      assert.deepEqual(told.map(({ error }) => error?.code), [-32003]);
    }
  });

  it('says what is wrong when there can be no lock', async () => {
    outside.lock = () => ({ acquired: false, problem: 'EACCES: permission denied' });
    const { ended } = setUp();
    await pass(100);
    expect(ended).toEqual([69]);
    expect(vi.mocked(console.error).mock.calls.join('\n')).toContain('the index dir cannot be written: EACCES');
  });

  it.each([['other code', 'b'.repeat(64), 77], ['half an update', null, 1]])(
    'never talks to the server of other code: when there is %s on disk it ends with a code of its own', async (_, identity, code) => {
      const { servers, ended, ask, told } = setUp(() => ({ up: 100, dies: 60_000 }));
      ask(1, 'initialize');
      await pass(30_000);
      outside.identity = identity;
      ask(2);
      await pass(60_000);
      expect([told.map((m) => m.id), servers.length, ended]).toEqual([[1, 2], 1, [code]]);
    });
});

describe('the shared server', () => {
  const OWN = { identity: IDENTITY, version: '1' };
  const HELLO = {
    mb_relay: 1, ...OWN, pid: 5, cwd: '/work' as string | null, env: { ANTHROPIC_MODEL: 'm' } as object,
    envMissing: [] as string[], locale: null as string | null,
  };
  const [IDLE, TICK, GRACE] = [10_000, 2_000, 1_000];
  /** An MCP server that says to every request whose session it is. */
  const echo = (ctx: SessionContext): Server => {
    let transport: any;
    const connected = async (t: any): Promise<void> => {
      transport = t;
      t.onmessage = ({ id }: any) => { if (id !== undefined) void t.send({ id, result: ctx.cwd }); };
    };
    return { connect: connected, close: async () => transport.close() } as unknown as Server;
  };

  async function serve(staleReason: () => string | null = () => null) {
    useClock();
    sockets.clear();
    const start = Date.now();
    const stopped: number[] = [];
    const released: number[] = [];
    await startSharedServer({
      ...OWN, socketPath: SOCKET, idleMs: IDLE, tickMs: TICK, retireGraceMs: GRACE, staleReason, createServer: echo, log: () => {},
      releaseName: () => { released.push(Date.now() - start); }, onStop: () => { stopped.push(Date.now() - start); },
    });
    return { stopped, released, start };
  }
  /** A connection that says these things, and what comes back on it. */
  const dial = (...says: unknown[]) => {
    const socket = connect(SOCKET);
    const lines: any[] = [];
    socket.on('error', () => {});
    onLines(socket as never, (line) => lines.push(JSON.parse(line)));
    const say = (value: unknown): void => { socket.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`); };
    says.forEach(say);
    return { socket, lines, say };
  };

  it('takes a hello only when all of it is right, and knows from it alone which session it is: every part, wrong in every way', () => {
    const rights = [HELLO, { ...HELLO, cwd: null, env: {}, envMissing: ['CLAUDE_CONFIG_DIR'], locale: 'ko-KR' }];
    for (const hello of rights) {
      const { cwd, env, envMissing, locale } = hello;
      expect(readHello(JSON.stringify(hello), OWN)).toEqual({ ctx: { cwd, childEnv: env, childEnvMissing: envMissing, locale: locale ?? undefined } });
    }
    const wrongs: Array<[string, string, unknown[]]> = [
      ['bad-hello', 'mb_relay', [2, '1', undefined]], ['bad-hello', 'identity', [7, undefined]], ['bad-hello', 'version', [1, undefined]],
      ['identity-mismatch', 'identity', ['b'.repeat(64), '']], ['identity-mismatch', 'version', ['2', '']],
      ['bad-cwd', 'cwd', ['relative', '', '/x\0y', `/${'x'.repeat(5_000)}`, 7, undefined]], ['bad-env', 'locale', ['POSIX', '', 'x'.repeat(70), 7, undefined]],
      ['bad-env', 'env', [{ HOME: '/h' }, { MEMORY_BANK_DB_PATH: '/x' }, { GITHUB_TOKEN: 't' }, { LANG: 7 }, { LANG: 'a\0' }, [], null, undefined]],
      ['bad-env', 'envMissing', [['ANTHROPIC_MODEL'], ['HOME'], ['LANG', 'LANG'], [7], {}, undefined]],
    ];
    for (const [error, part, values] of wrongs) for (const value of values) {
      expect(readHello(JSON.stringify({ ...HELLO, [part]: value }), OWN), `${part}: ${value}`).toEqual({ error });
    }
    for (const line of ['', 'hello', 'null', '7']) expect(readHello(line, OWN)).toEqual({ error: 'bad-hello' });
  });

  forAll('ends when it had no session for the time, soon when its code changed or its name is gone, and never under a session',
    [fc.array(fc.tuple(upTo(60_000), upTo(30_000)), { maxLength: 6 }), fc.option(upTo(60_000)), fc.option(upTo(60_000))], async (visits, changedAt, lostAt) => {
      const now = (): number => Date.now() - start;
      const { start, stopped, released } = await serve(() => (changedAt !== null && now() > changedAt ? 'other code' : null));
      const successor = (): void => {};
      if (lostAt !== null) setTimeout(() => { if (stopped.length === 0) sockets.set(SOCKET, successor); }, lostAt);
      const served: Array<{ from: number; to: number }> = [];
      for (const [at, stays] of visits) {
        setTimeout(() => {
          const { socket, lines } = dial(HELLO);
          setTimeout(() => { if (lines.length > 0) served.push({ from: at, to: at + stays }); });
          setTimeout(() => socket.destroy(), stays + 1);
        }, at);
      }
      await pass(150_000);
      // It is told at a look at its own code or name; from then on it waits only for a session between two connections.
      const told = Math.min(...[changedAt, lostAt].map((at) => (at === null ? Infinity : (Math.floor(at / TICK) + 1) * TICK)));
      const quietSince = Math.max(0, ...served.map(({ to }) => to));
      const due = quietSince + IDLE < told ? quietSince + IDLE : Math.max(quietSince, told) + GRACE;
      assert.equal(stopped.length, 1);
      assert(Math.abs(stopped[0] - due) <= 5, `ended after ${stopped[0]}ms instead of ${due}ms`);
      assert(released[0] <= stopped[0], 'it kept the name');
      if (lostAt !== null && lostAt < stopped[0] - 5) assert.equal(sockets.get(SOCKET), successor, 'it took the name from its successor');
      else assert(!sockets.has(SOCKET), 'it left its socket behind');
    }, { runs: 150, timeout: 600_000 });

  const anyLine = fc.record({
    jsonrpc: fc.constantFrom('2.0', '2.0', '2.0', '1.0', undefined), id: fc.constantFrom(1, 2, 'x', 2.5, null, undefined),
    method: fc.constantFrom('tools/call', 'tools/call', 7, undefined), params: fc.constantFrom({}, undefined, 'text', [1]),
  });
  forAll('answers every line of a session that has an id, for that session, and none of one it refused',
    [fc.array(fc.tuple(fc.constantFrom('/a', '/b', 'refused'), fc.array(anyLine, { maxLength: 6 })), { minLength: 1, maxLength: 6 })], async (visits) => {
      await serve();
      const sessions = visits.map(([cwd, lines]) => dial({ ...HELLO, cwd }, 'not json', ...lines, { mb_relay: 1, ping: 7 }));
      await pass(1);
      for (const [i, [cwd, lines]] of visits.entries()) {
        const asked = lines.filter(({ id }) => typeof id === 'string' || typeof id === 'number');
        const answers = asked.map(({ jsonrpc, id, method, params }) => {
          const valid = jsonrpc === '2.0' && id !== 2.5 && method === 'tools/call' && !['text', [1]].some((other) => String(other) === String(params));
          return valid ? { id, result: cwd } : { jsonrpc: '2.0', id, error: { code: -32600, message: 'not a valid request' } };
        });
        const taken = [{ mb_relay: 1, ok: true, pid: process.pid, version: '1' }, ...answers, { mb_relay: 1, pong: 7 }];
        expect(sessions[i].lines).toEqual(cwd === 'refused' ? [{ mb_relay: 1, ok: false, error: 'bad-cwd' }] : taken);
        expect(sessions[i].socket.destroyed).toBe(cwd === 'refused');
      }
    });

  it('gives up a connection that says nothing, or never ends its line, and goes on serving the others', async () => {
    await serve();
    const [good, silent, endless] = [dial(HELLO), dial(), dial('x'.repeat(16 * 1024 * 1024 + 1))];
    await pass(9_000);
    expect([endless.socket.destroyed, silent.socket.destroyed]).toEqual([true, false]);
    await pass(1_500);
    good.say({ jsonrpc: '2.0', id: 1, method: 'x' });
    await pass(1);
    expect([silent.socket.destroyed, good.socket.destroyed, good.lines.length]).toEqual([true, false, 2]);
  });
});

describe('what a session tells a server, and what it does not', () => {
  /** What the program of the Agent SDK (0.3.332) reads of the account of a cloud provider. */
  const CLOUD = `AZURE_CLIENT_ID AZURE_CLIENT_SECRET AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE AZURE_AUTHORITY_HOST AZURE_CLIENT_CERTIFICATE_PATH
    AZURE_CONFIG_DIR AZURE_USERNAME AZURE_PASSWORD AZURE_POD_IDENTITY_AUTHORITY_HOST AZURE_TOKEN_CREDENTIALS IDENTITY_ENDPOINT IDENTITY_HEADER
    IDENTITY_SERVER_THUMBPRINT IMDS_ENDPOINT MSI_ENDPOINT MSI_SECRET CLOUDSDK_CONFIG CLOUDSDK_AUTH_ACCESS_TOKEN CLOUDSDK_CORE_PROJECT GCLOUD_PROJECT
    GCE_METADATA_HOST GCE_METADATA_IP METADATA_SERVER_DETECTION GOOGLE_APPLICATION_CREDENTIALS GOOGLE_CLOUD_PROJECT CLOUD_ML_REGION VERTEX_REGION_CLAUDE
    AWS_ACCESS_KEY_ID AWS_SESSION_TOKEN AWS_PROFILE AWS_REGION AWS_BEARER_TOKEN_BEDROCK ANTHROPIC_FOUNDRY_API_KEY NODE_TLS_REJECT_UNAUTHORIZED`.split(/\s+/);
  const NAMES = {
    identity: ['HOME', 'MEMORY_BANK_DB_PATH', 'MEMORY_BANK_FACT_MODEL', 'XDG_CONFIG_HOME', 'TEST_ARCHIVE_DIR', 'HTTPS_PROXY', 'TZ'],
    passthrough: ['PATH', 'USER', 'SHELL'],
    child: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'LANG', 'LC_ALL', ...CLOUD],
    null: ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PROJECT_DIR', 'MEMORY_BANK_RELAY_DEBUG', 'GITHUB_TOKEN'],
  };
  const isPath = (name: string): boolean => /(_DIR|_FILE|_PATH|_HOME|_CONFIG|_CREDENTIALS)$/.test(name) && name !== 'AZURE_TOKEN_CREDENTIALS';
  type Env = Record<string, string>;
  const anyValue = fc.oneof(fc.constantFrom('', '/abs', 'rel/ative', '../up', '한글\n', 'v1', 'v2'), fc.string());
  const anyEnv: fc.Arbitrary<Env> = fc.dictionary(fc.oneof(...Object.values(NAMES).map((names) => fc.constantFrom(...names))), anyValue, { maxKeys: 12 });
  /** The variables of a kind, a relative path as one from the folder of the session. */
  const only = (kind: keyof typeof NAMES, env: Env): Env => Object.fromEntries(NAMES[kind].filter((name) => name in env)
    .map((name) => [name, isPath(name) && /^[^/]/.test(env[name]) ? path.resolve('/w', env[name]) : env[name]]));
  /** A path and another setting of each kind, each absent, empty, relative and absolute. */
  const small = everyOf(Object.fromEntries(['HOME', 'TZ', 'PATH', 'CLAUDE_CONFIG_DIR', 'LANG', 'GITHUB_TOKEN'].map((name) => [name, [undefined, '', 'rel/ative', '/abs']])))
    .map((env): [Env, Env] => [JSON.parse(JSON.stringify(env)), {}]);
  const identityOf = (env: Env): string => sharedServerIdentity({ version: '1', fingerprint: 'f', serverEnv: serverEnvFor(env, '/w')! });

  forAll('sessions share a server when its settings are equal, and only then; it works them out from what it is started with, and that is all it has',
    [anyEnv, anyEnv], (one, two) => {
      for (const [kind, names] of Object.entries(NAMES)) expect(names.map((name) => String(serverEnvKind(name)))).toEqual(names.map(() => kind));
      expect(identityOf(one) === identityOf(two)).toBe(JSON.stringify(only('identity', one)) === JSON.stringify(only('identity', two)));
      expect(identityOf({ ...one, ...only('child', two), ...only('null', two), ...only('passthrough', two) })).toBe(identityOf(one));
      const started = spawnEnvFor(one, serverEnvFor(one, '/w')!);
      expect(started).toEqual({ ...only('identity', one), ...only('passthrough', one) });
      expect(serverEnvFor(started, null)).toEqual(serverEnvFor(one, '/w'));
    }, { runs: 500, examples: small });

  const anyDist = fc.dictionary(fc.constantFrom('a.js', 'b.js', 'a.d.ts', 'notes'), fc.constantFrom('', 'x', '\0', '\0b.js\0', 'x\0b.js\0'));
  forAll('code is the same when every compiled file is, and only then, also when it is changed in its place and its time put back; what is the same is not read again', [anyDist, anyDist], (one, two) => {
    const folder = tempDir('dist');
    const changedAt = (file: string): bigint | undefined => fs.statSync(file, { bigint: true, throwIfNoEntry: false })?.ctimeNs;
    const [first, second] = [one, two].map((files) => {
      for (const name of fs.readdirSync(folder)) if (!(name in files)) fs.rmSync(path.join(folder, name));
      for (const [name, text] of Object.entries(files)) {
        const file = path.join(folder, name);
        const before = changedAt(file);
        do fs.writeFileSync(file, text); while (changedAt(file) === before); // a clock can be slow
        fs.utimesSync(file, 1, 1);
      }
      const print = distFingerprint(folder);
      const reads = vi.spyOn(fs, 'readFileSync');
      expect([distFingerprint(folder), reads.mock.calls]).toEqual([print, []]);
      reads.mockRestore();
      return { print, code: Object.entries(files).filter(([name]) => name.endsWith('.js')).sort() };
    });
    expect(first.print === second.print).toBe(JSON.stringify(first.code) === JSON.stringify(second.code));
  }, { runs: 300 });

  const many = upTo(700).map((n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`AWS_${'X'.repeat(i)}`, 'v'.repeat(i)])));
  forAll('every setting of the LLM child is passed on or named, however many there are, and then no call is made with the rest',
    [fc.oneof(anyEnv, many), fc.constantFrom('/w', null)], (env, cwd) => {
      const { env: passed, dropped } = childEnvFor(env, cwd);
      const names = Object.keys(env).filter((name) => serverEnvKind(name) === 'child');
      expect([...Object.keys(passed), ...dropped].sort()).toEqual(names.sort());
      const hello = { mb_relay: 1, identity: 'i', version: '1', cwd, env: passed, envMissing: dropped, locale: null };
      expect(readHello(JSON.stringify(hello), { identity: 'i', version: '1' })).toHaveProperty('ctx');
      for (const [name, value] of Object.entries(passed)) expect(value).toBe(only('child', env)[name] ?? env[name]);
      const call = () => sessionLlmEnv({ cwd, childEnv: passed, childEnvMissing: dropped });
      if (dropped.length === 0) expect(call()).toEqual(passed);
      else expect(call).toThrow(dropped.join(', '));
    }, { runs: 300 });
});
