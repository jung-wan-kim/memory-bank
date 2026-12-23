import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import assert from 'node:assert';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { getLoadablePath } from 'sqlite-vec';
import { afterEnd, Supervisor } from '../src/supervisor.js';
import { LastingSession, LineSplitter, onLines } from '../src/wrapper-core.js';
import { pass, settled, useClock } from './kit/clock.js';
import { everyList, forAll } from './kit/property.js';
import { endAll, Session } from './kit/sessions.js';
import { putFile, REPO, tempDir } from './kit/world.js';

describe('lines', () => {
  it('arrive whole however their bytes are cut, up to one that is too long: every text of up to four signs', async () => {
    for (const text of everyList(['a', '한', '\n'], 4).map((signs) => signs.join(''))) {
      const bytes = Buffer.from(text);
      const lines = text.split('\n');
      const long = lines.findIndex((line) => line.length > 2);
      const whole = lines.slice(0, long < 0 ? -1 : long).filter((line) => line !== '');
      const ways = Array.from({ length: 2 ** Math.max(0, bytes.length - 1) }, (_, cuts) => {
        const stream = new PassThrough();
        const got: string[] = [];
        onLines(stream, (line) => got.push(line), 2);
        const ends = [...bytes.keys()].filter((i) => i > 0 && cuts & (1 << (i - 1)));
        for (const [i, end] of [...ends, bytes.length].entries()) stream.write(bytes.subarray(ends[i - 1] ?? 0, end));
        return { got, stream };
      });
      await settled();
      for (const { got, stream } of ways) assert.deepEqual([got, stream.destroyed], [whole, long >= 0]);
    }
  });

  forAll('are searched once for their end, however many chunks a long one comes in', [fc.array(fc.nat(99), { maxLength: 400, size: 'max' })], (lengths) => {
    const split = vi.spyOn(String.prototype, 'split');
    const splitter = new LineSplitter();
    for (const length of lengths) splitter.push('x'.repeat(length));
    const searched = split.mock.contexts.reduce((sum: number, text) => sum + String(text).length, 0);
    split.mockRestore();
    const whole = lengths.reduce((sum, length) => sum + length, 0);
    expect(splitter.push('\n').join()).toBe('x'.repeat(whole));
    assert(searched >= whole && searched <= 2 * whole, `${searched} for ${whole}`);
  }, { runs: 100, examples: [[Array(4_096).fill(64)]] });
});

/** What can happen between a client, the session and its servers. */
const EVENTS = [
  'initialize', 'initialized', 'ask 2', 'ask 3', 'cancel 2', 'connect', 'lose', 'none', 'answer 1', 'answer 2', 'answer 3', 'refuse 1',
] as const;
type Event = typeof EVENTS[number];
const READY = { protocolVersion: '1', capabilities: {}, serverInfo: { name: 'memory-bank', version: '1' } };
const SAYS: Partial<Record<Event, object>> = {
  initialize: { id: 1, method: 'initialize' }, initialized: { method: 'notifications/initialized' },
  'ask 2': { id: 2, method: 'tools/call' }, 'ask 3': { id: 3, method: 'tools/call' },
  'cancel 2': { method: 'notifications/cancelled', params: { requestId: 2 } },
};

class World {
  /** What the client was told, and what each server was given. */
  readonly told: Array<{ id: number; error?: unknown }> = [];
  readonly servers: Array<{ given: string[]; answered: Set<number>; replay: boolean; next?: string }> = [];
  readonly happened: Event[] = [];
  up = false;
  readonly session = new LastingSession((line) => { this.told.push(JSON.parse(line)); });
  /** `gentle`: a server that does not take the handshake again is left (the wrapper), else the connection ends (the relay). */
  constructor(readonly gentle: boolean, events: Event[]) {
    for (const event of events) this.happen(event);
  }

