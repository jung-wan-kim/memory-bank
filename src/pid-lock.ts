import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { privateDir } from './paths.js';
import { isRunning, startedAfter } from './proc.js';
import { messageOf } from './text.js';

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

export interface LockHolder { pid: number; text: string; ageMs: number }
export type LockResult =
  /** `wasLeft`: its last owner is gone and has not given it back, so what it did may be half done. */
  | { acquired: true; release: () => void; wasLeft?: true }
  /** `problem`: the lock could not be set up at all, so the caller must not run and must say why. */
  | { acquired: false; holder?: LockHolder; problem?: string };

interface LockOptions {
  /** What the lock says. The first number in it is the pid. */
  text?: string;
  /** The form builds up to 1.10.0 use for a sync and a live-apply: they and this one keep each other out. */
  directory?: boolean;
}

/** Older builds create the file first and write the pid next: one without a pid that is younger than this is held. */
const UNNAMED_GRACE_MS = 60_000; // configurable-ok: time for an older build to write its pid

/** Throws when there is no lock. */
function read(lock: string): LockHolder {
  const stat = fs.statSync(lock);
  let text = '';
  try { text = fs.readFileSync(stat.isDirectory() ? path.join(lock, 'pid') : lock, 'utf8'); } catch { /* not written yet */ }
  return { pid: Number(/\d+/.exec(text)?.[0] ?? 0), text, ageMs: Date.now() - stat.mtimeMs };
}

const isOwned = ({ pid, ageMs }: LockHolder): boolean =>
  (pid === 0 ? Math.abs(ageMs) < UNNAMED_GRACE_MS : isRunning(pid) && !startedAfter(pid, Date.now() - ageMs));

/** Whether somebody has the lock now. For who only looks: it can be taken or given back the next moment. */
export function isHeld(lock: string): boolean {
  try { return isOwned(read(lock)); } catch { return false; }
}

const ownName = (lock: string): string => `${lock}.${randomUUID()}.tmp`;

/** What linking or renaming onto an existing lock fails with. Windows has its own codes, so there the lock is looked for. */
const TAKEN = ['EEXIST', 'ENOTEMPTY', 'ENOTDIR'];

/** Put a finished lock in place in one step. False when there is one. */
function create(lock: string, { text = String(process.pid), directory }: LockOptions): boolean {
  if (fs.existsSync(lock)) return false; // an empty directory too, which a rename would replace: an older build is writing its pid
  const own = ownName(lock);
  if (directory) fs.mkdirSync(own, { mode: 0o700 });
  fs.writeFileSync(directory ? path.join(own, 'pid') : own, text, { mode: 0o600 });
  try {
    if (directory) fs.renameSync(own, lock);
    else fs.linkSync(own, lock);
    return true;
  } catch (error) {
    if (TAKEN.includes((error as NodeJS.ErrnoException).code ?? '') || fs.existsSync(lock)) return false;
    throw error;
  } finally {
    fs.rmSync(own, { recursive: true, force: true });
  }
}

function remove(lock: string): void {
  const gone = ownName(lock);
  fs.renameSync(lock, gone);
  fs.rmSync(gone, { recursive: true, force: true });
}

function release(lock: string): void {
  try {
    if (read(lock).pid === process.pid) remove(lock);
  } catch { /* gone */ }
}

/** Replace the lock that `dead` left. False when another process has it or is taking it. */
function takeOver(lock: string, dead: number, options: LockOptions = {}): boolean {
  const claim = `${lock}.takeover-${dead}`;
  if (!create(claim, {})) {
    let claimant: LockHolder;
    try { claimant = read(claim); } catch { return false; } // its owner is done with the lock
    if (isOwned(claimant) || !takeOver(claim, claimant.pid)) return false;
  }
  try {
    let now: LockHolder;
    try { now = read(lock); } catch { return false; } // given back meanwhile
    if (now.pid !== dead || isOwned(now)) return false;
    remove(lock);
    return create(lock, options);
  } finally {
    release(claim);
  }
}

/** Take the lock; the folder it goes in is made when it is not there. */
export function takeLock(lock: string, options: LockOptions = {}): LockResult {
  const mine = { acquired: true, release: () => release(lock) } as const;
  try {
    privateDir(path.dirname(lock));
    for (let look = 0; look < 2; look++) {
      if (create(lock, options)) return mine;
      let holder: LockHolder;
      try { holder = read(lock); } catch { continue; } // given back between the two looks
      if (isOwned(holder)) return { acquired: false, holder };
      return takeOver(lock, holder.pid, options) ? { ...mine, wasLeft: true } : { acquired: false };
    }
    return { acquired: false };
  } catch (error) {
    return { acquired: false, problem: messageOf(error) };
  }
}
