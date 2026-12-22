import type Database from 'better-sqlite3';
export declare function planSnapshotDedupe(db: Database.Database, stale?: {
    id: string;
    keep_id: string;
    archive_path: string;
}[]): {
    turns: number;
    files: number;
    maxRowsPerTurn: number;
    extraRows: number;
    factsToRewrite: number;
    factsWithInvalidSources: number;
};
/** Back up, point what names a removed row at the one that stays, delete: interrupted, it leaves no source without a row. */
export declare function applySnapshotDedupe(db: Database.Database, file: string): {
    plan: {
        turns: number;
        files: number;
        maxRowsPerTurn: number;
        extraRows: number;
        factsToRewrite: number;
        factsWithInvalidSources: number;
    };
    backupPath: null;
    deletedRows: number;
    rewrittenFacts: number;
    remainingExtraRows: number;
} | {
    plan: {
        turns: number;
        files: number;
        maxRowsPerTurn: number;
        extraRows: number;
        factsToRewrite: number;
        factsWithInvalidSources: number;
    };
    backupPath: string;
    deletedRows: number;
    rewrittenFacts: number;
    remainingExtraRows: number;
};
