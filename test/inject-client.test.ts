// monotonicity-ok: the cases that were here (notices, envelopes of Codex and of other events, names of clients) are inputs of
// readRequest in inject-core.test.ts; a client only passes them on
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';

/** What the fallback finds in the modules it uses. One that has not what is asked of it throws. */
const found = vi.hoisted((): Record<string, unknown> => ({}));
vi.mock('../src/inject-core.js', () => found);
vi.mock('../src/node-abi.js', () => found);
import { nativeSrcHash } from '../scripts/native-src-hash.mjs';
import { readHookInput } from '../src/hook-stdin.js';
import { computeHere } from '../src/inject-fallback.js';
import { appendLedger, loadLedger } from '../src/inject-ledger.js';
import { sessionKey } from '../src/inject-log.js';
import {
  ANSWER_WAIT_MS, HANDOVER_MS, HOOK_BUDGET_MS, LOG_MARGIN_MS, MIN_COMPUTE_MS, REQUEST_ENV, STDIN_WAIT_MS, WARMING_WAIT_MS, type HookInput,
} from '../src/inject-protocol.js';
import { indexDirOf } from '../src/paths.js';
import { ownVersion } from '../src/proc.js';
import { injectSocketPathIn, MAX_UNIX_SOCKET_PATH_BYTES } from '../src/version-guard.js';
import { again, daemonThat, deadSocket, pieces, program, runHook, says, shortConfig, type Act, type Heard } from './kit/daemon.js';
import { forAll } from './kit/property.js';
import { jsonLines, machine, REPO, tempDir } from './kit/world.js';

const QUESTION = 'Which decision holds for the deploy pipeline today?';
const ENVELOPE = JSON.stringify({ prompt: QUESTION, cwd: '/proj', session_id: 'session-1', transcript_path: '/t', hook_event_name: 'UserPromptSubmit' });
const HASH = fs.readFileSync(path.join(REPO, 'native/inject-client/SRC_HASH'), 'utf8').trim();
vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 }); // each test starts processes, and the machine may be busy
const NATIVE = path.join(REPO, 'native/inject-client/target/release/memory-bank-inject-client');
const cargo = ['cargo', `${process.env.HOME}/.cargo/bin/cargo`, '/opt/homebrew/bin/cargo'].find((name) => spawnSync(name, ['--version']).status === 0);
if (!cargo) console.log('cargo 없음 — 네이티브 클라이언트는 시험하지 않는다 (이 기기의 훅은 node 만 쓴다)');
const CLIENTS = cargo ? ['node', 'native'] : ['node'];
const read = (...file: string[]): string => (fs.existsSync(path.join(...file)) ? fs.readFileSync(path.join(...file), 'utf8') : '');

/** The shell scripts of a plugin whose native client has sources with this hash. */
function pluginWith(hash: string): string {
  const root = tempDir('plugin');
  for (const name of ['hooks', 'scripts/build-native-client.sh']) fs.cpSync(path.join(REPO, name), path.join(root, name), { recursive: true });
  fs.mkdirSync(path.join(root, 'native/inject-client'), { recursive: true });
  fs.writeFileSync(path.join(root, 'native/inject-client/SRC_HASH'), hash);
  return root;
}
/** This one, with a computation that needs no model and without the packages it depends on: a hook that loads one loads it for every prompt. */
const PLUGIN = pluginWith(HASH);
beforeAll(() => {
  for (const name of ['dist', 'package.json', 'scripts']) fs.cpSync(path.join(REPO, name), path.join(PLUGIN, name), { recursive: true });
  fs.writeFileSync(path.join(PLUGIN, 'dist/inject-core.js'), `import { appendInjectLog } from './inject-log.js';
    export async function computeInjectResult(prompt, project, via, sessionId, meta) {
      appendInjectLog({ status: 'injected', via, project, ...meta });
      return { context: \`computed: \${prompt}\`, ledgerKeys: ['f', 't:1'] };
    }`);
  if (!cargo) return;
  execFileSync(cargo, ['build', '--release', '--quiet', '--offline', '--manifest-path', path.join(REPO, 'native/inject-client/Cargo.toml')],
    { env: { ...process.env, MEMORY_BANK_INJECT_CLIENT_SRC_HASH: HASH } });
  fs.writeFileSync(`${NATIVE}.srchash`, HASH);
});

