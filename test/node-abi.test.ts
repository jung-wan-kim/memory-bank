/**
 * Programs that a host starts under whatever node comes first in its PATH, and installs that lack a module.
 * monotonicity-ok: the 14 examples that were here are now properties and tables over every program; each forAll() declares a test.
 */
import { describe, expect, it, vi } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import * as fc from 'fast-check';
import { candidateNodes, requiredNativeAbi, rerunWithInput } from '../src/node-abi.js';
import { npm, npmLock, npmThatGoesOn } from '../src/npm.js';
import { DETACHED, isRunning } from '../src/proc.js';
import { forAll } from './kit/property.js';
import { turn } from './kit/transcript.js';
import { jsonLines, machine, putFile, REPO, tempDir } from './kit/world.js';

/** What `spawn` is asked for while there is a list: such a program ends at once with this code, and `npm <failing>` with 1. */
const { npms } = vi.hoisted(() => ({ npms: { asked: null as Array<[string, string[], Record<string, unknown>]> | null, code: 0, failing: '' } }));
vi.mock('node:child_process', async (real) => {
  const all = await real<typeof import('node:child_process')>();
  return { ...all, spawn: (...args: Parameters<typeof all.spawn>) => {
    if (!npms.asked) return all.spawn(...args);
    npms.asked.push(args as never);
    const child = Object.assign(new EventEmitter(), { kill: () => true, ref() {}, unref() {} });
    setTimeout(() => child.emit('close', args[1]![0] === npms.failing ? 1 : npms.code), 20);
    return child;
  } };
});

const read = (file: string): string => fs.readFileSync(path.join(REPO, file), 'utf8');
const abiError = (needed: number, has = process.versions.modules): string => `The module '/x/better_sqlite3.node'\nwas compiled against a different Node.js version using\n`
  + `NODE_MODULE_VERSION ${needed}. This version of Node.js requires\nNODE_MODULE_VERSION ${has}. Please try re-compiling or re-installing`;

