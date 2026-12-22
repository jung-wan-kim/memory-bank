import type Database from 'better-sqlite3';
import { type Batches } from './sql.js';
export declare const passageBackfillPending: (db: Database.Database) => boolean;
/** Cut the turns that wait for it, newest first. Returns how many there were. */
export declare function cutPendingTurns(db: Database.Database, batches?: Batches): number;
export interface PassageLinesResult {
    files: number;
    recorded: number;
    /** Turns whose transcript is gone or has another text in their place. */
    unavailable: number;
    /** One for each transcript that could not be read. */
    errors: string[];
}
/** Look up the lines of the answers that have none, one transcript at a time, newest first. */
export declare function recordPassageLines(db: Database.Database, batches?: Batches): Promise<PassageLinesResult>;
/** Take the texts that no turn has any more out of the index. Returns how many. */
export declare function dropUnusedPassageTexts(db: Database.Database, batches?: Batches): number;
