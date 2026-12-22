import type Database from 'better-sqlite3';
/**
 * What the clean-ups of the fact layer keep in the database itself, in a table per run, to be able to undo it: the
 * old values of the rows they change, and vectors as the bytes they were stored as. Those bytes mean something only
 * in a table of the same format, so the format is kept with them.
 */
type Row = Record<string, unknown>;
export declare const backupTableName: (prefix: string, now: Date) => string;
/** Refuse a table name (a person has typed it, or a file) that no run gives: it goes into statements as it is. */
export declare function checkBackupName(prefix: string, table: string): void;
export declare function checkBackupTable(db: Database.Database, prefix: string, table: string): void;
export declare const insertRow: (db: Database.Database, table: string, row: Row, onConflict?: string) => Database.RunResult;
export declare const vectorFormat: (db: Database.Database, table: string) => string;
export declare const vectorBytes: (db: Database.Database, table: string, id: string) => Buffer | null;
export declare function putVectorBytes(db: Database.Database, table: string, id: string, bytes: Buffer | null, format: string): void;
/** Both vectors of a fact as columns of a backup row. */
export declare const FACT_VECTOR_COLUMNS = "vec BLOB, vec_kr BLOB, vec_quant TEXT NOT NULL, vec_kr_quant TEXT NOT NULL";
export interface FactVectors {
    vec: Buffer | null;
    vec_kr: Buffer | null;
    vec_quant: string;
    vec_kr_quant: string;
}
export declare const factVectors: (db: Database.Database, id: string) => FactVectors;
export declare function putFactVectors(db: Database.Database, id: string, kept: FactVectors): void;
export {};