type How = Parameters<typeof runHook>[2] & { config?: ReturnType<typeof shortConfig>; budget?: number };
/** Runs the hook as the host does, with a daemon that does `act` when it has heard the request (null: none). */
async function hook(client: string, act: Act | null, { env = {}, config = shortConfig(), budget = HOOK_BUDGET_MS, ...how }: How = {}) {
  const heard: Heard = act ? await daemonThat(config.socket, act) : { requests: [], after: '' };
  const ran = await runHook('/bin/bash', [path.join(PLUGIN, 'hooks/inject-context.sh')], { input: ENVELOPE, ...how, env: {
    HOME: config.dir, MEMORY_BANK_CONFIG_DIR: config.dir, MEMORY_BANK_NATIVE_CLIENT: client === 'native' ? NATIVE : '/none',
    MEMORY_BANK_INJECT_HOOK_BUDGET_MS: String(budget), ...env,
  } });
  await heard.over;
  return { ...ran, ...heard, log: jsonLines(path.join(config.index, 'logs/inject-context.jsonl')),
    errors: read(config.index, 'logs/inject-context.err.log'), ledger: read(config.index, 'state/inject-ledger/session-1.json') };
}
const BLOCK = '📌 관련 과거 결정:\n- [decision] 배포는 프리뷰로 먼저 확인한다 (2026-03-01)\n';
const okay = (block: string): string => `ok ${Buffer.byteLength(block)}\n${block}`;

describe.each(CLIENTS)('the %s client', (client) => {
  const word = fc.string({ unit: 'grapheme', maxLength: 12 }).filter((text) => !text.includes('\0'));
  const settings = fc.record(Object.fromEntries(REQUEST_ENV.map((name) => [name, word])), { requiredKeys: [] }) as fc.Arbitrary<Record<string, string>>;
  const seen = new Set<string>();
  forAll('passes on what the hook got, byte for byte, with a new id',
    [fc.oneof(fc.uint8Array({ maxLength: 80 }), fc.string({ unit: 'binary' })).map((input) => Buffer.from(input as string)), settings], async (input, env) => {
      const cwd = fs.realpathSync(tempDir('"\\ é'));
      const { requests: [request, ...more] } = await hook(client, says('ok 0\n'), { input, env, cwd });
      expect(request).toEqual({ stdin: input.toString(), env: { ...env, MEMORY_BANK_CLIENT: env.MEMORY_BANK_CLIENT || 'claude-code' }, cwd,
        req_id: expect.stringMatching(/^[0-9a-f-]{8,40}$/), client_impl: client });
      expect([more, seen.has(request.req_id)]).toEqual([[], false]);
      seen.add(request.req_id);
    }, { runs: 12 });

  forAll('prints the block as it was sent, in whatever pieces, and says when it is out',
    [fc.string({ unit: 'grapheme', minLength: 1, maxLength: 50 }), fc.nat(2), fc.constantFrom('', 'more'), fc.array(fc.nat(200), { maxLength: 4 })],
    async (block, warmings, more, cuts) => {
      const left = pieces(`${'warming\n'.repeat(warmings)}${okay(block)}`, cuts);
      left.push(Buffer.concat([left.pop()!, Buffer.from(more)])); // in one piece with the end: the client may be gone after that
      const goOn = (conn: net.Socket): void => {
        const piece = left.shift();
        if (piece) conn.write(piece, () => setTimeout(goOn, 3, conn));
        else conn.end();
      };
      const config = shortConfig();
      if (more) fs.writeFileSync(path.join(config.index, 'logs'), 'not a folder'); // a log that cannot be written costs no block
      expect(await hook(client, goOn, { config })).toMatchObject({ out: `${block}\n`, err: '', status: 0, after: 'delivered\n', log: [], errors: '' });
    }, { runs: 12 });

  it('says nothing of a block that nobody took or that has nothing in it, and the session does not know one that was computed here', async () => {
    expect(await hook(client, says(okay(BLOCK)), { deaf: true })).toMatchObject({ after: '', log: [], status: 0 });
    expect(await hook(client, says('ok 0\n'))).toMatchObject({ out: '', after: '', log: [] });
    expect(await hook(client, null, { deaf: true })).toMatchObject({ ledger: '', log: [{ status: 'injected' }] });
  });

  it('asks on the name the daemon takes, up to the longest there can be, and when all are too long not on one cut short', async () => {
    const { dir } = shortConfig();
    const room = MAX_UNIX_SOCKET_PATH_BYTES - Buffer.byteLength(`${dir}//conversation-index/inject-daemon.sock`);
    for (const length of [room - `-${ownVersion()}`.length, room, room + 1]) {
      const config = shortConfig(path.join(dir, `${'é'.repeat(length / 2)}${'d'.repeat(length % 2)}`));
      const cutShort = path.join(config.index, 'inject-daemon.sock').slice(0, MAX_UNIX_SOCKET_PATH_BYTES);
      const { requests, log } = await hook(client, says('ok 0\n'), { config: { ...config, socket: config.socket ?? cutShort } });
      expect([requests.length, log.map(({ fallback_reason }) => fallback_reason)]).toEqual(length > room ? [0, ['socket-path-too-long']] : [1, []]);
    }
  });

  it('waits for a model that loads, but not for a stdin that nobody closes, and with less time not so long', async () => {
    const late: Act = (conn) => { conn.write('warming\n'); setTimeout(says(okay(BLOCK)), ANSWER_WAIT_MS + 1000, conn); };
    const ran = await Promise.all([hook(client, late), hook(client, says(okay(BLOCK)), { input: null }), hook(client, again('warming\n'), { budget: 4000 })]);
    expect(ran).toMatchObject([{ out: `${BLOCK}\n`, after: 'delivered\n' }, { out: `${BLOCK}\n`, requests: [{ stdin: '' }] },
      { out: '', log: [{ status: 'skipped', reason: 'hook-budget', fallback_reason: 'daemon-timeout' }] }]);
    expect(Math.max(ran[1].ms, ran[2].ms)).toBeLessThan(15_000);
  });
});

