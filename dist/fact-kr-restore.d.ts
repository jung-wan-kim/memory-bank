import type Database from 'better-sqlite3';
type Embed = (text: string) => Promise<number[]>;
/** Facts in one pass, each of which costs an embedding. */
export declare const KOREAN_RESTORE_LIMIT = 200;
/**
 * Give facts that were rewritten without a Korean sentence the one that their new sentence already has: the fact that
 * was merged into them is still there, switched off, with the Korean sentence of exactly that sentence. Older
 * versions did not take it along, and Korean queries no longer found the fact. Nothing is translated here.
 */
export declare function restoreKoreanFromMergedFacts(db: Database.Database, embed: Embed, { limit }?: {
    limit?: number;
}): Promise<{
    candidates: number;
    restored: number;
    remaining: number;
}>;
export declare const koreanRestoreStatePath: () => string;
/** Failures in a row after which a version of the plugin gives up: each try reads every revision and writes a log line. */
export declare const KOREAN_RESTORE_MAX_FAILED_PASSES = 3;
/** `retry`: whether the next call tries again. */
export declare class KoreanRestoreError extends Error {
    readonly retry: boolean;
    constructor(message: string, retry: boolean);
}
/**
 * The consolidation worker's way in. One pass to the end is enough for a version of the plugin: null when there is
 * nothing to do any more. A pass that throws is tried again; that another process held the write lock is no failure.
 */
export declare function restoreKoreanOncePerVersion(db: Database.Database, pluginVersion: string | null, embed: Embed, options?: {
    limit?: number;
}): Promise<{
    candidates: number;
    restored: number;
    remaining: number;
} | null>;
export {};
