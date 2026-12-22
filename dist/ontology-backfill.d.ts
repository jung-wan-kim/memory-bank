import type Database from 'better-sqlite3';
/** Whether a run would find anything to do. */
export declare const ontologyBackfillPending: (db: Database.Database) => boolean;
/**
 * Classify the facts that have no category: imported ones, and those a save could not classify. `max` of them, in
 * calls about `batchSize`, `concurrency` at a time. Every call is a headless session, so when all that are under way
 * and one more have failed in a row the model is taken to be out of reach and the run ends; the facts are as before.
 * With `relations` the neighbours of the classified facts are judged too, else only those that saves left.
 */
export declare function backfillOntology(db: Database.Database, log: (line: string) => void, { max, concurrency, batchSize, relations }: {
    max: number;
    concurrency: number;
    batchSize: number;
    relations: boolean;
}): Promise<void>;
