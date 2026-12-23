/** A clock that tests move: hours pass in the time it takes to run what they bring about. */
import { vi } from 'vitest';

export const useClock = () => vi.useRealTimers().useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });

/** Everything that waits for nothing but its turn has run. */
export const settled = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/** Let time pass. Between two timers, everything the first one set off runs. */
export async function pass(ms: number): Promise<void> {
  let over = false;
  setTimeout(() => { over = true; }, ms);
  while (!over) {
    await settled();
    vi.advanceTimersToNextTimer();
  }
  await settled();
}
