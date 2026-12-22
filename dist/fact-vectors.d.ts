import type Database from 'better-sqlite3';
/**
 * Give every active fact that lacks one a vector of the current model, and one of its Korean sentence when it has one.
 * Returns how many facts got theirs. One that is changed while the model works is left for the next run.
 */
export declare function fillFactVectors(db: Database.Database, onProgress?: (done: number, of: number) => void): Promise<number>;