describe('a prompt that no daemon answers', () => {
  const answers: Array<[string, Act | null, string, number]> = [
    ['its model loads for ever', again('warming\n'), 'daemon-timeout', WARMING_WAIT_MS],
    ['it says nothing', () => {}, 'daemon-timeout', ANSWER_WAIT_MS],
    ['it never ends a line', again('w'), 'daemon-timeout', ANSWER_WAIT_MS],
    ['nobody listens', null, 'no-daemon', 0],
    ['it hangs up', says(''), 'daemon-closed', 0],
    ['it hangs up while its model loads', says('warming\n'), 'daemon-closed', 0],
    ['it hangs up in the middle of the block', says('ok 99\nhalf'), 'daemon-closed', 0],
    ['it failed', says('error failed\n'), 'daemon-error', 0],
    ['it is something else', says('HTTP/1.1 400 Bad Request\n'), 'daemon-error', 0],
    ['its answer has no length', says('ok x\n'), 'daemon-error', 0],
  ];
  it.concurrent.each(answers.flatMap(([how, ...more]) => CLIENTS.map((client) => [how, client, ...more] as const)))(
    '%s: soon the %s client has the block computed here, under the same id, and the log says why', async (_, client, act, reason, after) => {
      const config = shortConfig();
      if (!act) await deadSocket(config.socket);
      const { ms, requests: [{ req_id } = { req_id: expect.any(String) }], ...ran } = await hook(client, act, { config, budget: 2 * HOOK_BUDGET_MS });
      const line = { via: 'fallback', fallback_reason: reason, client_impl: client, project: '/proj', client: 'claude-code', req_id };
      expect(ran).toMatchObject({ out: `computed: ${QUESTION}\n`, status: 0, errors: '', ledger: '\n["f","t:1"]', log: [line] });
      expect([ms >= after, ms < after + 15_000]).toEqual([true, true]);
    });

  it.skipIf(!cargo)('goes from the native client to node with the input as it came, the reason, the id and what is left of the time', async () => {
    const { index } = shortConfig();
    const input = Buffer.from([0, 255, ...Buffer.from(ENVELOPE)]);
    const node = program(tempDir('notes'), 'node',
      'echo "$1 $MEMORY_BANK_INJECT_DAEMON_FAILED $MEMORY_BANK_INJECT_REQ_ID" $MEMORY_BANK_INJECT_HOOK_BUDGET_MS; cat');
    const hand = async (budget: string, PATH = `${path.dirname(node)}:/bin:/usr/bin`) => {
      const env = { PATH, MEMORY_BANK_PLUGIN_ROOT: PLUGIN, MEMORY_BANK_INDEX_DIR: index, MEMORY_BANK_INJECT_HOOK_BUDGET_MS: budget };
      const ran = await runHook(NATIVE, [], { input, env });
      return { ...ran, left: Number(/ (\d+)\n/.exec(ran.out)?.[1]) };
    };
    for (const [budget, meant] of [['', HOOK_BUDGET_MS], ['0', HOOK_BUDGET_MS], ['4000', 4000], ['999999999', 999_999_999]] as const) {
      const { left, ms, out } = await hand(budget);
      expect(out.replace(/ [\da-f]+-[\da-f]+ \d+\n/, ' ID LEFT ')).toBe(`${PLUGIN}/scripts/inject-context.js no-daemon ID LEFT ${input}`);
      expect([left <= meant, left >= meant - ms]).toEqual([true, true]);
    }
    expect((await hand('1')).left).toBe(1);
    expect(await hand('', '/none')).toMatchObject({ status: 0, out: '', err: expect.stringMatching(/node not found — no fallback .*\(no-daemon\)/) });
    await daemonThat(injectSocketPathIn(index, ownVersion())!, (conn) => { setTimeout(() => conn.destroy(), 600); });
    expect((await hand('4000')).left).toBeLessThanOrEqual(3400);
  });

  const situation = fc.record({
    budget: fc.option(fc.integer({ min: 1, max: 40_000 }), { nil: undefined }), spent: fc.nat(40_000), isColdOff: fc.boolean(), isTaken: fc.boolean(),
    reason: fc.constantFrom('no-daemon', 'daemon-timeout'), node: fc.constantFrom('fits', 'fits', 'other', 'other fails', 'none fits'),
    ends: fc.constantFrom('block', 'nothing', 'fails', 'hangs'), prompt: fc.constantFrom(QUESTION, QUESTION, '응'), cwd: fc.constantFrom('/proj', '/proj', ''),
  });
  forAll('is computed when there is time for it; else, and when that does not end, one line says why; the session knows what was printed', [situation],
    async ({ budget = HOOK_BUDGET_MS, spent, reason, isColdOff, node, ends, isTaken, prompt, cwd }) => {
      const log = path.join(machine().index, 'logs/inject-context.jsonl');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.stubEnv('MEMORY_BANK_INJECT_HOOK_BUDGET_MS', String(budget));
      vi.stubEnv('MEMORY_BANK_INJECT_COLD_ON_TIMEOUT', isColdOff ? '0' : undefined);
      vi.spyOn(process, 'uptime').mockReturnValue(spent / 1000);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const exited = new Promise<void>((resolve) => { vi.spyOn(process, 'exit').mockImplementation((() => resolve()) as never); });
      const block = ends === 'block' ? { context: BLOCK, ledgerKeys: ['f', 't:1'] } : { context: '', ledgerKeys: [] };
      const rerun = vi.fn(() => (node === 'other' ? null : 'it ended with 1'));
      delete found.computeInjectResult;
      if (ends !== 'fails') found.computeInjectResult = async () => (ends === 'hangs' ? new Promise(() => {}) : block);
      Object.assign(found, {
        nativeAbiMismatch: () => (node === 'fits' ? null : 1), compatibleNode: () => (node === 'none fits' ? '' : '/other/node'), rerunWithInput: rerun,
      });
      const printed: string[] = [];
      const input: HookInput = { stdin: JSON.stringify({ prompt, session_id: 'session-1' }), env: {}, cwd, req_id: 'r-1', client_impl: 'native' };
      const run = computeHere(input, reason, '/hook.js', async (text) => { printed.push(text); return isTaken; });
      const left = budget - LOG_MARGIN_MS - spent;
      await vi.advanceTimersByTimeAsync(Math.max(0, left));
      await Promise.race([run, exited]);
      const reruns = rerun.mock.calls.slice();
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();

      const isOff = reason === 'daemon-timeout' && isColdOff;
      const isTried = prompt === QUESTION && cwd !== '' && !isOff && left >= MIN_COMPUTE_MS;
      const isHere = isTried && !node.startsWith('other');
      const error = (words: string) => ({ status: 'error', error: expect.stringContaining(words) });
      const why = ([
        [prompt !== QUESTION, { status: 'skipped', reason: 'short', via: 'client' }], [cwd === '', error('without a working directory')],
        [isOff, { status: 'skipped', reason }], [!isTried, { status: 'skipped', reason: 'hook-budget' }],
        [!isHere, node === 'other' ? null : error('it ended with 1')], [ends === 'fails', error('No "computeInjectResult" export')],
        [ends === 'hangs', error('stopped inside')], [true, null],
      ] as Array<[boolean, object | null]>).find(([holds]) => holds)![1];
      expect(jsonLines(log)).toEqual(why ? [expect.objectContaining({ via: 'fallback', req_id: 'r-1', client_impl: 'native', ...why })] : []);
      expect([printed, [...loadLedger('session-1')]]).toEqual([isHere && block.context ? [BLOCK] : [], isHere && isTaken ? block.ledgerKeys : []]);
      const handed = { MEMORY_BANK_INJECT_FALLBACK_REASON: reason, MEMORY_BANK_INJECT_REQ_ID: 'r-1' };
      expect(reruns).toEqual(isTried && !isHere ? [['/other/node', '/hook.js', input.stdin, handed, left]] : []);
    }, { runs: 400 });

  it('the host, node and the native client have the same times and limits', () => {
    const { UserPromptSubmit, SessionStart } = JSON.parse(read(REPO, 'hooks/hooks.json')).hooks;
    const only = (script: string, timeout: number) => [{ type: 'command', command: expect.stringContaining(script), timeout }];
    expect(UserPromptSubmit).toEqual([{ matcher: '', hooks: only('inject-context.sh', HOOK_BUDGET_MS / 1000) }]);
    expect(SessionStart).toContainEqual({ matcher: 'compact', hooks: only('ledger-reset-hook.js', 5) });
    const source = ['main', 'daemon', 'fallback'].map((name) => read(REPO, `native/inject-client/src/${name}.rs`)).join('').replace(/(\d)_(?=\d)/g, '$1');
    const numbers = { STDIN_WAIT: STDIN_WAIT_MS, ANSWER_WAIT: ANSWER_WAIT_MS, WARMING_WAIT: WARMING_WAIT_MS, HOOK_BUDGET_MS };
    for (const [name, ms] of Object.entries(numbers)) expect(source).toMatch(new RegExp(`const ${name}: \\w+ = (Duration::from_millis\\()?${ms}\\)?;`));
    expect(source).toContain(`const KEPT_MS: u64 = ${LOG_MARGIN_MS} + ${MIN_COMPUTE_MS} + ${HANDOVER_MS};`);
    expect(source).toContain('if cfg!(target_os = "linux") { 107 } else { 103 }');
  });

  forAll('stdin is read as text, however its bytes come and whether it ends or not, but not from a terminal',
    [fc.string({ unit: 'grapheme' }), fc.array(fc.nat(60), { maxLength: 5 }), fc.constantFrom('ends', 'stays open', 'terminal')], async (text, cuts, kind) => {
      const stream = Object.assign(new PassThrough(), { isTTY: kind === 'terminal' });
      const heard = readHookInput(stream, kind === 'stays open' ? 20 : 10_000);
      for (const piece of pieces(text, cuts)) stream.write(piece);
      if (kind === 'ends') stream.end();
      expect(await heard).toBe(kind === 'terminal' ? '' : text);
    });
});

