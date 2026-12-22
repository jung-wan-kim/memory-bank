#!/usr/bin/env node
/**
 * The prompt hook as it is on this machine (TC-E2E-001 in docs/qa-test-plan.md): the server, the wrapper and the native
 * client of a checkout, on the index folder this environment has. Asks through the native client and through node in
 * turns, and looks at the blocks, the times and the lines in the log. Not a part of `npm test`: it uses the live index.
 *
 *   node scripts/e2e-native-inject-live.mjs [<checkout, default: this one>]
 *
 * Writes .qa-artifacts/e2e-live.json. Exit 0: all of the verdict holds, 2: some of it does not, 1: it could not run.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
const load = (name) => import(pathToFileURL(path.join(REPO, 'dist', name)).href);
const { indexDirOf } = await load('paths.js');
const { injectSocketPathIn, MAX_UNIX_SOCKET_PATH_BYTES } = await load('version-guard.js');
const { version } = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const INDEX = indexDirOf(process.env);
const ROUNDS = 5;
const QUESTION = 'memory-bank 플러그인의 프롬프트 주입 훅이 데몬 소켓으로 사실을 검색해 블록을 붙이는 과정을 설명해줘';

function giveUp(why) {
  console.log(`ABORT: ${why}`);
  process.exit(1);
}
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(holds, ms = 60_000) {
  const began = Date.now();
  while (!await holds() && Date.now() - began < ms) await wait(200);
  return holds();
}
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const step = (name, found) => console.log(`${name}: ${JSON.stringify(found)}`);

const socket = injectSocketPathIn(INDEX, version);
if (socket === null) {
  const shortest = path.join(INDEX, 'inject-daemon.sock');
  giveUp(`a unix socket path has ${MAX_UNIX_SOCKET_PATH_BYTES} bytes at most, and ${shortest} has ${Buffer.byteLength(shortest)}. There is no daemon `
    + 'for this folder and each prompt is computed in its hook (fallback_reason socket-path-too-long in the log): nothing to compare.');
}
const { probeSocket } = await load('unix-socket.js');
const { sharedMode } = await load('shared-mode.js');
const { sharedPidPath } = await load('shared-identity.js');
const { isRunning } = await load('proc.js');

const hash = fs.readFileSync(path.join(REPO, 'native/inject-client/SRC_HASH'), 'utf8').trim();
const build = spawnSync('bash', [path.join(REPO, 'scripts/build-native-client.sh')], { encoding: 'utf8' });
const says = spawnSync(path.join(INDEX, 'bin', `memory-bank-inject-client-${hash}`), ['--src-hash'], { encoding: 'utf8' }).stdout?.trim();
step('build', { said: build.stderr.trim().split('\n').at(-1), hash, says });
if (says !== hash) giveUp('the native client of these sources is not installed');

const isAnswered = async () => await probeSocket(socket) === 'alive';
if (await isAnswered()) giveUp(`${socket} is answered by a server that is running, which may be of other code`);
// The idle time is a part of what a shared server is named by: with its own, this run gets a server that no session uses
// and that ends when this run is over.
const env = { ...process.env, MEMORY_BANK_SHARED_IDLE_MS: '3000' };
const entry = path.join(REPO, 'dist/mcp-server.js');
const mode = sharedMode({ entryUrl: pathToFileURL(entry).href, env, cwd: process.cwd() });
const session = spawn(process.execPath, [entry], { stdio: ['pipe', 'ignore', 'inherit'], env });
const isUp = await until(isAnswered);
const sharedPid = mode.kind === 'shared' ? Number(fs.readFileSync(sharedPidPath(mode.socketPath), 'utf8')) : null;
step('server', { isUp, kind: mode.kind, pid: sharedPid ?? session.pid });
if (!isUp) {
  session.kill();
  giveUp('the daemon does not answer');
}

const ids = [];
/** One prompt of a new session: one that has seen the block already would get none. */
function ask(more = {}) {
  ids.push(`e2e-native-${Date.now().toString(36)}-${ids.length}`);
  const envelope = { prompt: QUESTION, cwd: REPO, session_id: ids.at(-1), hook_event_name: 'UserPromptSubmit', transcript_path: '/tmp/e2e.jsonl' };
  const began = performance.now();
  const { stdout, stderr, status } = spawnSync('bash', [path.join(REPO, 'hooks/inject-context.sh')],
    { encoding: 'utf8', input: JSON.stringify(envelope), env: { ...process.env, ...more } });
  return { ms: Math.round((performance.now() - began) * 10) / 10, stdout, stderr, status };
}
const LOG = path.join(INDEX, 'logs/inject-context.jsonl');
const logged = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : []);
ask(); // the model may still be loading
const before = logged().length;
const runs = { native: [], node: [] };
for (let round = 0; round < ROUNDS; round++) {
  runs.native.push(ask());
  runs.node.push(ask({ MEMORY_BANK_NATIVE_CLIENT: path.join(INDEX, 'bin/none') }));
}
const all = [...runs.native, ...runs.node];
const times = Object.fromEntries(Object.entries(runs).map(([client, some]) => [client, some.map(({ ms }) => ms)]));
step('runs', { ...times, chars: all.map(({ stdout }) => stdout.length) });
const added = logged().slice(before);
const lines = added.map((line) => JSON.parse(line)).filter(({ project }) => project === REPO);
step('log', lines.map(({ status, via, client_impl, embed_ms, search_ms, duration_ms }) => ({ status, via, client_impl, embed_ms, search_ms, duration_ms })));

session.kill();
const isGone = await until(async () => !await isAnswered() && !(sharedPid && isRunning(sharedPid)), 30_000);
const medians = { native: median(times.native), node: median(times.node) };
const holds = {
  every_run_ends_well: all.every(({ status, stderr }) => status === 0 && stderr === ''),
  same_block: all[0].stdout !== '' && all.every(({ stdout }) => stdout === all[0].stdout),
  native_median_le_40ms: medians.native <= 40,
  a_line_for_each: ['native', 'node'].every((client) => lines.filter(({ client_impl, via, plugin_version }) =>
    client_impl === client && via === 'daemon' && plugin_version === version).length === ROUNDS),
  no_session_id_in_the_log: !added.some((line) => ids.some((id) => line.includes(id))) && lines.every(({ session_key }) => /^[0-9a-f]{12}$/.test(session_key)),
  no_server_left: isGone,
};
const verdict = { ...holds, pass: Object.values(holds).every(Boolean) };
step('verdict', verdict);
const report = { version, hash, times, median: medians, lines, verdict };
fs.mkdirSync(path.join(REPO, '.qa-artifacts'), { recursive: true });
fs.writeFileSync(path.join(REPO, '.qa-artifacts/e2e-live.json'), JSON.stringify(report, null, 2));
process.exit(verdict.pass ? 0 : 2);
