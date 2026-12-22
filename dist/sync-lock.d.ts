import { type LockResult } from './pid-lock.js';
/** One sync at a time, for the home folder and not for the index: it is the processor that two of them would share. */
export declare const takeSyncLock: () => LockResult;