describe('a node that can load the database module', () => {
  forAll('is asked for by the version in the message of the module, and by no other error', [fc.nat(999), fc.nat(999), fc.string()], (needed, has, other) => {
    expect(requiredNativeAbi(new Error(abiError(needed, String(has))))).toBe(needed);
    expect(requiredNativeAbi(new Error(`${other} NODE_MODULE_VERSION`))).toBeNull();
  });

  const PLACES = ['opt/homebrew/opt/node@22/bin', 'opt/homebrew/opt/node/bin', 'usr/local/opt/node@20/bin', 'home/.nvm/versions/node/v20.1.0/bin', 'home/.volta/tools/image/node/22.0.0/bin',
    'home/.local/share/fnm/node-versions/v22.1.0/installation/bin', 'home/.asdf/installs/nodejs/21.0.0/bin', 'usr/local/bin', 'usr/bin'];
  const NO_PLACES = ['opt/homebrew/opt/node-red/bin', 'opt/homebrew/opt/python@3.12/bin', 'home/bin', 'elsewhere'];
  forAll('is looked for where the user says, in the PATH, and where Homebrew and the version managers put theirs: only what is there, and each once', [
    fc.subarray([...PLACES, ...NO_PLACES]), fc.array(fc.constantFrom(...PLACES, ...NO_PLACES, 'missing')), fc.option(fc.constantFrom('elsewhere', 'missing')),
  ], (there, inPath, named) => {
    const root = tempDir('root');
    const nodeIn = (place: string): string => path.join(root, place, 'node');
    for (const place of there) putFile(nodeIn(place), '');
    const env = { PATH: ['', ...inPath.map((place) => path.join(root, place)), ''].join(path.delimiter), ...(named && { MEMORY_BANK_NODE: nodeIn(named) }) };
    const found = candidateNodes(env, path.join(root, 'home'), root);
    const first = [...new Set([...(named ? [named] : []), ...inPath])].filter((place) => there.includes(place)).map(nodeIn);
    expect(found.slice(0, first.length)).toEqual(first);
    expect(found.toSorted()).toEqual([...new Set([...first, ...PLACES.filter((place) => there.includes(place)).map(nodeIn)])].sort());
  }, { runs: 200 });

  /** Every module a program loads, by a path that is written out. */
  function loadedBy(program: string): string[] {
    const files = new Set([program]);
    for (const file of files) for (const [, name] of read(file).matchAll(/(?:\bfrom|\bimport)\s*\(?\s*'(\.[^']+\.m?js)'/g)) files.add(path.join(path.dirname(file), name));
    return [...files];
  }
  it('is looked for by every program that opens the database, before that, unless one that has done so starts it', () => {
    const programs = ['cli', 'scripts'].flatMap((folder) => fs.readdirSync(path.join(REPO, folder)).filter((name) => /\.m?js$/.test(name)).map((name) => `${folder}/${name}`));
    const opens = programs.filter((program) => program !== 'cli/mcp-server-wrapper.js' && loadedBy(program).some((file) => /from 'better-sqlite3'/.test(read(file))));
    expect(opens.length).toBeGreaterThan(20);
    const looks = (program: string): boolean => [program, 'scripts/lib/repair.mjs'].some((file) => loadedBy(program).includes(file) && /^\s*ensureNativeAbi\('?[\w-]+'?\);/m.test(read(file)));
    expect(opens.filter((program) => !looks(program) && !(DETACHED as readonly string[]).includes(program))).toEqual(['scripts/inject-context.js']); // looks when no server answers
    // One that lives as long as a session has another process look: npm may compile the module anew where it is, under whoever has it loaded.
    for (const file of ['cli/mcp-server-wrapper.js', 'src/relay.ts']) expect([/\bcompatibleNodeFor\(/.test(read(file)), /\b(compatibleNode|nativeAbiMismatch|ensureNativeAbi)\(/.test(read(file))]).toEqual([true, false]);
  });

  /** One that can: it says so, notes what it is given, and is the one of this test, for which the module is as it is. */
  const bin = tempDir('bin');
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\n[ "$1" = -p ] && exec echo 999\n[ "$1" = --import ] && shift 2\nprintf '%s\\n' "$*" >> "$NOTES"\nFITS=1 exec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  /** Under any other the module fails as one does that was compiled for the version 999. */
  putFile(path.join(bin, 'module.cjs'), `module.exports = class { constructor() { throw new Error(${JSON.stringify(abiError(999))}); } };`);
  putFile(path.join(bin, 'preload.mjs'), `import { registerHooks } from 'node:module';
    if (!process.env.FITS) registerHooks({ resolve: (name, context, next) => name === 'better-sqlite3' ? { url: new URL('./module.cjs', import.meta.url).href, shortCircuit: true } : next(name, context) });`);
  const session = JSON.stringify({ session_id: 'session-0001', cwd: '/tmp/proj', source: 'startup', prompt: 'how did we decide to compact the vector tables last week?' });
  const PROGRAMS: Array<[program: string, args: string[], input?: string]> = [
    ['cli/memory-bank.js', ['stats']], ['cli/memory-bank.js', ['tag', '--browse']], ['cli/index-conversations.js', ['--verify']], ['cli/search-conversations.js', ['some words', '--limit', '3']],
    ['scripts/fact-consolidate-hook.js', [], session], ['scripts/fact-extract-hook.js', [], session], ['scripts/session-start-maintenance.js', []], ['scripts/session-start.js', []],
    ['scripts/sync-import-hook.js', []], ['scripts/sync-export-hook.js', []], ['scripts/dedupe-exchange-snapshots.mjs', []], ['scripts/inject-context.js', [], session],
  ];
  it('takes over from one that cannot, once, with the same arguments and input, and ends as it does; without one the reason is told', async () => {
    const run = (kind: 'fits' | 'does not' | 'none', [program, args, input = '']: typeof PROGRAMS[number]) => new Promise<{ status: unknown; out: string; err: string; ran: string[] }>((resolve) => {
      const dir = tempDir('home');
      const notes = path.join(dir, 'notes');
      const env = {
        ...process.env, HOME: dir, MEMORY_BANK_CONFIG_DIR: path.join(dir, 'config'), TEST_PROJECTS_DIR: path.join(dir, 'projects'), NOTES: notes, MEMORY_BANK_SESSION_START_SPAWN: '0', MEMORY_BANK_DRIFT_REMOTE: 'off',
        MEMORY_BANK_DRIFT_SWEEP: '0', ...(kind === 'fits' && { FITS: '1' }), ...(kind === 'does not' && { PATH: `${bin}:${process.env.PATH}` }),
      };
      const child = execFile(process.execPath, ['--import', path.join(bin, 'preload.mjs'), path.join(REPO, program), ...args], { env, encoding: 'utf8', timeout: 60_000 }, (error, stdout, stderr) => {
        const clean = (text: string): string => text.replaceAll(dir, '<home>').replace(/\d+(\.\d+)? ?ms/g, '<ms>');
        resolve({ status: error ? error.code ?? error.signal : 0, out: clean(stdout), err: clean(stderr), ran: fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8').trim().split('\n') : [] });
      });
      child.stdin!.end(input);
    });
    for (const program of PROGRAMS) {
      const [direct, through, none] = await Promise.all([run('fits', program), run('does not', program), run('none', program)]);
      const [name, args] = program;
      expect([name, direct.ran, direct.err.includes('NODE_MODULE_VERSION')]).toEqual([name, [], false]);
      expect([name, through.status, through.out]).toEqual([name, direct.status, direct.out]);
      if (name !== 'scripts/session-start.js') expect(through.ran).toEqual([[path.join(REPO, name), ...args].join(' ')]); // that one only starts others
      expect(through.err).not.toContain('NODE_MODULE_VERSION');
      expect(none.ran).toEqual([]);
      if (name !== 'scripts/session-start.js') expect(none.err).toMatch(/better-sqlite3 needs NODE_MODULE_VERSION 999 .* set MEMORY_BANK_NODE to a node with ABI 999/);
    }
  }, 120_000);

  it('gets the input that was read already, and how it ended is told: never as a success when it was none', () => {
    const script = (code: string): string => { const file = path.join(tempDir('script'), 'x.mjs'); fs.writeFileSync(file, code); return file; };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const compare = script("let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => { process.exitCode = s === '안녕' ? 0 : 7; });");
    const hang = script('setTimeout(() => {}, 60_000);');
    for (const [file, input, timeout, outcome] of [
      [compare, '안녕', 20_000, null], [compare, 'other', 20_000, 'exit 7'], [hang, '', 300, 'timed out after 300ms'], [script("process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 9e3);"), '', 20_000, 'killed by SIGTERM'],
    ] as const) expect(rerunWithInput(process.execPath, file, input, {}, timeout)).toBe(outcome);
    expect(rerunWithInput('/no/node', compare, '', {}, 1_000)).toMatch(/ENOENT/);
  });
});

describe('an install that lacks a module', () => {
  forAll('has npm at work once at a time, started as the system wants it; who comes meanwhile waits and does not start another', [
    fc.integer({ min: 1, max: 4 }), fc.constantFrom('install' as const, 'rebuild' as const), fc.constantFrom('darwin', 'linux', 'win32'), fc.constantFrom(0, 1),
  ], async (callers, what, platform, code) => {
    const folder = tempDir('install');
    const real = process.platform;
    Object.assign(npms, { asked: [], code });
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      const said: string[] = [];
      const [first, ...others] = await Promise.all(Array.from({ length: callers }, () => npm(folder, what, 'why', (line) => said.push(line))));
      expect([first, ...others]).toEqual([code === 0, ...others.map(() => null)]);
      const args = [what, ...(what === 'install' ? ['--prefer-offline', '--no-audit', '--no-fund'] : [])];
      const isBatchFile = platform === 'win32'; // only a shell starts one
      expect(npms.asked).toEqual([[...(isBatchFile ? [`npm ${args.join(' ')}`, []] : ['npm', args]), expect.objectContaining({ cwd: folder, shell: isBatchFile, windowsHide: true })]]);
      expect(said).toEqual([`running npm ${what} (why)...`, `npm ${what} ${code === 0 ? 'done' : 'FAILED'}.`]);
      expect(fs.readdirSync(folder)).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', { value: real });
      npms.asked = null;
    }
  }, { runs: 12 });

  it.each<[owner: string, what: 'install' | 'rebuild', runs: string[]]>([
    ['is gone', 'install', ['install', 'rebuild']], ['goes while it is waited for', 'install', ['install', 'rebuild']], ['goes while it is waited for', 'rebuild', ['rebuild']],
  ])('is not taken for done when the one that had npm at work %s without giving the lock back: %s runs %j', async (owner, what, runs) => {
    // npm does not run the install scripts of a package that it finds unpacked, so an install that was ended midway lacks what they make until a rebuild.
    const folder = tempDir('install');
    const first = execFile(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)']);
    const gone = new Promise((resolve) => { first.on('close', resolve); });
    putFile(npmLock(folder), String(first.pid));
    if (owner === 'is gone') { first.kill('SIGKILL'); await gone; } else setTimeout(() => first.kill('SIGKILL'), 1_000);
    Object.assign(npms, { asked: [], code: 0 });
    try {
      expect(await npm(folder, what, 'why', () => {})).toBe(true);
      expect(npms.asked!.map(([, args]) => args[0])).toEqual(runs);
      expect(fs.readdirSync(folder)).toEqual([]);
    } finally {
      npms.asked = null;
    }
  });

  it('is as whole as npm can make it when only the rebuild after an install fails: the server starts, and says itself what it cannot load', async () => {
    const folder = tempDir('install');
    putFile(npmLock(folder), String(spawnSync(process.execPath, ['-e', '']).pid));
    Object.assign(npms, { asked: [], code: 0, failing: 'rebuild' });
    try {
      expect(await npm(folder, 'install', 'why', () => {})).toBe(true);
      expect(npms.asked!.map(([, args]) => args[0])).toEqual(['install', 'rebuild']);
    } finally {
      Object.assign(npms, { asked: null, failing: '' });
    }
  });

  it('is told why when no lock can be put into it, and no npm is begun', async () => {
    const said: string[] = [];
    Object.assign(npms, { asked: [], code: 0 });
    try {
      expect(await npm(path.join(REPO, 'package.json', 'install'), 'install', 'why', (line) => said.push(line))).toBe(false);
      expect([npms.asked, said]).toEqual([[], [expect.stringMatching(/^npm install cannot run: E\w+: /)]]);
    } finally {
      npms.asked = null;
    }
  });

  it.each<[end: string, more: number]>([
    ['gives the lock back', 0], ['is ended midway', 1],
  ])('has a session that comes while npm is at work wait by itself, so nothing is left of one that is ended: when that npm %s, it starts %i more', async (end, more) => {
    const folder = tempDir('install');
    const first = execFile(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)']);
    putFile(npmLock(folder), String(first.pid));
    vi.stubEnv('MEMORY_BANK_CONFIG_DIR', tempDir('config'));
    Object.assign(npms, { asked: [], code: 0 });
    try {
      const comes = npmThatGoesOn(folder, 'install', 'why', () => {});
      await sleep(1_000);
      expect(npms.asked).toEqual([]);
      if (more === 0) fs.rmSync(npmLock(folder)); else first.kill('SIGKILL');
      expect(await comes).toBe(true);
      expect(npms.asked!.map(([, args]) => args)).toEqual(Array(more).fill([path.join(REPO, 'scripts', 'deps-heal.js'), folder, 'install', 'why']));
    } finally {
      npms.asked = null;
      first.kill('SIGKILL');
    }
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('has npm end too when %s ends the one that runs it, as an update does with those of older versions: the next one would not be alone', async (signal) => {
    const [folder, bin] = [tempDir('install'), tempDir('bin')];
    const noted = path.join(folder, 'pid');
    fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\necho $$ > pid\nexec /bin/sleep 600\n', { mode: 0o755 });
    const one = execFile(process.execPath, [path.join(REPO, 'scripts', 'deps-heal.js'), folder], { env: { PATH: bin, MEMORY_BANK_CONFIG_DIR: tempDir('config') } });
    const ended = new Promise((resolve) => { one.on('exit', resolve); });
    await vi.waitFor(() => expect(fs.existsSync(noted) && fs.readFileSync(noted, 'utf8')).toMatch(/^\d+\n$/), { timeout: 60_000 });
    const pid = Number(fs.readFileSync(noted, 'utf8'));
    try {
      one.kill(signal);
      expect(await ended).toBe(143);
      await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 10_000 });
    } finally {
      try { process.kill(pid, 'SIGKILL'); } catch { /* it has ended */ }
    }
  });

  it('is told at once that there is no npm: the time limit of one that could not be started keeps nobody', () => {
    const { status, stderr } = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'deps-heal.js'), tempDir('install')], {
      env: { PATH: '/nowhere', MEMORY_BANK_CONFIG_DIR: tempDir('config') }, encoding: 'utf8', timeout: 100_000,
    });
    expect([status, stderr]).toEqual([1, expect.stringMatching(/running npm install \(a dependency is missing\)[^]*npm install FAILED/)]);
  });

  it('takes over what was said before once it is whole: the sessions that began meanwhile could not, and nobody knows when another one begins', async () => {
    const m = machine();
    putFile(path.join(m.projects, '-p', '00000001-0000-4000-8000-000000000000.jsonl'), turn('a question', 'an answer'));
    const install = tempDir('install');
    for (const part of ['dist', 'scripts', 'package.json']) fs.cpSync(path.join(REPO, part), path.join(install, part), { recursive: true });
    const bin = tempDir('bin');
    fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\nexec ln -s "${path.join(REPO, 'node_modules')}" node_modules\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `--import "${pathToFileURL(path.join(REPO, 'test/kit/child.mjs'))}"` };
    expect(spawnSync(process.execPath, [path.join(install, 'scripts', 'deps-heal.js'), install], { env, timeout: 100_000 }).status).toBe(0);
    await vi.waitFor(() => expect(jsonLines(path.join(m.index, 'logs', 'sync.jsonl'))).toMatchObject([{ action: 'ran', indexed: 1, summarized: 0 }]), { timeout: 60_000, interval: 250 });
  });

  it('from npm itself has its database module compiled when that does not load, and only then', () => {
    const { postinstall } = JSON.parse(read('package.json')).scripts as Record<string, string>;
    const bin = tempDir('bin');
    fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\necho "npm $*"\n', { mode: 0o755 });
    for (const [module, runs] of [['module.exports = class {};', ''], [`module.exports = class { constructor() { throw new Error(${JSON.stringify(abiError(9))}); } };`, 'npm rebuild better-sqlite3\n'], [null, 'npm rebuild better-sqlite3\n']] as const) {
      const folder = tempDir('install');
      if (module) putFile(path.join(folder, 'node_modules/better-sqlite3/index.js'), module);
      const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', postinstall], { cwd: folder, encoding: 'utf8', env: { PATH: `${bin}:${path.dirname(process.execPath)}:/bin:/usr/bin` } });
      expect([status, stdout, stderr]).toEqual([0, runs, '']);
    }
  });
});
