import type Database from 'better-sqlite3';
import { messageOf } from './text.js';

/** Another process held the write lock for longer than this one waited. */
export const isLocked = (error: unknown): boolean => /database (table )?is locked|SQLITE_BUSY/i.test(messageOf(error));
export const hasTable = (db: Database.Database, name: string): boolean =>
  db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
export const columnsOf = (db: Database.Database, table: string): string[] =>
  db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table) as string[];

/** Add the columns that are missing (name to definition). Processes that do it at the same moment all succeed. */
export function ensureColumns(db: Database.Database, table: string, columns: Record<string, string>): void {
  const there = columnsOf(db, table);
  for (const [name, definition] of Object.entries(columns)) {
    if (there.includes(name)) continue;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    } catch (error) {
      if (!columnsOf(db, table).includes(name)) throw error;
    }
  }
}

/** The list a column holds as JSON. Other programs write such columns too: what is no list has nothing in it. */
export function listOf(stored: unknown): unknown[] {
  try {
    const list: unknown = JSON.parse(stored as string);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** The LIKE pattern of texts that contain `text` as it is written. The query has to say ESCAPE '\'. */
export const containing = (text: string): string => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/** Write rows (column to value, the same columns in each) in the place of any that have their keys. */
export function putRows(db: Database.Database, table: string, ...rows: Array<Record<string, unknown>>): void {
  if (rows.length === 0) return;
  const columns = Object.keys(rows[0]);
  const put = db.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((column) => `@${column}`).join(', ')})`);
  for (const row of rows) put.run(row);
}

/** How long one of many transactions may hold the write lock: another process waits 5 s for it at most. */
export const DELETE_BATCH_MAX_MS = 400; // configurable-ok
/** How long the lock is free between two. A process that waits looks again every 100 ms, so it finds it free. */
export const DELETE_BATCH_PAUSE_MS = 120; // configurable-ok
export function pauseForOtherWriters(ms: number = DELETE_BATCH_PAUSE_MS): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface Batches {
  /** At most this many items in one transaction. Fifty thousand vectors deleted in one have broken a vector table. */
  maxItems?: number;
  /** A transaction ends when it has taken this long (default DELETE_BATCH_MAX_MS). 0 = one item each. */
  maxBatchMs?: number;
  /** Between two transactions (default DELETE_BATCH_PAUSE_MS). 0 = no pause. */
  pauseMs?: number;
  /** Asked before each transaction: true ends the work there. */
  stop?: () => boolean;
  /** Told after each transaction how many items are done. */
  onBatch?: (done: number) => void;
}

/** `write` for every item, in transactions that leave the database to others between them. Returns how many are done. */
export function inBatches<T>(
  db: Database.Database,
  items: readonly T[],
  write: (item: T) => void,
  { maxItems = 2000, maxBatchMs = DELETE_BATCH_MAX_MS, pauseMs, stop, onBatch }: Batches = {},
): number {
  let done = 0;
  const batch = db.transaction(() => {
    const started = Date.now();
    let next = done;
    do write(items[next++]); while (next < items.length && next - done < maxItems && Date.now() - started < maxBatchMs);
    return next;
  });
  while (done < items.length && !stop?.()) {
    done = batch.immediate(); // not before it is committed
    onBatch?.(done);
    if (done < items.length) pauseForOtherWriters(pauseMs);
  }
  return done;
}
