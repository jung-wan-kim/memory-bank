/**
 * Take a process lock. `acquired: false` without `problem` = another
 * worker holds it or is taking it — it drains the whole backlog, so stepping
 * aside loses nothing. With `problem`, the lock could not be set up at all
 * (missing or read-only directory, a file system without hard links, two
 * unfinished takeovers): the worker must not run, and must say why.
 */
export declare function acquirePidLock(file: string): {
    acquired: boolean;
    problem?: string;
};
/** Remove the lock if this process holds it. */
export declare function releasePidLock(file: string): void;
