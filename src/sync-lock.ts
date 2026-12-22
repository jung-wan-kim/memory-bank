import os from 'node:os';
import path from 'node:path';
import { takeLock, type LockResult } from './pid-lock.js';
import { ownVersion } from './proc.js';

/** One sync at a time, for the home folder and not for the index: it is the processor that two of them would share. */
export const takeSyncLock = (): LockResult => takeLock(path.join(os.homedir(), '.claude', 'run-locks', 'memory-bank-sync.lock'), {
  directory: true, text: JSON.stringify({ pid: process.pid, version: ownVersion() ?? '0.0.0', startedAt: Date.now() }),
});
