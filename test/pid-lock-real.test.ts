import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import * as fc from 'fast-check';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  fc.tuple(fc.constantFrom('mkdirSync', 'rmSync'), file, fc.constantFrom({ recursive: true, force: true })),
  fc.tuple(fc.constant('mkdirSync'), file),
  fc.tuple(fc.constant('statSync'), file),
) as fc.Arbitrary<Call>;

function outcomes(calls: Call[], on: Record<string, (...args: unknown[]) => unknown>, root: string): unknown[] {
  return calls.map(([op, ...args]) => {
    try {
      const value = on[op](...args.map((a) => (typeof a === 'string' && a.startsWith('/r') ? root + a.slice(2) : a)));
      return op === 'statSync' ? (value as fs.Stats).isDirectory() : op === 'mkdirSync' ? null : value ?? null;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code;
    }
  });
}

describe('the lock on a real disk', () => {
  forAll('file operations have the same outcome in memory and on the disk', [fc.array(call, { maxLength: 12 })], async (calls) => {
    let inMemory: unknown;
    await explore({ files: { '/r': null }, processes: [{ pid: 1, run: () => outcomes(calls, fsModule as never, '/r') }],
      atEnd: ({ done, files }) => { inMemory = [done.get(1), Object.keys(files).sort()]; } });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-fs-'));
    const real = outcomes(calls, fs as never, root);
    const left = ['/r', ...(fs.readdirSync(root, { recursive: true }) as string[]).map((f) => `/r/${f}`)].sort();
    fs.rmSync(root, { recursive: true });
    expect(inMemory).toEqual([real, left]);
  }, { runs: 500 });

  it('that a process of another user has is not free, unless that began after the lock was written', () => {
    const lock = path.join(tempDir('lock'), 'l');
    const isFree = [0, Date.now()].map((writtenAt) => {
      fs.writeFileSync(lock, '1'); // the first process there is
      fs.utimesSync(lock, writtenAt / 1000, writtenAt / 1000);
      return takeLock(lock).acquired;
    });
    expect(isFree).toEqual([true, false]);
  });

  it.each([false, true])('eight processes that find the same dead lock hold it one after the other (directory: %s)', async (directory) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-lock-'));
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
    const held = (await Promise.all(Array.from({ length: 8 }, () => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}`))));
    })))).filter(Boolean).map((line) => JSON.parse(line) as [number, number]).sort((a, b) => a[0] - b[0]);
    expect(held.length).toBeGreaterThan(0);
    held.slice(1).forEach(([from], i) => expect(from).toBeGreaterThanOrEqual(held[i][1]));
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true });
  });
});
