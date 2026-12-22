/** `take` says whether it is done with what it got; what it is not done with comes again, with what was added meanwhile. */
export function whenQuiet(take, { quietMs, longestMs }) {
    const waiting = new Set();
    let firstAt = 0;
    let timer;
    let isTaking = false;
    let isStopped = false;
    const put = (item) => {
        if (waiting.size === 0)
            firstAt = Date.now();
        waiting.add(item);
    };
    const arm = () => {
        clearTimeout(timer);
        if (isStopped || isTaking || waiting.size === 0)
            return;
        timer = setTimeout(() => void handOver(), Math.max(0, Math.min(quietMs, firstAt + longestMs - Date.now()))).unref();
    };
    const handOver = async () => {
        const items = [...waiting];
        waiting.clear();
        isTaking = true;
        const isDone = await take(items).catch(() => false);
        isTaking = false;
        if (!isDone)
            items.forEach(put);
        arm();
    };
    return {
        add: (item) => { put(item); arm(); },
        stop: () => { isStopped = true; clearTimeout(timer); },
    };
}