  get server() { return this.servers.at(-1)!; }
  timesTold(id: number): number { return this.told.filter((m) => m.id === id).length; }
  timesGiven(id: number): number { return this.servers.filter((s) => s.given.includes(`${id}`)).length; }
  owes(id: number): boolean { return this.up && this.server.given.includes(`${id}`) && !this.server.answered.has(id); }

  can(event: Event): boolean {
    const [what, id] = event.split(' ');
    if (event === 'lose') return this.up;
    if (event === 'connect') return !this.up && this.servers.length < 3;
    if (event === 'none') return this.can('connect') && this.happened.at(-1) !== 'none';
    if (what === 'answer') return this.owes(Number(id));
    if (what === 'refuse') return this.owes(1) && this.session.replaying;
    if (this.happened.includes(event)) return false;
    if (event === 'initialized') return this.timesTold(1) === 1;
    if (event === 'cancel 2') return this.happened.includes('ask 2') && this.timesTold(2) === 0;
    return event === 'initialize' || this.happened.includes('initialize');
  }

  happen(event: Event): void {
    this.happened.push(event);
    const [what, id] = event.split(' ');
    if (SAYS[event]) this.session.fromClient(JSON.stringify(SAYS[event]));
    else if (event === 'none') this.session.unavailable('why');
    else if (event === 'lose') this.lose();
    else if (event === 'connect') this.connect();
    else {
      this.server.answered.add(Number(id));
      const taken = what === 'answer' || this.gentle;
      if (this.session.replaying && this.happened.includes('initialized') && taken) this.server.next = 'initialized';
      const answer = what === 'refuse' ? { error: {} } : { result: id === '1' ? READY : {} };
      if (this.session.fromServer(JSON.stringify({ id: Number(id), ...answer }))) return;
      if (this.gentle) this.session.goOn();
      else this.lose();
    }
  }

  private connect(): void {
    const given: string[] = [];
    this.servers.push({ given, answered: new Set(), replay: this.session.greeted });
    this.up = true;
    this.session.connected((line) => {
      const { id, method } = JSON.parse(line);
      given.push(`${id ?? method.split('/')[1]}`);
    });
  }

  private lose(): void {
    this.up = false;
    this.session.lost();
  }

  /** The requests that have no answer yet and that somebody waits for. */
  waiting(): number[] {
    const asked = [1, 2, 3].filter((id) => this.happened.includes(id === 1 ? 'initialize' : `ask ${id}` as Event));
    return asked.filter((id) => this.timesTold(id) === 0 && !(id === 2 && this.happened.includes('cancel 2')));
  }

  check(): void {
    for (const id of [1, 2, 3]) assert(this.timesTold(id) <= 1, `${id} was answered twice`);
    for (const id of [2, 3]) assert(this.timesGiven(id) <= 1, `two servers got ${id}`);
    for (const { given, answered, replay, next } of this.servers) {
      assert(given.indexOf('initialized') === given.lastIndexOf('initialized'), 'one server was told twice that the client is ready');
      if (!replay) continue;
      assert(given[0] === '1' && (answered.has(1) || given.length === 1), 'something went out before the handshake was answered');
      assert(!next || given[1] === next, 'the handshake was not finished before the rest');
    }
    if (this.waiting().length > 0) assert(!this.session.idle(), 'idle while a request waits');
    else if (this.up && !this.session.replaying) assert(this.session.idle(), 'not idle although nobody waits');
  }

  key(): string {
    const { toClient: _, send, ...state } = this.session as unknown as Record<string, unknown>;
    const flat = JSON.stringify(state, (name, value) => (name === 'quietSince' ? undefined : value instanceof Set ? [...value] : value));
    const { given, answered, next } = this.server ?? {};
    const servers = [this.servers.length, given, [...answered ?? []], next, this.timesGiven(2), this.timesGiven(3)];
    return JSON.stringify([flat, send !== null, this.up, this.told.map((m) => [m.id, 'error' in m]), servers, [...new Set(this.happened)].sort()]);
  }
}