describe('the wrapper', () => {
  const [tools, config] = [tempDir('tools'), shortConfig()]; // macOS takes a quarter of a second to look at a program in a new place
  program(tools, 'a program', 'echo "native $MEMORY_BANK_INDEX_DIR"');
  fs.chmodSync(program(tools, 'a text', 'echo it runs'), 0o644);
  fs.mkdirSync(path.join(tools, 'a folder'));
  /** Runs that of `root`, where node does this. */
  const wrap = (root: string, env: Record<string, string>, does = 'echo "node $1"') => {
    const node = program(tools, 'node', does);
    return runHook('/bin/bash', [path.join(root, 'hooks/inject-context.sh')], { env: { PATH: `${path.dirname(node)}:/usr/bin:/bin`, HOME: root, ...env } });
  };

  const mostly = (usual: string, ...others: string[]) => fc.oneof({ weight: 5, arbitrary: fc.constant(usual) }, fc.constantFrom(...others));
  const pin = mostly('abc', 'abc\n', ' a bc\r\n', 'abc\nother', '\nabc', 'abd', ' ', '');
  const pinned = (text: string): string => text.split('\n')[0].replace(/\s/g, '');
  forAll('starts the native client when it is of the sources here and all it is told means the same to it, else node', [
    pin, fc.option(pin), mostly('a program', 'missing', 'a text', 'a folder'), mostly('', '5000', '0', '2e4', '0x10', '-1', '1.5', '1234567890'),
    mostly('', '/', '//', '/../x', '//x', '/./x', '/.x', '/x..'),
  ], async (want, have, kind, budget, tail) => {
    const MEMORY_BANK_CONFIG_DIR = `${tempDir('config')}${tail}`;
    const bin = path.join(tools, kind);
    if (have === null) fs.rmSync(`${bin}.srchash`, { force: true }); else fs.writeFileSync(`${bin}.srchash`, have);
    const root = pluginWith(want);
    const ran = await wrap(root, { MEMORY_BANK_CONFIG_DIR, MEMORY_BANK_NATIVE_CLIENT: bin, MEMORY_BANK_INJECT_HOOK_BUDGET_MS: budget });
    const isPlain = /^\d{0,9}$/.test(budget) && !['//', '/../x', '//x', '/./x'].includes(tail);
    const isNative = pinned(want) !== '' && have !== null && pinned(want) === pinned(have) && kind === 'a program' && isPlain;
    const said = isNative ? `native ${indexDirOf({ MEMORY_BANK_CONFIG_DIR })}` : `node ${root}/hooks/../scripts/inject-context.js`;
    expect(ran).toMatchObject({ out: `${said}\n`, err: '', status: 0 });
  }, { runs: 60 });

  const end = fc.oneof(fc.nat(255).map((code) => `exit ${code}`), fc.constantFrom(1, 2, 3, 4, 6, 8, 9, 10, 11, 13, 15).map((signal) => `kill -${signal} $$`));
  forAll('ends with 0 and says nothing, however its client ends; what the client said and what killed it is in the log', [end], async (how) => {
    for (const hash of ['abc', 'abd']) {
      const bin = program(path.join(config.index, 'bin'), `memory-bank-inject-client-${hash}`, `echo ${hash}; echo oops >&2; ${how}`);
      fs.writeFileSync(`${bin}.srchash`, hash);
    }
    expect(await wrap(pluginWith('abc'), { MEMORY_BANK_CONFIG_DIR: config.dir })).toMatchObject({ out: 'abc\n', err: '', status: 0 });
    const isNamed = /kill -(?!2 |13 |15 )/.test(how); // of these three it depends on the bash
    expect(read(config.index, 'logs/inject-context.err.log')).toMatch(isNamed ? /oops\n.*(Hang|Quit|Ill|Abo|Flo|Kill|Bus|Seg).*\n$/ : /oops\n(.*Term.*\n)?$/);
  }, { runs: 24, examples: [['kill -11 $$'], ['kill -9 $$'], ['kill -13 $$'], ['exit 127']] });

  it('without one of its modules the hook ends well, and its log says why there is no block', async () => {
    for (const name of read(PLUGIN, 'dist/inject-fallback.js').match(/(?<=from '\.\/)[\w-]+\.js/g)!) {
      const file = path.join(PLUGIN, 'dist', name);
      fs.renameSync(file, `${file}.away`);
      const { out, status, errors } = await hook('node', null);
      fs.renameSync(`${file}.away`, file);
      expect([name, out, status, errors]).toEqual([name, '', 0, expect.stringContaining(name)]);
    }
  });

  const MEGABYTE = 1024 * 1024;
  forAll('its log keeps the last megabyte at least, and twice that and one run at most',
    [fc.array(fc.constantFrom(0, 10, 300_000, 600_000, MEGABYTE, MEGABYTE + 1, 1_500_000), { maxLength: 5 })], async (runs) => {
      const { dir, index } = shortConfig();
      const log = path.join(index, 'logs/inject-context.err.log');
      let written = '';
      for (const [i, length] of runs.entries()) {
        fs.writeFileSync(path.join(dir, 'words'), `${i}`.repeat(length));
        if (fs.existsSync(`${log}.looked`)) fs.utimesSync(`${log}.looked`, 0, 0); // time has passed
        await wrap(REPO, { MEMORY_BANK_CONFIG_DIR: dir, MEMORY_BANK_NATIVE_CLIENT: '/none' }, `cat "${dir}/words" >&2`);
        written += read(dir, 'words');
        const kept = read(`${log}.old`) + read(log);
        const longest = 2 * MEGABYTE + length + Math.max(...runs);
        expect([written.endsWith(kept), kept.length >= Math.min(written.length, MEGABYTE), kept.length <= longest]).toEqual([true, true, true]);
      }
    }, { runs: 15 });

  it('the scripts, the package and the dashboard mean the same folder, whatever is set (every combination)', () => {
    const names = ['MEMORY_BANK_CONFIG_DIR', 'PERSONAL_SUPERPOWERS_DIR', 'XDG_CONFIG_HOME', 'HOME'];
    let settings: Array<Record<string, string>> = [{}];
    for (const name of names) settings = settings.flatMap((env) => [env, { ...env, [name]: '' }, { ...env, [name]: `/${name} é` }]);
    const set = (env: Record<string, string>): string => Object.entries(env).map(([name, value]) => `${name}='${value}'; `).join('');
    const script = settings.map((env) => `( unset ${names.join(' ')}; ${set(env)}. "${REPO}/hooks/index-dir.sh"; echo "$INDEX_DIR" )`).join('\n');
    const said = execFileSync('/bin/bash', ['-c', script], { encoding: 'utf8' }).split('\n');
    const { resolveDbPath } = createRequire(import.meta.url)('../ui/server-guards.cjs');
    for (const [i, env] of settings.entries()) {
      vi.stubEnv('HOME', env.HOME);
      expect([env, said[i], path.dirname(resolveDbPath(env))]).toEqual([env, indexDirOf(env), indexDirOf(env)]);
    }
    vi.unstubAllEnvs();
  });
});

describe('building the native client', () => {
  /** The compiler notes that it was called and makes a client that says $MAKES for its hash, or fails without one. What it makes and `cp` copies are links. */
  const tools = tempDir('tools');
  for (const hash of ['aaa', 'bbb']) program(tools, hash, `echo ${hash}`);
  program(tools, 'cp', 'ln -f "$1" "$2"');
  const compiler = program(tools, 'cargo', `echo call >> "$HOME/calls"; [ -n "$MAKES" ] || exit 101
    while [ "$1" != --target-dir ]; do shift; done
    mkdir -p "$2/release"; ln -f "${tools}/$MAKES" "$2/release/memory-bank-inject-client"`);
  type Place = ReturnType<typeof shortConfig>;
  const build = (root: string, { dir }: Place, makes: string, more = {}) => runHook('/bin/bash', [path.join(root, 'scripts/build-native-client.sh')],
    { env: { PATH: `${tools}:/usr/bin:/bin`, HOME: dir, MEMORY_BANK_CONFIG_DIR: dir, MEMORY_BANK_CARGO: compiler, MAKES: makes, ...more } });
  const calls = ({ dir }: Place): number => read(dir, 'calls').split('\n').length - 1;
  /** What the client says its hash is that the wrapper starts for the sources `hash`; '' when it starts none. */
  const installed = ({ index }: Place, hash: string): string => {
    const bin = path.join(index, 'bin', `memory-bank-inject-client-${hash}`);
    return read(`${bin}.srchash`).trim() === hash ? read(bin).trim().split(' ').at(-1)! : '';
  };

  it.each([['aaa', 'that is its own'], ['bbb', 'that says another hash'], ['', 'that cannot be built']])(
    'of two versions that take turns each has its own client or none, built once: with one (%s) %s', async (makes) => {
      const [place, one, other] = [shortConfig(), pluginWith('aaa'), pluginWith('bbb\n')];
      for (let turn = 0; turn < 3; turn++) {
        expect([(await build(one, place, makes)).status, (await build(other, place, 'bbb')).status]).toEqual([0, 0]);
        expect([installed(place, 'aaa'), installed(place, 'bbb'), calls(place)]).toEqual([makes === 'aaa' ? 'aaa' : '', 'bbb', 2]);
      }
      expect(read(place.index, 'logs/native-build.log').trim().split('\n')).toHaveLength(6);
    });

  it('killed after any of its steps it leaves no client that is not of its sources, and the next run finishes', async () => {
    const root = pluginWith('aaa');
    const BASH_ENV = program(root, 'trap', 'at="$KILL_AT"; unset KILL_AT BASH_ENV; n=0; trap \'n=$((n + 1)); [ "$n" != "$at" ] || kill -9 $$\' DEBUG');
    const tried = new Set<string>(); // with the same files left behind the next run ends the same
    for (let step = 1, isKilled = true; isKilled; step++) {
      const place = shortConfig();
      program(path.join(place.index, 'bin'), 'memory-bank-inject-client-aaa', 'echo old');
      isKilled = (await build(root, place, 'aaa', { BASH_ENV, KILL_AT: String(step) })).status === null;
      expect([installed(place, 'aaa') === 'old', isKilled || step > 20]).toEqual([false, true]);
      const files = fs.readdirSync(place.dir, { recursive: true }).sort().join();
      if (isKilled && tried.has(files)) continue;
      if (isKilled) await build(root, place, 'aaa');
      expect(installed(place, 'aaa')).toBe('aaa');
      tried.add(files);
    }
  });

  const HOURS = 3600;
  const age = fc.integer({ min: -2 * HOURS, max: 12 * HOURS }).filter((seconds) => Math.min(Math.abs(seconds), Math.abs(seconds - 6 * HOURS)) > 60);
  const mark = fc.oneof(age, fc.constantFrom('', 'x', '08', '-5', '1e9', '9'.repeat(40)));
  forAll<[number | string, object]>('it is tried again unless it failed in the last six hours, whatever the mark of that says, or there is no cargo',
    [mark, fc.constantFrom({}, {}, { MEMORY_BANK_CARGO: 'none' })], async (failed, more) => {
      const [root, place] = [pluginWith('aaa'), shortConfig()];
      const file = path.join(place.index, 'state/native-build-failed-aaa');
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, typeof failed === 'string' ? failed : String(Math.floor(Date.now() / 1000) - failed));
      const { status, err } = await build(root, place, 'aaa', more);
      const holds = 'MEMORY_BANK_CARGO' in more || (typeof failed === 'number' && failed >= 0 && failed < 6 * HOURS);
      expect([status, err.includes('node 경로 유지'), calls(place)]).toEqual([0, holds, holds ? 0 : 1]);
      expect([installed(place, 'aaa'), fs.existsSync(file)]).toEqual(holds ? ['', true] : ['aaa', false]);
    }, { runs: 16, examples: [[6 * HOURS - 60, {}], [6 * HOURS, {}]] });

  const names = ['Cargo.toml', 'Cargo.lock', 'src/main.rs', 'src/deep/a.rs', '../../src/inject-protocol.ts', 'README.md'];
  const crate = fc.dictionary(fc.constantFrom(...names), fc.constantFrom('', 'a', 'b'), { noNullPrototype: true });
  forAll('the hash tells whether two clients have the same sources, Cargo.lock and the protocol among them', [crate, crate], (one, other) => {
    const [a, b] = [one, other].map((files) => {
      const folder = path.join(tempDir('repo'), 'native/inject-client');
      for (const name of names) fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), text);
      return { hash: nativeSrcHash(folder), sources: JSON.stringify(Object.entries(files).filter(([name]) => name !== 'README.md').sort()) };
    });
    expect(a.hash === b.hash).toBe(a.sources === b.sources);
  }, { runs: 200 });

  it('SRC_HASH is that of the sources, and the script says so by whatever path it is started', () => {
    const link = path.join(tempDir('links'), 'link');
    fs.symlinkSync(REPO, link);
    fs.symlinkSync(path.join(REPO, 'scripts/native-src-hash.mjs'), `${link}.mjs`);
    const scripts = ['scripts/native-src-hash.mjs', 'scripts/../scripts/./native-src-hash.mjs', `${link}/scripts/native-src-hash.mjs`, `${link}.mjs`];
    for (const script of scripts) expect(execFileSync(process.execPath, [script, '--check'], { cwd: REPO, encoding: 'utf8' })).toBe(`${HASH}\n`);
  });
});

