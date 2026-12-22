import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { DELETE_BATCH_MAX_MS, deleteExchanges, pauseForOtherWriters } from './db.js';
import { ensurePrivateFile } from './file-perms.js';
import { getIndexDir } from './paths.js';

/**
 * Copies of the rows a maintenance command is about to delete, each in a plain sqlite file. The copy is written and
 * counted first, and of the exchanges only those go that the file holds as they stand.
 *
 * To restore by hand, ATTACH the file and INSERT INTO main.<table> SELECT * FROM bak.<table>. Vectors are not in it:
 * the re-embed worker makes them from the text.
 */
export const newBackupPath = (label: string): string =>
  path.join(getIndexDir(), 'backups', `${label}-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);

/** A list of ids, however long, as one parameter: its JSON. */
export const IN_LIST = 'IN (SELECT value FROM json_each(?))';

export interface BackupCopy { table: string; select: string; /** The parameter of the statement. */ list?: readonly unknown[] }

export const copiesOfExchanges = (ids: readonly string[]): BackupCopy[] => [
  { table: 'exchanges', select: `SELECT * FROM main.exchanges WHERE id ${IN_LIST}`, list: ids },
  { table: 'tool_calls', select: `SELECT * FROM main.tool_calls WHERE exchange_id ${IN_LIST}`, list: ids },
];

export function withBackup<T>(db: Database.Database, file: string, work: () => T): T {
  db.prepare('ATTACH DATABASE ? AS bak').run(file);
  try { return work(); } finally { db.exec('DETACH DATABASE bak'); }
}

/**
 * Copy rows into a new file, or with `append` into one that is there; returns how many of each table. All of them are
 * read from one snapshot and without the write lock: a large copy takes a minute, and the others wait 5 s for the lock.
 */
export function writeRowBackup(db: Database.Database, file: string, copies: readonly BackupCopy[], { append = false } = {}): Record<string, number> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Made here or refused: of two runs with the same file name, the one that fails must not remove what the other has written.
  if (!append) fs.closeSync(fs.openSync(file, 'wx', 0o600));
  const copyRows = db.transaction(() => copies.map(({ table, select, list }) => {
    const params = list ? [JSON.stringify(list)] : [];
    const count = (rows: string, ...values: unknown[]) => db.prepare(`SELECT count(*) FROM (${rows})`).pluck().get(...values) as number;
    db.prepare(`CREATE TABLE IF NOT EXISTS bak.${table} AS SELECT * FROM (${select}) LIMIT 0`).run(...params);
    const before = count(`SELECT 1 FROM bak.${table}`);
    db.prepare(`INSERT INTO bak.${table} ${select}`).run(...params);
    const copied = count(`SELECT 1 FROM bak.${table}`) - before;
    const expected = count(select, ...params);
    if (copied !== expected) throw new Error(`backup row mismatch for ${table}: copied ${copied}, expected ${expected}`);
    return [table, copied];
  }));
  try {
    return Object.fromEntries(withBackup(db, file, () => copyRows()));
  } catch (error) {
    if (!append) fs.rmSync(file, { force: true });
    throw error;
  }
}

/** The attached backup holds the row of `e` as it stands. Under the same id there can be another text than when it was copied. */
export const HELD = `EXISTS (SELECT 1 FROM bak.exchanges b
  WHERE b.id = e.id AND b.user_message = e.user_message AND b.assistant_message = e.assistant_message)`;

/** What HELD looks rows up by. The unique indexes of older purge backups have no room for a second text under one id. */
export const indexBackup = (db: Database.Database): unknown => db.exec(`
  CREATE TABLE IF NOT EXISTS bak.exchanges AS SELECT * FROM main.exchanges LIMIT 0;
  DROP INDEX IF EXISTS bak.purge_backup_exchanges_id;
  DROP INDEX IF EXISTS bak.purge_backup_tool_calls_id;
  CREATE INDEX IF NOT EXISTS bak.exchanges_by_id ON exchanges(id)`);

/** Add exchanges to a file that several runs share. A row it holds as it stands is not written again. */
export function addToBackup(db: Database.Database, ids: readonly string[], file: string): void {
  ensurePrivateFile(file);
  const missing = withBackup(db, file, () => {
    indexBackup(db);
    return db.prepare(`SELECT id FROM main.exchanges e WHERE id ${IN_LIST} AND NOT ${HELD}`).pluck().all(JSON.stringify(ids)) as string[];
  });
  writeRowBackup(db, file, copiesOfExchanges(missing), { append: true });
}

/** Told after each transaction how many items are done. */
export interface Progress { onBatch?: (done: number) => void }

/**
 * Do something with every item, in short write transactions with a pause between them: other processes wait 5 s for
 * the write lock and then fail. A transaction that throws is undone; the ones before it stay.
 */
export function inBatches<T>(db: Database.Database, items: readonly T[], act: (item: T) => void, { onBatch }: Progress = {}): void {
  let done = 0;
  const batch = db.transaction(() => {
    const started = Date.now();
    const end = Math.min(items.length, done + 2000); // 50,000 vectors deleted in one have broken a vector table
    let next = done;
    do act(items[next++]); while (next < end && Date.now() - started < DELETE_BATCH_MAX_MS);
    return next;
  });
  while (done < items.length) {
    done = batch.immediate();
    onBatch?.(done);
    if (done < items.length) pauseForOtherWriters();
  }
}

/**
 * Delete exchanges that are in a backup, with their tool calls and vectors; returns how many. One that was written
 * again since the copy stays, and so does one whose file `spare` answers true for.
 */
export function deleteBackedUp(
  db: Database.Database, ids: readonly string[], file: string, { spare, onBatch }: Progress & { spare?: (archivePath: string) => boolean } = {},
): number {
  return withBackup(db, file, () => {
    indexBackup(db);
    const fileOf = db.prepare(`SELECT archive_path FROM main.exchanges e WHERE id = ? AND ${HELD}`).pluck();
    let deleted = 0;
    inBatches(db, ids, (id) => {
      const archivePath = fileOf.get(id) as string | undefined;
      if (archivePath === undefined || spare?.(archivePath)) return;
      deleteExchanges(db, [id]);
      deleted++;
    }, { onBatch });
    return deleted;
  });
}