describe.each([['the wrapper', true], ['the relay', false]])('a session over servers that come and go, as %s keeps it', (_, gentle) => {
  /** The rest of the story, when nothing goes wrong any more. */
  const settle = (events: Event[], end: 'connect' | 'none'): World => {
    const world = new World(gentle, events);
    if (!world.up) world.happen(end);
    for (const event of ['answer 1', 'answer 2', 'answer 3', 'initialized', 'answer 2', 'answer 3'] as const) if (world.can(event)) world.happen(event);
    return world;
  };

  it('every order of events: one answer to each request, no request twice, the handshake first and once', async () => {
    const seen = new Set<string>();
    const queue: Event[][] = [[]];
    for (let events; (events = queue.pop());) {
      const world = new World(gentle, events);
      const key = world.key();
      if (seen.has(key)) continue;
      if (seen.add(key).size % 1_000 === 0) await settled();
      try {
        world.check();
        for (const end of ['connect', 'none'] as const) {
          const later = settle(events, end);
          later.check();
          assert.deepEqual([later.waiting(), later.session.idle()], [[], true]);
        }
      } catch (error) {
        throw new Error(`${(error as Error).message}\n  after: ${events.join(', ')}`);
      }
      for (const event of EVENTS) if (world.can(event)) queue.push([...events, event]);
    }
    expect(seen.size).toBeGreaterThan(1_000);
  }, 600_000);
});

/** How a child does, on the clock of the test. */
interface Behaviour {
  /** How long it takes to answer a line, and to end when it is asked to; null: for ever. */
  answersIn: number | null;
  obeysIn: number | null;
  /** How it ends by itself, and whether it still answers what it was asked. */
  ends?: { after: number; code: number | null; signal: NodeJS.Signals | null; answers?: boolean };
}
class Child extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  /** The ids of what it was given, and what it has not answered yet. */
  readonly got: number[] = [];
  private readonly owed = new Map<number, string>();
  readonly from = Date.now();
  to = Infinity;
  constructor(readonly how: Behaviour, readonly version: string) {
    super();
    onLines(this.stdin, (line) => {
      const { id, method } = JSON.parse(line);
      this.got.push(id);
      this.owed.set(id, `${JSON.stringify({ id, result: method === 'initialize' ? READY : {} })}\n`);
      if (how.answersIn !== null) setTimeout(() => this.answer(id), how.answersIn);
    });
    if (how.ends) setTimeout(() => this.end(how.ends!.code, how.ends!.signal), how.ends.after);
  }
  kill(signal: NodeJS.Signals): void {
    if (signal === 'SIGKILL') this.end(null, signal);
    else if (this.how.obeysIn !== null) setTimeout(() => this.end(0, null), this.how.obeysIn);
  }
  private answer(id: number): void {
    if (this.to === Infinity && this.owed.has(id)) this.stdout.write(this.owed.get(id)!);
    this.owed.delete(id);
  }
  private end(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.to < Infinity) return;
    this.emit('exit', code, signal);
    if (this.how.ends?.answers) for (const id of this.owed.keys()) this.answer(id); // what it wrote is read after the news of its end
    this.to = Date.now();
    this.stdout.once('close', () => this.emit('close', code, signal));
    this.stdout.end();
  }
}

/** A supervisor with its session, its children and its client. The n-th child does as `behave(n)` says; one that ends with nothing never starts. */
function supervise(behave: (n: number) => Behaviour) {
  useClock();
  const told: Array<{ id: number; at: number; error?: object }> = [];
  const children: Child[] = [];
  const disk = { version: '1' };
  let exit: { code: number; at: number } | null = null;
  const session = new LastingSession((line) => { told.push({ ...JSON.parse(line), at: Date.now() }); });
  const supervisor = new Supervisor(session, {
    versionOnDisk: () => disk.version,
    join: () => null,
    spawnServer: () => {
      const child = new Child(behave(children.length), disk.version);
      children.push(child);
      if (child.how.ends?.code !== null || child.how.ends.signal !== null) return child as unknown as ChildProcess;
      child.to = child.from;
      throw new Error('EMFILE');
    },
    npm: () => new Promise((resolve) => { setTimeout(resolve, 60_000); }),
    exit: (code) => { exit ??= { code, at: Date.now() }; },
    say: () => {},
    replayWithinMs: 20_000,
  });
  supervisor.start();
  const ask = (id: number, method = 'tools/call'): void => session.fromClient(JSON.stringify({ id, method }));
  ask(1, 'initialize');
  return { told, children, disk, session, supervisor, ask, exited: () => exit };
}

