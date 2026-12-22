import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { initDatabase } from './db.js';
import { getIndexDir } from './paths.js';
import { takeLock } from './pid-lock.js';

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Lines of a detached program: in `<index dir>/<name>.log`, and on stdout for someone who runs it by hand. */
export function workerLog(name: string): (line: string) => void {
  return (line) => {
    const text = `[${new Date().toISOString()}] ${line}`;
    try { fs.appendFileSync(path.join(getIndexDir(), `${name}.log`), `${text}\n`); } catch { /* the work matters more */ }
    console.log(text);
  };
}

/** A lock that is given back however the process ends. */
export function lockUntilExit(file: string): { taken: boolean; problem?: string } {
  const lock = takeLock(file);
  if (!lock.acquired) return { taken: false, problem: lock.problem };
  process.on('exit', lock.release);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));
  return { taken: true };
}

/**
 * Keep everything that rewrites vectors in bulk away while the format of a vector table changes: another migration,
 * and the re-embedding worker, whose lock is held for as long. Returns how to give the locks back.
 */
export function lockVectorTables(): () => void {
  const release: Array<() => void> = [];
  for (const [name, who] of [['migrate-vec-int8', 'another migration'], ['reembed', 'reembed-worker']]) {
    const lock = takeLock(path.join(getIndexDir(), `${name}.lock`));
    if (!lock.acquired) {
      release.forEach((back) => back());
      throw new Error(lock.problem ?? `${who} is running — finish or stop it before migrating`);
    }
    release.push(lock.release);
  }
  return () => release.forEach((back) => back());
}

/**
 * Run a detached worker with the database open: one at a time, under `<index dir>/<name>.lock`. Its parent is gone
 * and its output goes nowhere, so a failure is a line in its log and not an exit code.
 */
export async function runWorker(
  name: string,
  work: (db: Database.Database, log: (line: string) => void) => Promise<void>,
): Promise<void> {
  const log = workerLog(name);
  const lock = lockUntilExit(path.join(getIndexDir(), `${name}.lock`));
  if (!lock.taken) {
    if (lock.problem) log(`${name}: cannot take the lock (${lock.problem}) — not started`);
    else console.log(`${name}: another worker is running, exiting`);
    return;
  }
  let db: Database.Database | undefined;
  try {
    db = initDatabase();
    await work(db, log);
  } catch (error) {
    log(`${name}: FATAL ${messageOf(error)}`);
  } finally {
    db?.close();
  }
}
