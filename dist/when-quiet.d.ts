/** Hands over what was added, one call at a time: when nothing was added for `quietMs`, or `longestMs` after the first of it. */
export interface QuietQueue {
    add(item: string): void;
    /** Hand over nothing more. */
    stop(): void;
}
/** `take` says whether it is done with what it got; what it is not done with comes again, with what was added meanwhile. */
export declare function whenQuiet(take: (items: string[]) => Promise<boolean>, { quietMs, longestMs }: {
    quietMs: number;
    longestMs: number;
}): QuietQueue;