describe('the wrapper keeps a server behind the session', () => {
  afterEach(() => { delete process.env.MEMORY_BANK_RELAY_YOUNG_MS; });

  const WORKS: Behaviour = { answersIn: 10, obeysIn: 10 };
  const upTo = (max: number): fc.Arbitrary<number> => fc.integer({ min: 0, max });
  const anyEnd = (max: number) => fc.record({
    after: fc.oneof(upTo(9_000), upTo(max)), answers: fc.boolean(),
    code: fc.constantFrom(null, 0, 1, 69, 70, 77), signal: fc.constantFrom<NodeJS.Signals | null>(null, 'SIGKILL', 'SIGSEGV'),
  });
  const anyBehaviour: fc.Arbitrary<Behaviour> = fc.record({
    answersIn: fc.option(upTo(5_000)), obeysIn: fc.option(upTo(5_000)), ends: fc.option(anyEnd(30_000), { nil: undefined }),
  });

  forAll('whatever children do, each request is answered once and given to one child at most, in order, and an update comes in',
    [fc.array(anyBehaviour, { maxLength: 6 }), fc.array(upTo(20_000), { maxLength: 6 }), fc.option(upTo(40_000))], async (behaviours, pauses, updateAt) => {
      const { told, ask, disk, session, supervisor, exited, children } = supervise((n) => behaviours[n] ?? WORKS);
      const poll = setInterval(() => supervisor.changeToUpdate(), 45_000);
      if (updateAt !== null) setTimeout(() => { disk.version = '2'; }, updateAt);
      for (const [i, pause] of pauses.entries()) {
        await pass(pause);
        ask(i + 2);
      }
      await pass(600_000);
      clearInterval(poll);
      assert(!session.replaying, 'a child that does not answer the handshake is waited for');
      const last = children.at(-1)!;
      const hangs = last.to === Infinity && last.how.answersIn === null; // a child of an older version, without a relay, may do that
      for (const id of [1, ...pauses.map((_, i) => i + 2)]) {
        const answers = told.filter((m) => m.id === id);
        assert(answers.length === 1 || (hangs && answers.length === 0), `${answers.length} answers to ${id}`);
        const [asked, ...others] = children.filter((c) => c.got.includes(id));
        assert(id === 1 || others.length === 0, `two children got ${id}`);
        if (id > 1 && asked?.how.ends?.answers) assert(!answers[0].error, `what a child wrote about ${id} was lost`);
      }
      for (const { got } of children) assert.deepEqual(got, [...new Set(got)].sort());
      const left = exited();
      if (left) assert(told.find((m) => m.id === 1)!.error && left.code > 0, 'a session that has its handshake was left, or one without it as if all was well');
      else if (updateAt !== null && !hangs) assert.equal(last.version, '2');
    }, { runs: 300, timeout: 600_000, examples: [[[{ answersIn: 10, obeysIn: null }], [50_000], 100]] });

  forAll('it ends within six seconds of its session, with its code, whatever the child does', [anyBehaviour, upTo(9_000)], async (behaviour, after) => {
    const { supervisor, exited } = supervise(() => ({ ...behaviour, ends: undefined }));
    await pass(after);
    const at = Date.now();
    supervisor.leave(143);
    await pass(10_000);
    expect(exited()!.code).toBe(143);
    expect(exited()!.at - at).toBeLessThan(6_000);
  }, { runs: 200, timeout: 600_000 });

  forAll('servers may end any number of times: a call waits eight seconds for the next one at most, and after a good run there is one at once',
    [fc.array(fc.tuple(anyEnd(86_400_000), upTo(60_000)), { minLength: 1, maxLength: 14 })], async (lives) => {
      const { children, exited, told, ask } = supervise((n) => ({ ...WORKS, ends: n === 0 ? { after: 20, code: 1, signal: null } : lives[n - 1]?.[0] }));
      await pass(1_000);
      const asked: Array<[id: number, at: number]> = [];
      for (const [i, [{ after }, pause]] of lives.entries()) {
        await pass(after + pause);
        asked.push([i + 2, Date.now()]);
        ask(i + 2);
        await pass(100_000);
      }
      for (const id of [100, 101]) { // the first one may be told that there was no server until now
        ask(id);
        await pass(40_000);
      }
      assert(!told.at(-1)!.error, 'it does not find a server again');
      assert.deepEqual([exited(), children.length], [null, lives.length + 2]);
      for (const [id, at] of asked) assert(told.find((m) => m.id === id)!.at - at < 8_100, `call ${id} waited`);
      for (const [i, [{ after, code, signal }]] of lives.entries()) {
        const cannotRun = code === 69 || code === 70 || signal === 'SIGSEGV' || (code === null && signal === null);
        if (after >= 10_000 && !cannotRun) assert.equal(children[i + 2].from, children[i + 1].to, 'the next one did not come at once');
      }
    }, { runs: 100, timeout: 600_000 });

  it('npm runs for an install that cannot run and for nothing else, install and rebuild once each: every way a child can end', () => {
    const signals = (names: NodeJS.Signals[], broken: boolean) => names.map((signal) => ({ code: null, signal, broken }));
    const ends = [
      ...Array.from({ length: 256 }, (_, code) => ({ code, signal: null, broken: code === 70 })),
      ...signals(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP', 'SIGPIPE'], false),
      ...signals(['SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGABRT', 'SIGTRAP', 'SIGFPE'], true),
    ];
    for (const { broken, ...end } of ends) for (const repairs of [0, 1, 2]) for (const greeted of [true, false]) for (const failures of [1, 5, 6]) {
      let expected = 'start';
      if (broken || end.code === 69 || failures > 5) expected = greeted ? 'stay' : 'leave';
      if (broken && repairs < 2) expected = repairs === 0 ? 'install' : 'rebuild';
      assert.equal(afterEnd({ ...end, repairs, greeted, failures }), expected, JSON.stringify({ end, repairs, greeted, failures }));
    }
  });
});

describe('the wrapper as a process', () => {
  const PROGRAM = path.join(REPO, 'cli', 'mcp-server-wrapper.js');
  afterAll(endAll);

  /** A session whose plugin folder has this program for a server. */
  function session(root: string, server: string, env: NodeJS.ProcessEnv = {}): Session {
    putFile(path.join(root, 'package.json'), JSON.stringify({ version: '1.0.0', type: 'module' }));
    putFile(path.join(root, 'dist', 'mcp-server.js'), server);
    const own = { CLAUDE_PLUGIN_ROOT: root, MEMORY_BANK_WRAPPER_NO_NPM: '1', MEMORY_BANK_WRAPPER_POLL_MS: '100' };
    return new Session(PROGRAM, { ...process.env, ...own, ...env });
  }
  /** A server that says which version it is and returns what it is asked, after `first`. */
  const echo = (first = ''): string => `
    import fs from 'node:fs';
    import readline from 'node:readline';
    const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
    const say = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      if (method === 'initialize') return say(id, { protocolVersion: '1', capabilities: {}, serverInfo: { name: 'echo', version } });
      ${first}
      say(id, params);
    });`;

  // monotonicity-ok: the update after a cancelled call had a session of its own; the same session does both now
  it('passes on what a server wrote before it ended, outlives calls to one that is gone, and changes to an update although a call was cancelled', async () => {
    const root = tempDir('plugin');
    // One server ends when it has written more than a pipe holds. The next one answers when it has closed its input, and lives on for a while.
    const one = await session(root, echo(`if (params.never) return;
      if (params.last) say(id, "가".repeat(200_000));
      if (params.last || params.deaf) process.stdin.destroy();
      if (params.last) return;
      if (params.deaf) return setImmediate(() => { fs.closeSync(0); say(id, {}); setTimeout(() => {}, 1_000); });`)).begin();
    const times = Array.from({ length: 200 }, (_, i) => i / 2);
    const many = () => Promise.all(times.map((at) => new Promise((resolve) => { setTimeout(() => resolve(one.ask('tools/call')), at); })));
    const last = one.ask('tools/call', { last: true });
    await many();
    expect((await last).result).toBe('가'.repeat(200_000));
    expect((await one.ask('tools/call', { deaf: true })).result).toEqual({});
    await many();
    while ((await one.ask('tools/call')).error); // until the next server is there: an update that is on disk by then needs no change
    const never = one.messages.length + 1;
    void one.ask('tools/call', { never: true });
    one.send({ method: 'notifications/cancelled', params: { requestId: never } });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.0.1', type: 'module' }));
    await vi.waitFor(() => expect(one.err).toContain('live-swapping server 1.0.0 -> 1.0.1'), { timeout: 20_000 });
    expect((await one.ask('tools/call', { after: 'the update' })).result).toEqual({ after: 'the update' });
    expect(one.child.exitCode).toBeNull();
    const ids = Array.from({ length: never + 1 }, (_, i) => i + 1);
    expect(one.messages.map((m) => m.id).sort((a, b) => a - b)).toEqual(ids.filter((id) => id !== never));
  }, 600_000);

  /** Sessions of an install that is like this, with an npm that is like that, and what ran there. */
  function install(modules: string, npm: string, count = 1) {
    const [root, tools] = [tempDir('plugin'), tempDir('npm')];
    const log = path.join(root, 'ran');
    const put = `/bin/mkdir -p node_modules/dep
      echo 'export default 1' > node_modules/dep/index.js
      echo '{"name":"dep","type":"module","main":"index.js"}' > node_modules/dep/package.json`;
    const wait = npm === 'takes long' ? `n=0\n until [ -e go ] || [ $((n += 1)) -gt 600 ]; do /bin/sleep 0.1; done` : '/bin/sleep 0.5';
    const program = `#!/bin/sh\n echo "npm $1" >> "${log}"\n ${wait}\n ${npm === 'fails' ? 'echo "no network" >&2\n exit 1' : put}\n`;
    if (npm !== 'is missing') fs.writeFileSync(path.join(tools, 'npm'), program, { mode: 0o755 });
    if (modules !== 'absent') fs.mkdirSync(path.join(root, 'node_modules'));
    if (modules === 'complete') spawnSync('/bin/sh', ['-c', put], { cwd: root });
    const server = `import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(log)}, 'server\\n');
      await import('dep').catch(() => process.exit(70));${echo()}`;
    const env = { PATH: `${tools}:/bin:/usr/bin`, MEMORY_BANK_WRAPPER_NO_NPM: '0' };
    const ran = (): string[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
    const open = (): Session => session(root, server, env);
    return { root, ran, open, env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, ...env }, sessions: Array.from({ length: count }, open) };
  }

  it.each<[modules: string, npm: string, runs: string[], code: number | null]>([
    ['complete', 'works', ['server'], null], ['absent', 'works', ['npm install', 'server'], null],
    ['empty', 'works', ['server', 'npm install', 'server'], null], ['absent', 'fails', ['npm install'], 1], ['absent', 'is missing', [], 1],
    ['empty', 'fails', ['server', 'npm install', 'server', 'npm rebuild', 'server'], 70], ['empty', 'is missing', ['server', 'server', 'server'], 70],
  ])('with node_modules that are %s and an npm that %s runs %j, and serves or says why not', async (modules, npm, runs, code) => {
    const { root, ran, sessions: [one] } = install(modules, npm);
    const asked = [one.ask('initialize'), one.ask('tools/call', { a: 1 }), one.ask('tools/call', { a: 2 })];
    if (code !== null) expect((await one.ended).code).toBe(code);
    if (code === 1) expect(one.err).toContain(`Please run manually: cd "${root}" && npm install`);
    if (npm === 'fails') expect(fs.readFileSync(/log: (\S+npm\.log)/.exec(one.err)![1], 'utf8')).toContain('no network');
    if (code !== 1) expect((await Promise.all(asked))[0]).toMatchObject(code === null ? { result: { protocolVersion: '1' } } : { error: { code: -32003 } });
    expect(new Set(one.messages.map((m) => m.id)).size).toBe(one.messages.length);
    expect(ran()).toEqual(runs);
  }, 600_000);

  it('runs one npm at a time for all sessions, and ends by a signal with 128 and its number', async () => {
    const { ran, sessions } = install('absent', 'works', 2);
    const [one, two] = await Promise.all(sessions.map((s) => s.begin()));
    expect(ran().sort()).toEqual(['npm install', 'server', 'server']);
    one.child.kill('SIGTERM');
    two.child.kill('SIGINT');
    expect(await Promise.all([one.ended, two.ended])).toEqual([{ code: 143, signal: null }, { code: 130, signal: null }]);
  }, 600_000);

  // A host gives a server half a minute to answer and ends it then, and closing a terminal ends all that runs in it. An install takes longer than that.
  it.each<[signal: NodeJS.Signals, whom: string]>([
    ['SIGTERM', 'the session'], ['SIGKILL', 'the session'], ['SIGHUP', 'all in its terminal'], ['SIGKILL', 'all in its terminal'],
  ])('an install goes on when %s ends %s that began it: the next one waits for it, begins no other, and serves', async (signal, whom) => {
    const { root, ran, open, env } = install('absent', 'takes long', 0);
    putFile(path.join(root, 'package.json'), '{}');
    putFile(path.join(root, 'dist', 'mcp-server.js'), '');
    const first = spawn(process.execPath, [PROGRAM], { env, detached: true, stdio: ['pipe', 'ignore', 'ignore'] }); // a group of its own, as in a terminal
    const gone = new Promise((resolve) => { first.on('close', resolve); });
    await vi.waitFor(() => expect(ran()).toEqual(['npm install']), { timeout: 60_000 });
    process.kill(whom === 'the session' ? first.pid! : -first.pid!, signal);
    await gone;
    const next = open().begin();
    await new Promise((resolve) => { setTimeout(resolve, 1_500); }); // for one that would begin another
    fs.writeFileSync(path.join(root, 'go'), '');
    await next;
    expect(ran()).toEqual(['npm install', 'server']);
  }, 600_000);

  it('is what the plugin starts; what ships are programs for the node they are started with, and no lock file that says whose machine it was', () => {
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(REPO, file), 'utf8'));
    const { command, args } = read('.claude-plugin/plugin.json').mcpServers['memory-bank'];
    expect([command, args]).toEqual(['node', ['${CLAUDE_PLUGIN_ROOT}/cli/mcp-server-wrapper.js']]);
    const { bin, files } = read('package.json');
    for (const program of ['cli/mcp-server-wrapper.js', ...Object.values<string>(bin)]) {
      expect(files.some((f: string) => path.normalize(program).startsWith(f)), program).toBe(true);
      expect(fs.readFileSync(path.join(REPO, program), 'utf8').split('\n')[0], program).toBe('#!/usr/bin/env node');
    }
    const git = (...words: string[]): string => spawnSync('git', ['-C', REPO, ...words], { encoding: 'utf8' }).stdout;
    expect(git('check-ignore', 'package-lock.json')).toBe('package-lock.json\n');
    expect(git('ls-files', 'package-lock.json', 'npm-shrinkwrap.json')).toBe('');
    expect(fs.existsSync(getLoadablePath())).toBe(true);
  });
});
