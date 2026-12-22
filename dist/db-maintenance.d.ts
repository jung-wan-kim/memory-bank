import type Database from 'better-sqlite3';
export interface AnalyzeOutcome {
    tables: string[];
    stat_rows: number;
    ms: number;
}
/** Statistics for the planner, from a sample: without any it takes every index to be equally good. */
export declare function analyzeFactTables(db: Database.Database): AnalyzeOutcome;
export interface VecReconcileOutcome {
    table: string;
    /** Vectors of what is not there or not active any more. */
    removed: number;
    /** Vectors of facts that had lost theirs, made again from the exact one in the row. */
    reinserted: number;
    /** Facts without a vector here and in their row: the re-embedding worker makes one. */
    missing_no_embedding: number;
}
/** Bring the vector tables in step with the rows, which older versions changed alone. That of the turns is told of when it was not. */
export declare function reconcileFactVectors(db: Database.Database): VecReconcileOutcome[];
