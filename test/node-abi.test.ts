/**
 * Programs that a host starts under whatever node comes first in its PATH, and installs that lack a module.
 * monotonicity-ok: the 14 examples that were here are now properties and tables over every program; each forAll() declares a test.
 */
import { describe, expect, it, vi } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import * as fc from 'fast-check';
import { candidateNodes, requiredNativeAbi, rerunWithInput } from '../src/node-abi.js';
import { npm } from '../src/npm.js';
import { DETACHED } from '../src/proc.js';
import { forAll } from './kit/property.js';
import { putFile, REPO, tempDir } from './kit/world.js';

/** What `spawn` is asked for while there is a list: such a program ends at once with this code. */
const { npms } = vi.hoisted(() => ({ npms: { asked: null as Array<[string, string[], Record<string, unknown>]> | null, code: 0 } }));
vi.mock('node:child_process', async (real) => {
  const all = await real<typeof import('node:child_process')>();
  return { ...all, spawn: (...args: Parameters<typeof all.spawn>) => {
    if (!npms.asked) return all.spawn(...args);
    npms.asked.push(args as never);
    const child = Object.assign(new EventEmitter(), { kill: () => true });
    setTimeout(() => child.emit('close', npms.code), 20);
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
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\n[ "$1" = -p ] && exec echo 999\nshift 2\nprintf '%s\\n' "$*" >> "$NOTES"\nFITS=1 exec "${process.execPath}" "$@"\n`, { mode: 0o755 });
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
    vi.restoreAllMocks();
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
      expect([first, ...others]).toEqual([code === 0, ...others.map(() => true)]);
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