const session = { session_id: 'session-1', cwd: '/proj', source: 'compact' };
const others = [...['startup', 'resume', 'clear', 'Compact', undefined, ['compact']].map((source) => ({ ...session, source })), 'null', ''];
it.concurrent.each<[unknown, number, object?]>([
  [session, 1, { status: 'ledger-reset', ledger_cleared: 2, session_key: sessionKey('session-1') }],
  [{ ...session, session_id: undefined }, 2, { status: 'error', error: expect.stringContaining('no usable session id') }],
  [{ ...session, session_id: 'no-file' }, 2, { status: 'error', error: expect.stringMatching(/^ledger not reset: /) }],
  ...[...others, '{"source":"compact"'].map((input): [unknown, number] => [input, 2]),
])('a compaction, and nothing else, makes the hook forget what this session was shown: %j', async (input, left, line) => {
  const { index, dir } = machine();
  const [one, other, folder] = ['session-1', 'session-2', 'no-file'].map((name) => path.join(index, 'state/inject-ledger', `${name}.json`));
  for (const name of ['session-1', 'session-2']) appendLedger(name, new Set(), ['one', 't:1']);
  fs.mkdirSync(path.join(folder, 'x'), { recursive: true });
  const { out, status } = await runHook(process.execPath, [path.join(PLUGIN, 'scripts/ledger-reset-hook.js')],
    { env: { MEMORY_BANK_CONFIG_DIR: dir }, input: typeof input === 'string' ? input : JSON.stringify(input) });
  expect([out, status, [one, other].filter((file) => fs.existsSync(file)).length]).toEqual(['', 0, left]);
  const common = { via: 'session-start', source: 'compact', project: '/proj', plugin_version: ownVersion() };
  expect(jsonLines(path.join(index, 'logs/inject-context.jsonl'))).toEqual(line ? [expect.objectContaining({ ...common, ...line })] : []);
}, 60_000);

it('the script that measures the hook on this machine says why it cannot, where no socket name is short enough', async () => {
  const HOME = path.join(tempDir('home'), 'h'.repeat(130));
  fs.mkdirSync(HOME);
  const name = path.join(HOME, '.config/superpowers/conversation-index/inject-daemon.sock');
  const why = `^ABORT: .*${MAX_UNIX_SOCKET_PATH_BYTES} bytes.* ${name} has ${Buffer.byteLength(name)}\\b.*socket-path-too-long`;
  const ran = await runHook(process.execPath, [path.join(REPO, 'scripts/e2e-native-inject-live.mjs')], { env: { HOME } });
  expect([ran, fs.readdirSync(HOME)]).toMatchObject([{ out: expect.stringMatching(why), err: '', status: 1 }, []]);
});
