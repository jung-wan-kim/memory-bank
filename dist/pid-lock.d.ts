/**
 * One process at a time: a file (or a directory with a file `pid` in it) that names its owner.
 *
 * No step takes away what another process has just put there:
 *  - a lock appears with its owner's pid already in it, so nobody meets one without an owner;
 *  - a lock whose owner is gone is replaced only by the process that holds the claim on (that lock, that pid) and
 *    has read the pid again under it;
 *  - a claim is a lock of the same kind, so one whose owner died is taken over the same way.
 *
 * test/pid-lock.test.ts runs this code through every order in which processes can meet here, deaths included.
 */
export interface LockHolder {
    pid: number;
    text: string;
    ageMs: number;
}
export type LockResult = 
/** `wasLeft`: its last owner is gone and has not given it back, so what it did may be half done. */
{
    acquired: true;
    release: () => void;
    wasLeft?: true;
}
/** `problem`: the lock could not be set up at all, so the caller must not run and must say why. */
 | {
    acquired: false;
    holder?: LockHolder;
    problem?: string;
};
interface LockOptions {
    /** What the lock says. The first number in it is the pid. */
    text?: string;
    /** The form builds up to 1.10.0 use for a sync and a live-apply: they and this one keep each other out. */
    directory?: boolean;
}
/** Whether somebody has the lock now. For who only looks: it can be taken or given back the next moment. */
export declare function isHeld(lock: string): boolean;
/** Take the lock; the folder it goes in is made when it is not there. */
export declare function takeLock(lock: string, options?: LockOptions): LockResult;
export {};
