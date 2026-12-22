import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('node:fs', async () => (await import('./kit/interleave.js')).fsModule);
vi.mock('node:net', async () => (await import('./kit/interleave.js')).netModule);
vi.mock('node:child_process', async () => (await import('./kit/interleave.js')).processModule);
import fs from 'node:fs';
import net from 'node:net';
import { takeLock } from '../src/pid-lock.js';
import { startSharedServer } from '../src/shared-server-core.js';
import { removeIfDead } from '../src/unix-socket.js';
import { explore, note, takesConnections, type View } from './kit/interleave.js';

const SOCKET = '/run/s.sock';
const PID = '/run/s.pid';
const NOW = 1_000_000_000;
const LONG_AGO = NOW - 100_000;
/** What every world here begins with. */
const WORLD = { writtenAt: LONG_AGO, nowMs: NOW };
const IDLE_MS = 600_000;
const socketOf = (pid: number): string => `socket ${pid}`;

/** The looks a server takes at itself, which the clock would bring about. Its end is brought about by the test, a pause is over at once. */
let looks: Array<() => void> = [];
let duringPause = (): void => {};
beforeEach(() => {
  duringPause = () => {};
  vi.stubGlobal('setInterval', (look: () => void) => { looks.push(look); return 0; });
  vi.stubGlobal('clearInterval', () => {});
  vi.stubGlobal('setTimeout', (go: () => void, ms: number) => {
    if (ms !== IDLE_MS) {
      duringPause();
      queueMicrotask(go);
    }
    return { unref: () => {} };
  });
});

/** What src/shared-server.ts does from its start to its end; between them it looks at itself once. */
const server = (pid: number) => ({ pid, run: async () => {
  looks = [];
  const name = takeLock(PID);
  if (!name.acquired) return 'aside';
  note('starts');
  let gone = false;
  const releaseName = (): void => {
    if (gone) return;
    gone = true;
    note('gives the name up');
    name.release();
  };
  const createServer = (): never => { throw new Error('no session comes'); };
  const running = await startSharedServer({
    socketPath: SOCKET, identity: 'i', version: '1', idleMs: IDLE_MS, tickMs: 1, retireGraceMs: IDLE_MS, createServer, releaseName,
    staleReason: () => null, onStop: () => {}, log: () => {},
  });
  if (!running) {
    name.release();
    return 'aside';
  }
  note('serves');
  note('looks');
  looks[0]();
  note('ends');
  running.close();
  return 'served';
} });
/** Somebody clears the folder by hand. */
const cleaner = { pid: 50, run: () => { try { fs.unlinkSync(SOCKET); note('cleaned'); } catch { /* nothing there */ } } };

const when = ({ notes }: View, pid: number, what: string): number => notes.findIndex(([p, w]) => p === pid && w === what);
/** The servers that have the name as far as they know. */
const serving = (view: View): number[] => [...new Set(view.notes.map(([pid]) => pid))]
  .filter((pid) => when(view, pid, 'serves') >= 0 && when(view, pid, 'gives the name up') < 0 && when(view, pid, 'ends') < 0 && !view.dead.includes(pid));

/** Of the servers that started after a moment of the notes. */
const oneOwner = (since: (view: View) => number = () => -1) => (view: View): void => {
  const owners = serving(view).filter((pid) => when(view, pid, 'starts') > since(view));
  if (owners.length > 1) throw new Error(`${owners.join(' and ')} have the name`);
  for (const pid of owners) {
    if (view.files[SOCKET] !== socketOf(pid)) throw new Error(`the socket of ${pid} was taken away: ${view.files[SOCKET]}`);
    if (view.files[PID] !== `${pid}`) throw new Error(`the pid file says ${view.files[PID]}, not ${pid}`);
  }
};

