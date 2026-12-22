import type Database from 'better-sqlite3';
/** Exported for a job that deletes rows without telling the text index of each (rebuild.ts). */
export declare const EXCHANGES_FTS_AD_DDL: string;
/**
 * Give a database everything above. One that has it is only read, so opening it never waits for a writer; else all of
 * it is one transaction, and processes that open an old database at the same moment find it done or do it themselves.
 */
export declare function ensureSchema(db: Database.Database): void;
/** Build the text index of the turns from their text, in today's format. Returns how many turns it holds. */
export declare function rebuildTextIndex(db: Database.Database): number;
/** One turn of one file: what insertExchange looks up to remove older snapshots of a turn. */
export declare const EXCHANGE_TURN_INDEX = "idx_exchanges_path_line";
export declare function createExchangeTurnIndex(db: Database.Database): void;
/** Only while there are no turns: later it takes minutes under the write lock (scripts/dedupe-exchange-snapshots.mjs --create-index). */
export declare function ensureExchangeTurnIndex(db: Database.Database): void;
/**
 * An index on a column of two values, which the planner picks where there are better ones. 1.7.x makes it at every
 * open, reading all facts under the write lock: while both versions run it is dropped once in this time only, and a
 * statement that says `+is_active` does not take it.
 */
export declare const FACTS_ACTIVE_INDEX_REDROP_MS: number;
export declare function dropFactsActiveIndex(db: Database.Database): void;
