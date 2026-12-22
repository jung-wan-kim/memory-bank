/** Hands over what was added, one call at a time: when nothing was added for `quietMs`, or `longestMs` after the first of it. */
export interface QuietQueue {
  add(item: string): void;
  /** Hand over nothing more. */
  stop(): void;
}

/** `take` says whether it is done with what it got; what it is not done with comes again, with what was added meanwhile. */
export function whenQuiet(take: (items: string[]) => Promise<boolean>, { quietMs, longestMs }: { quietMs: number; longestMs: number }): QuietQueue {
  const waiting = new Set<string>();
  let firstAt = 0;
  let timer: NodeJS.Timeout | undefined;
  let isTaking = false;
  let isStopped = false;

  const put = (item: string): void => {
    if (waiting.size === 0) firstAt = Date.now();
    waiting.add(item);
  };
  const arm = (): void => {
    clearTimeout(timer);
    if (isStopped || isTaking || waiting.size === 0) return;
    timer = setTimeout(() => void handOver(), Math.max(0, Math.min(quietMs, firstAt + longestMs - Date.now()))).unref();
  };
  const handOver = async (): Promise<void> => {
    const items = [...waiting];
    waiting.clear();
    isTaking = true;
    const isDone = await take(items).catch(() => false);
    isTaking = false;
    if (!isDone) items.forEach(put);
    arm();
  };
  return {
    add: (item) => { put(item); arm(); },
    stop: () => { isStopped = true; clearTimeout(timer); },
  };
}
