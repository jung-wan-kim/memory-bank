import type Database from 'better-sqlite3';
import { type Progress } from './row-backup.js';
export declare const backupFactLayer: (db: Database.Database, file: string) => Record<string, number>;
/** Nothing was changed: the rebuild was not confirmed or cannot begin now, or it would lose exchanges and nobody has said that they may go. */
export declare class RebuildNotConfirmedError extends Error {
}
export declare class RebuildWouldLoseIndexError extends Error {
    constructor(conversations: number, lost: Turn[], damaged: Turn[]);
}
interface Turn {
    id: string;
    file: string;
    first: number;
    last: number;
}
/**
 * Take exchanges out of the index with all that was made of them: `ids`, and those of `backedUp` that its file holds as
 * they stand. The index is right after each transaction, so that nothing is left to put in order when the process dies.
 */
export declare function clearConversationIndex(db: Database.Database, ids: string[], { backedUp, onBatch }?: Progress & {
    backedUp?: {
        ids: string[];
        file: string;
    };
}): {
    exchanges: number;
    toolCalls: number;
};
/**
 * Without `yes` it says what it would do. `allowIndexLoss`: go ahead although some exchanges cannot be made again (they
 * are backed up). `resetSummaries`: delete the summaries too; sync and --repair make new ones, a model call each.
 */
export declare function rebuildConversationIndex({ yes, allowIndexLoss, resetSummaries }?: {
    yes?: boolean | undefined;
    allowIndexLoss?: boolean | undefined;
    resetSummaries?: boolean | undefined;
}): Promise<{
    reindex: {
        failed: import("./verify.js").Failure[];
    };
}>;
export {};
