import type Database from 'better-sqlite3';
/**
 * What `make` finds in the database, kept on this connection until anything in the database changes, by this process
 * or another. For the few numbers that take a walk over a whole table; `key` names one of them, so do not make keys
 * out of what a user typed.
 */
export declare function whileUnchanged<T>(db: Database.Database, key: string, make: () => T): T;
