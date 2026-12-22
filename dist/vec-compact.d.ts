import type Database from 'better-sqlite3';
import { type VecQuant } from './vectors.js';
export interface VecFill {
    table: string;
    rows: number;
    slots: number;
    chunks: number;
    /** rows / slots; 1 for an empty table. */
    ratio: number;
}
/** null when there is no such table. */
export declare function vecTableFill(db: Database.Database, table: string): VecFill | null;
export type CompactOutcome = {
    table: string;
    action: 'compacted';
    before: VecFill;
    after: VecFill;
} | {
    table: string;
    action: 'skipped';
    reason: string;
    fill: VecFill | null;
} | {
    table: string;
    action: 'failed';
    error: string;
};
/** Free the empty slots of the tables that are filled below `minRatio`. What fails for one table is told and leaves the others. */
export declare const compactSparseVecTables: (db: Database.Database, { minRatio, pauseMs }?: {
    minRatio?: number;
    pauseMs?: number;
}) => CompactOutcome[];
/**
 * Give a table another format; `convert` says what the stored bytes of a vector become, which is worked out before the
 * write lock is taken. Under it the table is made anew with every vector it has then: vec0 numbers every write, so
 * those written in the meantime are known. Throws, and leaves the table as it was, when it does not hold what was
 * written. Returns the number of vectors.
 */
export declare function convertVecTable(db: Database.Database, table: string, to: VecQuant, convert: (bytes: Buffer, id: string) => Buffer): number;
