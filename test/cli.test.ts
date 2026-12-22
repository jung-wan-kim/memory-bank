/** The commands people type: which program each one is, from wherever it is called, and what it does with words it does not know. */
import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as fc from 'fast-check';
import { boundedCount, parseCliArgs } from '../src/cli-args.js';
import { initDatabase } from '../src/db.js';
import { forAll } from './kit/property.js';
import { addTurn } from './kit/rows.js';
import { machine, REPO, tempDir } from './kit/world.js';

describe('arguments', () => {
  const VALUES = ['--db', '--limit'];
  const FLAGS = ['--dry-run', '--yes'];
  const word = fc.constantFrom('x', '/a=b.db', '', '-', '0', 'dry-run', '--other', '--dbx');
  const anyArgument = fc.oneof(fc.constantFrom(...VALUES, ...FLAGS), fc.tuple(fc.constantFrom(...VALUES, ...FLAGS, '--other'), word).map((pair) => pair.join('=')), word);
  forAll('are taken as they were meant or not at all: one that is not known, lacks its value or comes twice is an error that names it', [fc.array(anyArgument, { maxLength: 6 })], (argv) => {
    const [values, flags]: [Record<string, string>, Set<string>] = [{}, new Set()];
    let wrong: string | undefined;
    for (let i = 0; i < argv.length && wrong === undefined; i++) {
      const [, name, value] = /^([^=]*)(?:=([^]*))?$/.exec(argv[i])!;
      if (VALUES.includes(name)) {
        const given = value ?? (argv[i + 1]?.startsWith('--') ? '' : argv[++i]);
        if (!given || Object.hasOwn(values, name)) wrong = name; else values[name] = given;
      } else if (!FLAGS.includes(name) || value !== undefined) wrong = argv[i];
      else if (flags.has(name)) wrong = name;
      else flags.add(name);
    }
    const parse = (): unknown => parseCliArgs(argv, { values: VALUES, flags: FLAGS });
    if (wrong === undefined) expect(parse()).toEqual({ values, flags }); else expect(parse).toThrow(wrong || /^unknown argument: $/);
  }, { runs: 1000 });

  forAll('that count are digits, and no more than the most there may be', [fc.oneof(fc.nat(99).map(String), fc.constantFrom('', '1.5', '-1', '1e3', ' 4', '4x', '٣')), fc.nat(20), fc.nat(50)], (raw, fallback, cap) => {
    expect(boundedCount(raw, fallback, cap)).toBe(Math.min(/^[0-9]+$/.test(raw) ? parseInt(raw, 10) : fallback, cap));
    expect(boundedCount(undefined, fallback, cap)).toBe(Math.min(fallback, cap));
  });
});

/** What a program of cli/ says. `input` is typed. */
const run = (program: string, args: string[], env: NodeJS.ProcessEnv, input = ''): Promise<{ status: unknown; out: string; err: string }> => new Promise((resolve) => {
  const child = execFile(process.execPath, [program, ...args], { env, encoding: 'utf8', timeout: 60_000 }, (error, out, err) => resolve({ status: error ? error.code ?? error.signal : 0, out, err }));
  child.stdin!.end(input);
});
const onNewMachine = (): NodeJS.ProcessEnv => { machine(); return { ...process.env }; };