describe('the name of the shared server, in every order in which processes can meet', () => {
  it.each<[string, View['files']]>([
    ['nothing', {}], ['the socket of a server that was killed', { [SOCKET]: socketOf(9), [PID]: '9' }],
    ['a killed server that had not listened yet', { [SOCKET]: 'socket 9 bound', [PID]: '9' }],
  ])('after %s: one server has it, the pid file names that one, and nobody takes away the socket of another', async (_, files) => {
    const start = { ...WORLD, check: oneOwner() };
    const two = { ...start, files: { '/run': null, ...files }, processes: [server(11), server(12)] };
    const { states } = await explore({ ...two, atEnd: ({ done, files: left }) => {
      expect([...done.values()]).toContain('served');
      expect(left).toEqual({ '/run': null });
    } });
    expect(states).toBeGreaterThan(100);
    // One is killed between any two steps: the next one gets the name.
    const leftBehind = new Map<string, View['files']>();
    await explore({ ...two, crashes: 1, atEnd: ({ files: left }) => { leftBehind.set(JSON.stringify(left), left); } });
    for (const left of leftBehind.values()) {
      await explore({ ...start, files: left, processes: [server(13)], atEnd: ({ done }) => { expect(done.get(13)).toBe('served'); } });
    }
  }, 600_000);

  it('a server whose socket file is gone gives the name up, and does not take the one of its successor with it', async () => {
    const cleaned = (view: View): number => (when(view, 50, 'cleaned') < 0 ? Infinity : when(view, 50, 'cleaned'));
    let successors = 0;
    const atEnd = (view: View): void => {
      for (const pid of [11, 12]) {
        const lost = when(view, 50, `took the socket of ${pid}`);
        const isSeen = lost >= 0 && lost < when(view, pid, 'looks');
        if (isSeen && when(view, pid, 'gives the name up') > when(view, pid, 'ends')) throw new Error(`${pid} looked, and kept the name it had lost`);
      }
      if ([11, 12].some((pid) => when(view, pid, 'starts') > cleaned(view)) && [11, 12].every((pid) => view.done.get(pid) === 'served')) successors++;
    };
    await explore({ ...WORLD, files: { '/run': null }, processes: [server(11), cleaner, server(12)], check: oneOwner(cleaned), atEnd });
    expect(successors).toBeGreaterThan(0);
  }, 600_000);

  const refusal = 'something that is not a socket has the name of the socket';
  it.each([
    ['a file', 'text', refusal], ['a folder', null, refusal], ['the socket of a server that has lost its pid file', socketOf(77), 'aside'],
  ])('%s that has the name is left alone', async (_, text, outcome) => {
    const starting = { pid: 11, run: () => server(11).run().catch((error: Error) => error.message) };
    await explore({ files: { '/run': null, [SOCKET]: text }, alive: { 77: 0 }, processes: [starting], atEnd: ({ done, files }) => {
      expect([done.get(11), files[SOCKET]]).toEqual([outcome, text]);
    } });
  });
});

describe('a socket file nobody listens on is removed, and no other', () => {
  /** Remove what is dead there, and then make one's own, as the inject daemon does. */
  const taker = (pid: number) => ({ pid, run: async () => {
    const lock = takeLock(`${SOCKET}.lock`);
    if (!lock.acquired || !(await removeIfDead(SOCKET, 2_000))) return 'left';
    if (await new Promise((resolve) => { net.createServer().once('error', () => resolve(false)).listen(SOCKET, () => resolve(true)); })) note('serves');
    return 'removed';
  } });
  const theirs = (view: View): void => {
    for (const pid of serving(view)) if (view.files[SOCKET] !== socketOf(pid)) throw new Error(`the socket of ${pid} was removed`);
  };

  it.each<[string, string | null, number, string]>([
    ['a dead one', socketOf(9), LONG_AGO, 'removed'], ['a dead one from a clock that was ahead', socketOf(9), NOW + 10_800_000, 'removed'],
    ['a new one', socketOf(9), NOW - 1_000, 'left'], ['a file', 'text', LONG_AGO, 'left'], ['a folder', null, LONG_AGO, 'left'],
  ])('%s, with two processes at it in every order', async (_, text, writtenAt, outcome) => {
    const atEnd = ({ done, files }: View & { done: Map<number, unknown> }): void => {
      expect([...done.values()].filter((how) => how === 'removed')).toHaveLength(outcome === 'removed' ? 1 : 0);
      if (outcome === 'left') expect(files[SOCKET]).toBe(text);
    };
    await explore({ files: { '/run': null, [SOCKET]: text }, writtenAt, nowMs: NOW, processes: [taker(11), taker(12)], check: theirs, atEnd });
  }, 600_000);

  const anew = (): void => {
    fs.unlinkSync(SOCKET);
    fs.writeFileSync(SOCKET, 'socket 20 bound');
  };
  it.each<[string, () => void, string]>([
    ['nothing happens', () => {}, 'removed'], ['its server, whose queue was full, takes connections again', () => takesConnections(SOCKET, 20), 'left'],
    ['a server that does not listen yet has taken the name', anew, 'left'], ['somebody removes it', () => fs.unlinkSync(SOCKET), 'left'],
  ])('one that refuses, when in the second between the two looks %s', async (_, happens, outcome) => {
    duringPause = happens;
    const files = { '/run': null, [SOCKET]: 'socket 20 bound' };
    await explore({ ...WORLD, files, alive: { 20: 0 }, processes: [taker(11)], atEnd: ({ done }) => { expect(done.get(11)).toBe(outcome); } });
  });
});
