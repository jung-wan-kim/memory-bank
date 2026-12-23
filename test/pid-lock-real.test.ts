import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fc from 'fast-check';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { takeLock } from '../src/pid-lock.js';
import { explore, fsModule } from './kit/interleave.js';
import { forAll } from './kit/property.js';
import { tempDir } from './kit/world.js';

/**
 * test/pid-lock.test.ts runs the lock on a file system in memory. These two say that it stands for the real one:
 * the same operations have the same outcome on both, and real processes that start together exclude each other.
 */
type Call = [string, ...unknown[]];
const file = fc.constantFrom('/r/a', '/r/b', '/r/a/pid', '/r/b/pid');
const call: fc.Arbitrary<Call> = fc.oneof(
  fc.tuple(fc.constant('writeFileSync'), file, fc.constantFrom('1', '22'), fc.constantFrom({}, { flag: 'wx' })),
  fc.tuple(fc.constantFrom('linkSync', 'renameSync'), file, file).filter(([, a, b]) => a !== b && !b.startsWith(`${a}/`)),
  fc.tuple(fc.constantFrom('readFileSync', 'existsSync', 'unlinkSync'), file).map(([op, f]) => (op === 'readFileSync' ? [op, f, 'utf8'] : [op, f])),
  // Not rmSync of what is in a lock: nobody does it, and where the lock is no directory Node 22 throws and Node 24 does not.
  fc.constantFrom('mkdirSync /r/a', 'mkdirSync /r/a/pid', 'mkdirSync /r/b/pid', 'rmSync /r/a', 'rmSync /r/b').map((c) => [...c.split(' '), { recursive: true, force: true }]),
  fc.tuple(fc.constantFrom('mkdirSync', 'statSync'), file),
  fc.tuple(fc.constant('appendFileSync'), file, fc.constant('3')),
) as fc.Arbitrary<Call>;

function outcomes(calls: Call[], on: Record<string, (...args: unknown[]) => unknown>, root: string): unknown[] {
  return calls.map(([op, ...args]) => {
    try {
      const value = on[op](...args.map((a) => (typeof a === 'string' && a.startsWith('/r') ? root + a.slice(2) : a)));
      return op === 'statSync' ? (value as fs.Stats).isDirectory() : op === 'mkdirSync' ? null : value ?? null;
    } catch (error) {
      return process.platform === 'darwin' ? (error as NodeJS.ErrnoException).code : 'fails'; // of two reasons Linux may name the other one
    }
  });
}

describe('the lock on a real disk', () => {
  forAll('file operations have the same outcome in memory and on the disk', [fc.array(call, { maxLength: 12 })], async (calls) => {
    let inMemory: unknown;
    await explore({ files: { '/r': null }, processes: [{ pid: 1, run: () => outcomes(calls, fsModule as never, '/r') }],
      atEnd: ({ done, files }) => { inMemory = [done.get(1), Object.keys(files).sort()]; } });
    const root = tempDir('fs');
    const real = outcomes(calls, fs as never, root);
    const left = ['/r', ...(fs.readdirSync(root, { recursive: true }) as string[]).map((f) => `/r/${f}`)].sort();
    expect(inMemory).toEqual([real, left]);
  }, { runs: 500, examples: [[[['writeFileSync', '/r/a', '1', {}], ['linkSync', '/r/a', '/r/b'], ['writeFileSync', '/r/a', '22', {}], ['readFileSync', '/r/b', 'utf8']]]] });

  it('that a process of another user has is not free, unless that began after the lock was written', () => {
    const lock = path.join(tempDir('lock'), 'l');
    const isFree = [0, Date.now()].map((writtenAt) => {
      fs.writeFileSync(lock, '1'); // the first process there is
      fs.utimesSync(lock, writtenAt / 1000, writtenAt / 1000);
      return takeLock(lock).acquired;
    });
    expect(isFree).toEqual([true, false]);
  });
  it('that a process has which ended, and whose parent never asks for it, is free', async () => {
    const parent = spawn('sh', ['-c', 'sleep 1 & echo $!; exec sleep 60']); // the shell would collect one that ends before it is replaced
    onTestFinished(() => { parent.kill(); });
    const lock = path.join(tempDir('lock'), 'l');
    fs.writeFileSync(lock, String((await once(parent.stdout, 'data'))[0]));
    await vi.waitFor(() => expect(takeLock(lock).acquired).toBe(true), { timeout: 10_000 });
  });

  it.each([false, true])('eight processes that find the same dead lock hold it one after the other (directory: %s)', async (directory) => {
    const dir = tempDir('lock');
    const lock = path.join(dir, 'l');
    if (directory) fs.mkdirSync(lock);
    fs.writeFileSync(directory ? path.join(lock, 'pid') : lock, '99999999');
    const at = Date.now() + 1000;
    const source = `
      import { takeLock } from ${JSON.stringify(path.resolve(__dirname, '../dist/pid-lock.js'))};
      while (Date.now() < ${at});
      const lock = takeLock(${JSON.stringify(lock)}, { directory: ${directory} });
      const from = Date.now();
      if (lock.acquired) { while (Date.now() < from + 100); console.log(JSON.stringify([from, Date.now()])); lock.release(); }
      else if (lock.problem) throw new Error(lock.problem);`;
    const ran = await Promise.all(Array.from({ length: 8 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', source])));
    const held = ran.filter(({ stdout }) => stdout).map(({ stdout }) => JSON.parse(stdout) as [number, number]).sort((a, b) => a[0] - b[0]);
    expect(held.length).toBeGreaterThan(0);
    held.slice(1).forEach(([from], i) => expect(from).toBeGreaterThanOrEqual(held[i][1]));
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