/** Every command with its arguments, how its help begins, how it ends on a computer that has nothing yet, and with what. */
const COMMANDS: Array<[args: string[], help: RegExp, status: number, says: RegExp]> = [
  [['sync'], /^\nUsage: memory-bank sync/, 0, /✅ Sync complete![^]*Indexed: 0/],
  [['sync', '--background'], /^\nUsage: memory-bank sync/, 0, /^Sync skipped - MEMORY_BANK_SESSION_START_SPAWN=0/],
  [['index'], /^index-conversations - /, 0, /Indexing complete! Conversations: 0/],
  [['index', '--cleanup'], /^index-conversations - /, 0, /already processed/],
  [['index', '--session', 'no-such-session'], /^index-conversations - /, 0, /no-such-session/],
  [['index', '--verify'], /^index-conversations - /, 0, /Index is healthy/],
  [['index', '--repair'], /^index-conversations - /, 0, /No issues to repair/],
  [['search', 'words'], /^\nUsage: memory-bank search/, 1, /There is no conversation index yet/],
  [['show', 'none.jsonl'], /^\nUsage: memory-bank show/, 1, /ENOENT/],
  [['stats'], /^\nUsage: memory-bank stats/, 0, /Total Conversations: 0/],
  [['analyze'], /^\nUsage: memory-bank analyze/, 0, /^# Conversation History Analysis/],
  [['tag'], /^\nUsage: memory-bank tag/, 0, /^\nUsage: memory-bank tag/],
  [['tags'], /^\nUsage: memory-bank tag/, 0, /^No tags yet/],
];

describe('memory-bank', () => {
  const CLI = path.join(REPO, 'cli/memory-bank.js');
  it('has these commands: each says what it is for, and does what it can on a new computer', async () => {
    const { out } = await run(CLI, [], process.env);
    expect(await run(CLI, ['--help'], process.env)).toMatchObject({ status: 0, out });
    for (const [[name]] of COMMANDS) expect(out).toMatch(new RegExp(`^  (tag, )?${name}\\b`, 'm'));
    expect(await run(CLI, ['serach'], process.env)).toEqual({ status: 1, out: '', err: 'Unknown command: serach\nTry: memory-bank --help\n' });
    await Promise.all(COMMANDS.map(async ([args, help, status, says]) => {
      const env = { ...onNewMachine(), MEMORY_BANK_SESSION_START_SPAWN: '0' };
      const [asked, done] = [await run(CLI, [...args, '--help'], env), await run(CLI, args, env)];
      expect([args, asked.status, asked.out]).toEqual([args, 0, expect.stringMatching(help)]);
      expect([args, done.status, done.out + done.err]).toEqual([args, status, expect.stringMatching(says)]);
      expect(done.err, 'no trace of the program').not.toMatch(/\n\s+at /);
    }));
  }, 120_000);

  forAll('is the same program through any chain of links to it, as npm makes them', [
    fc.constantFrom(['memory-bank.js', 'stats'], ['memory-bank.js', 'index', '--verify'], ['index-conversations.js', '--verify'], ['search-conversations.js', '--help']), fc.array(fc.boolean(), { maxLength: 4 }),
  ], async ([program, ...args], links) => {
    let file = path.join(REPO, 'cli', program);
    for (const isRelative of links) {
      const link = path.join(tempDir('bin'), 'memory-bank');
      fs.symlinkSync(isRelative ? path.relative(fs.realpathSync(path.dirname(link)), file) : file, link);
      file = link;
    }
    const env = onNewMachine();
    expect(await run(file, args, env)).toEqual(await run(path.join(REPO, 'cli', program), args, env));
  }, { runs: 8, timeout: 60_000 });

  const unknown = fc.constantFrom('--prune-mising', '--yse', '--no-summary', '--concurrency=0', '--concurrency', '-c17', 'words', '--yes=1');
  forAll('index stops at a word it does not know before it opens anything, and says which it knows', [fc.constantFrom('', '--cleanup', '--verify', '--repair', '--session', '--rebuild'), unknown], async (command, word) => {
    const env = onNewMachine();
    const { status, err } = await run(CLI, ['index', ...(command ? [command] : []), ...(command === '--session' ? ['x'] : []), word], env, 'yes\n');
    expect([status, err]).toEqual([1, expect.stringMatching(/^Error: .*\nAccepted for [\w-]+: .*--concurrency <n>\n$/)]);
    expect(err).toContain(word.split('=')[0]);
    expect(fs.readdirSync(env.MEMORY_BANK_CONFIG_DIR!)).toEqual(['home']);
  }, { runs: 10, timeout: 60_000 });

  it('index --rebuild empties the index when "yes" is typed, and after anything else, or no answer, nothing', async () => {
    for (const [typed, args, isDone] of [['yes\n', [], true], ['YES \n', ['--yes'], true], ['y\n', [], false], ['\n', ['--yes'], false], ['', ['--yes'], false]] as const) {
      const env = onNewMachine();
      const db = initDatabase();
      addTurn(db, { archivePath: '/gone.jsonl' });
      const { status, out } = await run(CLI, ['index', '--rebuild', '--allow-index-loss', ...args], env, typed);
      expect([typed, status, out]).toEqual([typed, 0, expect.stringMatching(isDone ? /Cleared 1 exchanges/ : /Are you sure\? \[yes\/NO\]: Cancelled\n$/)]);
      expect(db.prepare('SELECT count(*) FROM exchanges').pluck().get()).toBe(isDone ? 0 : 1);
      db.close();
    }
  }, 60_000);
});
