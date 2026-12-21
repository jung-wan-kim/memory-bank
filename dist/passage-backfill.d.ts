import type Database from 'better-sqlite3';
export interface PassageBackfillOptions {
    /** Asked between two transactions; true ends the run (the rest is done by the next one). */
    stop?: () => boolean;
    /** Pause between two transactions (default: pauseForOtherWriters' own). */
    pauseMs?: number;
}
/** Whether the worker would find something to do: a turn to cut, lines to look up, or texts no turn holds any more. */
export declare function passageBackfillPending(db: Database.Database): boolean;
/** Step 1: cut the turns that have no passages of the current version. Returns how many were cut. */
export declare function cutPendingTurns(db: Database.Database, opts?: PassageBackfillOptions): number;
export interface PassageLinesResult {
    files: number;
    /** Turns whose passages have their lines now. */
    recorded: number;
    /** Turns whose transcript is gone, unreadable, or holds another text at that place. */
    unavailable: number;
    /** Why transcripts could not be read, one entry per file. */
    errors: string[];
}
/** Step 2: look up the lines of the passages that have none, one transcript at a time, newest first. */
export declare function recordPassageLines(db: Database.Database, opts?: PassageBackfillOptions): Promise<PassageLinesResult>;
/** Drop the index rows of texts no turn holds any more, a batch at a time. Returns how many went. */
export declare function dropUnusedPassageTexts(db: Database.Database, opts?: PassageBackfillOptions): number;
