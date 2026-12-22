import type Database from 'better-sqlite3';
export declare const consolidateLockPath: () => string;
export declare const consolidateHealthPath: () => string;
/** A state file as it stands. `problem`: it is there and cannot be used, which the caller has to say. */
interface Stored<T> {
    value: T | null;
    problem: string | null;
}
/** The next active facts to be compared, by id. */
export declare const pendingFacts: (db: Database.Database, limit: number) => string[];
export declare function moveConsolidationTo(db: Database.Database, factId: string): void;
/** Tell those versions, which may be at work on the same database, how far everything is compared in their order. */
export declare function leaveOldPosition(db: Database.Database): void;
/**
 * Take the position of such a version over, once; LAST_CONSOLIDATED_AT stands in for one. A copy is none: a database
 * without a position and with a copy is a backup that was put back, and older than the copy. What was stored before the
 * first active fact after the position counts as compared. Returns what is wrong with a file that cannot be used: the
 * walk then starts at the first fact.
 */
export declare function adoptOldPosition(db: Database.Database): string | null;
/** The failure a run ended on. 'fatal': the run died outside any fact. */
export interface ConsolidateFailure {
    factId: string | null;
    kind: 'internal' | 'transient' | 'deterministic' | 'unknown' | 'fatal';
    message: string;
}
/** state/fact-consolidate-health.json: there only while runs keep ending stuck. */
export interface ConsolidateHealth extends ConsolidateFailure {
    /** When the first of the runs in a row that ended stuck did so. */
    firstFailureAt: string;
    lastFailureAt: string;
    /** Runs in a row that ended stuck without getting anywhere first. */
    consecutiveFailures: number;
    /** No run before this time; null while the row is short. */
    nextAttemptAt: string | null;
    pluginVersion: string | null;
}
/** So many runs in a row that ended stuck are followed by the next one at once. */
export declare const RETRIED_AT_ONCE = 5;
export declare const LONGEST_WAIT_MS: number;
/** After that the wait doubles with every further one. */
export declare const waitAfter: (failures: number) => number;
export declare const loadConsolidateHealth: () => Stored<ConsolidateHealth>;
/** The record after a run: none unless it ended stuck, and a new one when it got somewhere before that. */
export declare function healthAfter(previous: ConsolidateHealth | null, { progressed, failure }: {
    progressed: boolean;
    failure: ConsolidateFailure | null;
}, now: Date, pluginVersion: string | null): ConsolidateHealth | null;
export declare function saveConsolidateHealth(health: ConsolidateHealth | null): void;
/**
 * How long the record says to wait: 'over' when it does not, or was written by another version, which may lack what
 * this one fixes. 'unbelievable': longer than any wait recorded here, so the clock was ahead when it was written, and
 * waiting for it would stop consolidation for as long as the clock was off.
 */
export declare function backoff(health: ConsolidateHealth | null, now: Date, pluginVersion: string | null): 'over' | 'running' | 'unbelievable';
/** Why starting the worker now would be a wasted process, or null. A read-only handle without sqlite-vec will do. */
export declare function reasonToSkipConsolidation(db: Database.Database, now: Date, pluginVersion: string | null): string | null;
export {};
