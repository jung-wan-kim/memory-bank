import { describe, it, expect, vi } from 'vitest';
vi.mock('node:fs', async () => (await import('./kit/interleave.js')).fsModule);
vi.mock('node:child_process', async () => (await import('./kit/interleave.js')).processModule);
import { explore, note, type View } from './kit/interleave.js';
import { takeLock } from '../src/pid-lock.js';

const LOCK = '/run/l';
const NOW = 1_000_000_000;
const worker = (directory: boolean) => (pid: number) => ({ pid, run: () => {
  const lock = takeLock(LOCK, { directory });
  if (!lock.acquired) return lock.problem ?? 'aside';
  note('in');
  note('out');
  lock.release();
  return 'worked';
} });

function exclusive({ notes, dead }: View): void {
  const inside = new Set<number>();
  for (const [pid, what] of notes) if (what === 'in') inside.add(pid); else inside.delete(pid);
  for (const pid of dead) inside.delete(pid);
  if (inside.size > 1) throw new Error('two processes hold the lock');
}

type Files = View['files'];
const lockWith = (directory: boolean, text: string): Files => (directory ? { [LOCK]: null, [`${LOCK}/pid`]: text } : { [LOCK]: text });
const unnamed = (directory: boolean): Files => ({ [LOCK]: directory ? null : '' });

/** What an earlier process may have left. */
const leftovers = (directory: boolean): Array<[string, Files]> => {
  const by = (text: string): Files => lockWith(directory, text);
  return [
    ['nothing', {}],
    ['a lock of a dead process', by('99')],
    ['a lock an older build never wrote its pid to', unnamed(directory)],
    ['a lock whose pid was given to another process', by('{"pid":77,"version":"1.9.0"}')],
    ['a takeover a dead process left unfinished', { ...by('99'), [`${LOCK}.takeover-99`]: '98' }],
  ];
};

describe.each([['file', false], ['directory', true]])('a lock that is a %s: every order in which processes can meet', (_, directory) => {
  const process = worker(directory);
  it.each(leftovers(directory))('after %s', async (_name, files) => {
    const start = { files: { '/run': null, ...files }, writtenAt: NOW - 100_000, nowMs: NOW, alive: { 77: NOW - 5_000 }, check: exclusive };
    // Nobody dies: one of them always gets to work, and nothing is left behind.
    await explore({ ...start, processes: [process(11), process(12)], atEnd: ({ done, files: left }) => {
      expect([...done.values()]).toContain('worked');
      expect(Object.keys(left)).toEqual(['/run']);
    } });
    // One dies between any two steps: still never two at once, and the next process that comes gets to work.
    const left = new Map<string, Files>();
    await explore({ ...start, processes: [process(11), process(12)], crashes: 1, atEnd: ({ files: f }) => { left.set(JSON.stringify(Object.entries(f).sort()), f); } });
    for (const f of left.values()) {
      await explore({ ...start, files: f, processes: [process(13)], atEnd: ({ done }) => { expect(done.get(13)).toBe('worked'); } });
    }
  });

  it('left behind while the clock was ahead: the next one gets it all the same', async () => {
    for (const files of [lockWith(directory, '99'), unnamed(directory)]) {
      await explore({ files: { '/run': null, ...files }, writtenAt: NOW + 10_800_000, nowMs: NOW, processes: [process(13)],
        atEnd: ({ done }) => { expect(done.get(13)).toBe('worked'); } });
    }
  });

  it.each([
    ['another process', lockWith(directory, '77'), NOW - 1_000],
    ['an older build that is about to write its pid', unnamed(directory), NOW - 1_000],
  ])('held by %s: nobody gets it and it stays as it is', async (_name, files, writtenAt) => {
    await explore({ files: { '/run': null, ...files }, writtenAt, nowMs: NOW, alive: { 77: NOW - 5_000 }, processes: [process(11), process(12)],
      atEnd: ({ done, files: left }) => {
        expect([...done.values()]).toEqual(['aside', 'aside']);
        expect(left).toEqual({ '/run': null, ...files });
      } });
  });
});
