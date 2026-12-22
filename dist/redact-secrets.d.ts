import type Database from 'better-sqlite3';
/** Stored facts that carry a credential. Their text is never printed nor written anywhere. */
export declare function findSecretFacts(db: Database.Database): {
    scanned: number;
    hits: {
        id: string;
        reason: string;
        field: "fact" | "fact_kr";
        active: boolean;
        updatedAt: string;
    }[];
};
interface RedactOptions {
    undoFile: string;
    dbPath: string;
    now?: Date;
    onFound?(found: ReturnType<typeof findSecretFacts>): void;
}
/**
 * Switch the active ones off and take their vectors out of the index. The undo file says which they were, and a table of
 * the run keeps the vectors. The look at the facts is in the transaction, so that the file says exactly what was changed.
 */
export declare function deactivateSecretFacts(db: Database.Database, { undoFile, dbPath, now, onFound }: RedactOptions): {
    deactivated: number;
    vectorsRemoved: number;
    backupTable: string | null;
};
/**
 * Undo a run from its file. A fact that is not as the run left it stays as it is, and as long as there is one so does
 * the table of the run, which is the only place that has its vectors.
 */
export declare function restoreSecretFacts(db: Database.Database, undoFile: string): {
    of: number;
    restored: number;
    already: number;
    changedSince: number;
    vectorsRestored: number;
    backupTable: string | null;
    hadBackup: boolean;
};
export {};
