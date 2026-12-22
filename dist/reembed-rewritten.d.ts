import type Database from 'better-sqlite3';
/** Below this the stored vector is of another sentence. Measured: the same one gives 1.000000, another at most 0.9969. */
export declare const SAME_SENTENCE_MIN_COSINE = 0.9995;
interface StaleFact {
    id: string;
    fact: string;
    embedding: number[];
}
export declare function checkRewrittenFacts(db: Database.Database, embed: (text: string) => Promise<number[]>): Promise<{
    candidates: number;
    current: number;
    stale: (StaleFact & {
        hasFactKr: boolean;
    })[];
    skippedNoEmbedding: number;
    skippedOldVersion: number;
}>;
/**
 * Give the facts the vector of their sentence, with a copy of what was there in a new table. Their Korean sentence is of
 * the old one: 'keep' leaves it, for Korean queries; 'clear' takes it away, and most come back only by a translation run.
 */
export declare function applyRewrittenFacts(db: Database.Database, stale: readonly StaleFact[], { factKr, now }: {
    factKr: 'clear' | 'keep';
    now?: Date;
}): {
    reembedded: number;
    factKrCleared: number;
    changedSinceCheck: number;
    backupTable: string | null;
};
/** Undo a run from its table. A fact with another sentence by now stays as it is. */
export declare function restoreRewrittenFacts(db: Database.Database, table: string): {
    restored: number;
    skippedChanged: number;
};
export {};
