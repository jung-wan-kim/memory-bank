/**
 * Real code on a real database file, with another process between any two of its statements, or dead before one of
 * its changes. For code that attaches files or keeps temporary tables, which test/kit/interleave.ts cannot run; there every
 * order is tried, here the one a test asks for. The wait in which a clean-up lets others write takes no time.
 */
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { vi } from 'vitest';

let onStatement: ((sql: string) => void) | null = null;
let onPause: (() => void) | null = null;
Atomics.wait = () => {
  onPause?.();
  return 'timed-out';
};

const statement = Object.getPrototypeOf(new Database(':memory:').prepare('SELECT 1')) as Record<string, (...args: unknown[]) => unknown>;
for (const method of ['run', 'get', 'all', 'iterate']) {
  const original = statement[method];
  statement[method] = function (this: Database.Statement, ...args: unknown[]) {
    onStatement?.(this.source);
    return original.apply(this, args);
  };
}
const { exec } = Database.prototype;
Database.prototype.exec = function (sql: string) {
  onStatement?.(sql);
  return exec.call(this, sql);
};

/** Lets the test runner be heard, which gives up on a file that keeps it waiting for a minute. */
export const breathe = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/** Runs `work` and calls `statements` before each of its statements. */
export async function watched<T>(statements: (sql: string) => void, work: () => T | Promise<T>): Promise<T> {
  await breathe();
  onStatement = statements;
  try { return await work(); } finally { onStatement = onPause = null; }
}

/** Statements that change the file. Those that open a database make nothing in one that was open before. */
const CHANGES = /^\s*(BEGIN|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE(?!.* IF NOT EXISTS))/;
/**
 * Runs `work` in a process that dies before its n-th change of the file, which is a whole transaction or a statement
 * outside of one: what it leaves is the same wherever it dies in between. False when it made fewer.
 */
export async function diesAt(n: number, work: () => unknown): Promise<boolean> {
  let changes = 0;
  let isInside = false;
  const died = (): boolean => changes > n;
  try {
    await watched((sql) => {
      if (!isInside && !died() && CHANGES.test(sql)) changes++;
      if (died() && sql !== 'ROLLBACK') throw new Error(`died before: ${sql}`);
      isInside = sql.startsWith('BEGIN') || (isInside && !/^(COMMIT|ROLLBACK)/.test(sql));
    }, work);
  } catch (error) {
    if (!died()) throw error;
  }
  return died();
}

/**
 * Runs `work` while another process, which waits for the write lock, makes one write: as soon as nobody holds the
 * lock from the n-th statement on, or from the first that matches, or after `work` when it never lets go.
 */
export async function joinedAt<T>(when: number | RegExp, file: string, write: (other: Database.Database) => void, work: () => T | Promise<T>): Promise<T> {
  const other = new Database(file, { timeout: 0 });
  sqliteVec.load(other);
  let steps = 0;
  let isThere = false;
  let waiting = true;
  const attempt = (): void => {
    const watching = onStatement;
    onStatement = null;
    try {
      other.transaction(() => write(other)).immediate();
      waiting = false;
    } catch (error) {
      if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error;
    } finally {
      onStatement = watching;
    }
  };
  try {
    const result = await watched((sql) => {
      isThere ||= typeof when === 'number' ? ++steps > when : when.test(sql);
      if (isThere && waiting) attempt();
    }, work);
    if (waiting) attempt();
    return result;
  } finally {
    other.close();
  }
}

/**
 * The longest time in which `work` keeps others from writing, when a statement takes as long as `cost` says: the time
 * its write transactions take together, from one pause to the next.
 */
export async function longestLock(cost: (sql: string) => number, work: () => unknown): Promise<number> {
  let now = Date.now();
  let began: number | null = null;
  let locked = 0;
  let longest = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  onPause = () => { locked = 0; };
  try {
    await watched((sql) => {
      if (sql === 'BEGIN IMMEDIATE') began = now;
      now += cost(sql);
      if (sql !== 'COMMIT' || began === null) return;
      locked += now - began;
      longest = Math.max(longest, locked);
      began = null;
    }, work);
  } finally {
    clock.mockRestore();
  }
  return longest;
}
