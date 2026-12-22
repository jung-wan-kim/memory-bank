import type Database from 'better-sqlite3';
/** `index --verify` and `--repair`: does the index hold what the archive holds, and make it so. */
export interface Found {
    project: string;
    path: string;
    /** Whose conversation it is. Only the index says so, and nobody when it is Claude Code's. */
    agent?: string;
}
export interface Failure {
    path: string;
    error: string;
}
/**
 * The conversations of the archive, each under the path its rows have, and the paths in the index that are none of
 * them. The archive can be reached by more than one path (a link to another disk), and read under another one a turn
 * would get another id and a second row.
 */
export declare function archiveOf(db: Database.Database): {
    files: {
        agent: string | undefined;
        alsoAt: string[];
        state: string;
        project: string;
        path: string;
    }[];
    elsewhere: string[];
    unreadable: Array<{
        path: string;
        error: string;
    }>;
    excluded: string[];
    temporary: string[];
};
declare function contentsOf(db: Database.Database, file: Found): Promise<{
    sessionId: string | undefined;
    excluded: boolean;
    /** The turns to be indexed: first line, last line, exchange id. */
    turns: (readonly [number, number, string])[];
    /** The last line of any turn, also of one that is not indexed (a worker prompt, machine noise). */
    lastLine: number;
    /** What follows the last complete zstd frame and is no frame. Nobody reads it. */
    trailingBytes: number;
}>;
type Contents = Awaited<ReturnType<typeof contentsOf>>;
/** `error`: why it cannot be read to its end. Nothing else is known about it then. */
export type Conversation = ReturnType<typeof archiveOf>['files'][number] & Contents & {
    error?: string;
};
/**
 * Read conversations to their end. One that has not changed since it was last read so is not read again, unless
 * `fresh` asks for it: before rows are deleted that only the file can bring back.
 */
export declare function readConversations(db: Database.Database, files: ReturnType<typeof archiveOf>['files'], onRead: (count: number) => void, { fresh }?: {
    fresh?: boolean | undefined;
}): Promise<Conversation[]>;
export declare function verify(db: Database.Database): Promise<{
    missingSummary: Found[];
    notIndexed: Found[];
    outdated: Found[];
    orphaned: {
        uuid: string;
        path: string;
    }[];
    corrupted: Failure[];
    trailingBytes: number[];
    totals: {
        exchanges: number;
        conversations: number;
        indexable: number;
    };
}>;
export type VerificationResult = Awaited<ReturnType<typeof verify>>;
export interface RepairOptions {
    /** Back up and delete the rows of files that were deleted. Without it they are only reported. */
    pruneMissing?: boolean;
    /** Make no summary, which is a model call each. */
    noSummaries?: boolean;
    /** Go ahead although the plan is a large one. */
    yes?: boolean;
}
/** A plan is large when one of its numbers is over both this share of its total and the floor. Chosen, not measured. */
export declare const REPAIR_THRESHOLD_RATIO = 0.05;
export declare const REPAIR_THRESHOLD_FLOOR = 20;
/** So many summaries are a large plan in any archive: each takes a model 10 to 14 s. */
export declare const REPAIR_LLM_CALLS_MAX = 100;
/** What a repair would do, and what of it is so much that it has to be confirmed. */
export declare function planRepair({ notIndexed, outdated, missingSummary, orphaned, totals }: VerificationResult, { pruneMissing, noSummaries }?: RepairOptions): {
    reindex: Map<string, Found>;
    summarize: Map<string, Found>;
    lines: string[];
    overThreshold: string[];
};
/** Nothing was changed: the plan is a large one and `yes` was not given. */
export declare class RepairAbortedError extends Error {
}
/** Make the text index of the turns if it is marked as not built, as older versions leave it. The search does without it until then. */
export declare function ensureTextIndex(db: Database.Database): void;
/**
 * Index and summarize what `verify` has found missing. Returns the conversations with which that failed. A rebuild
 * passes `addVectors`: it still has the vectors of most turns.
 */
export declare function repair(db: Database.Database, issues: VerificationResult, options?: RepairOptions, addVectors?: (ids: string[]) => Promise<void>): Promise<{
    failed: Failure[];
}>;
export declare const verifyIndex: () => Promise<VerificationResult>;
export declare const repairIndex: (issues: VerificationResult, options?: RepairOptions) => Promise<{
    failed: Failure[];
}>;
export {};
