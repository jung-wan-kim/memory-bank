import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { whenQuiet } from '../src/when-quiet.js';
import { useClock } from './kit/clock.js';

const QUIET = 2;
const LONGEST = 5;
type Second = '' | 'a' | 'b';
/** How long a call takes and whether it is done with what it got. */
type Call = [seconds: number, isDone: boolean];

const all = <T>(choices: readonly T[], length: number): T[][] =>
  (length === 0 ? [[]] : all(choices, length - 1).flatMap((rest) => choices.map((choice) => [...rest, choice])));

beforeEach(useClock);
afterEach(() => { vi.useRealTimers(); });

/** Nothing here waits for more than promises, so the event loop need not turn between two timers. */
async function seconds(n: number): Promise<void> {
  const end = Date.now() + n * 1000;
  let over = false;
  setTimeout(() => { over = true; }, n * 1000);
  while (!over || Date.now() < end) {
    for (let i = 0; i < 8; i++) await null;
    vi.advanceTimersToNextTimer();
  }
  for (let i = 0; i < 8; i++) await null;
}

/** What is wrong with the way one course of additions and calls goes. */
async function faultsOf(course: Second[], calls: Call[]): Promise<string[]> {
  const faults: string[] = [];
  const started = Date.now();
  const now = (): number => (Date.now() - started) / 1000;
  const added: Array<{ item: string; at: number }> = [];
  const taken: Array<{ items: string[]; at: number; until: number; isDone: boolean; before: typeof added }> = [];
  const queue = whenQuiet(async (items) => {
    const [length, isDone] = calls[taken.length] ?? [0, true];
    if (taken.some(({ until }) => until > now())) faults.push('two calls at a time');
    taken.push({ items, at: now(), until: now() + length, isDone, before: [...added] });
    if (length > 0) await new Promise((resolve) => { setTimeout(resolve, length * 1000); });
    if (!isDone && length > 1) throw new Error('a call may also fail');
    return isDone;
  }, { quietMs: QUIET * 1000, longestMs: LONGEST * 1000 });

  for (const item of course) {
    if (item) {
      added.push({ item, at: now() });
      queue.add(item);
    }
    await seconds(1);
  }
  await seconds(60);
  for (const each of added) {
    const after = taken.filter((call) => call.before.includes(each) && call.items.includes(each.item));
    if (!after.at(-1)?.isDone) faults.push(`${each.item} is lost`);
    const free = Math.max(each.at, ...taken.filter((call) => call.at < each.at).map((call) => call.until));
    if (!(after[0]?.at <= free + LONGEST)) faults.push(`${each.item} waited too long`);
  }
  for (const { items, at, before } of taken) {
    const waited = at - Math.min(...before.filter(({ item }) => items.includes(item)).map((one) => one.at));
    if (at - before.at(-1)!.at < QUIET && waited < LONGEST) faults.push('called while things were being added');
    if (new Set(items).size < items.length) faults.push('an item twice in one call');
  }
  if (taken.length > added.length + calls.filter(([, isDone]) => !isDone).length) faults.push('called for nothing');
  if (vi.getTimerCount() > 0) faults.push('it does not end');
  queue.stop();
  return faults;
}

it('what is added is handed over when it is quiet or has waited long, one call at a time, until it is done: every course of six seconds and two calls', async () => {
  const wrong: unknown[] = [];
  for (const later of all<Second>(['', 'a', 'b'], 5)) {
    for (const calls of all<Call>([[0, true], [1, false], [4, true], [4, false]], 2)) {
      const faults = await faultsOf(['a', ...later], calls);
      if (faults.length > 0) wrong.push({ later, calls, faults });
    }
  }
  expect(wrong.slice(0, 3)).toEqual([]);
}, 60_000);

it('nothing is handed over after the end', async () => {
  for (const at of [0, 1, 2, 3]) {
    const take = vi.fn(async () => { await new Promise((resolve) => { setTimeout(resolve, 1000); }); return false; });
    const queue = whenQuiet(take, { quietMs: 1500, longestMs: 5000 });
    queue.add('a');
    await seconds(at);
    const before = take.mock.calls.length;
    queue.stop();
    queue.add('b');
    await seconds(60);
    expect(take.mock.calls.length).toBe(before);
  }
});
