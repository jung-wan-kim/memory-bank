import type Database from 'better-sqlite3';
/** Another process held the write lock for longer than this one waited. */
export declare const isLocked: (error: unknown) => boolean;
export declare const hasTable: (db: Database.Database, name: string) => boolean;
export declare const columnsOf: (db: Database.Database, table: string) => string[];
/** Add the columns that are missing (name to definition). Processes that do it at the same moment all succeed. */
export declare function ensureColumns(db: Database.Database, table: string, columns: Record<string, string>): void;
/** The list a column holds as JSON. Other programs write such columns too: what is no list has nothing in it. */
export declare function listOf(stored: unknown): unknown[];
/** The LIKE pattern of texts that contain `text` as it is written. The query has to say ESCAPE '\'. */
export declare const containing: (text: string) => string;
/** Write rows (column to value, the same columns in each) in the place of any that have their keys. */
export declare function putRows(db: Database.Database, table: string, ...rows: Array<Record<string, unknown>>): void;
/** How long one of many transactions may hold the write lock: another process waits 5 s for it at most. */
export declare const DELETE_BATCH_MAX_MS = 400;
/** How long the lock is free between two. A process that waits looks again every 100 ms, so it finds it free. */
export declare const DELETE_BATCH_PAUSE_MS = 120;
export declare function pauseForOtherWriters(ms?: number): void;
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
export declare function inBatches<T>(db: Database.Database, items: readonly T[], write: (item: T) => void, { maxItems, maxBatchMs, pauseMs, stop, onBatch }?: Batches): number;
