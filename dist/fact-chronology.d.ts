import type Database from 'better-sqlite3';
import type { Fact } from './types.js';
/** Persist only the newer statement's bounds. After absorption the union
 * of source ids also contains evidence for earlier versions. */
export declare function saveStatementWindow(db: Database.Database, id: string, window: string): void;
/** One chronology for relation detection and consolidation. Legacy facts
 * without a resolvable transcript still use their content/creation time and
 * the historical id tie-break. Do not mix storage time with source evidence. */
export declare function orderFacts(db: Database.Database, a: Fact, b: Fact): {
    older: Fact;
    newer: Fact;
    uncertain: boolean;
    window: string | null;
};
/** Read the driver's evidence only once while skipping ambiguous neighbours. */
export declare function firstOrderedPair(db: Database.Database, driver: Fact, candidates: Array<{
    fact: Fact;
}>): {
    older: Fact;
    newer: Fact;
    uncertain: boolean;
    window: string | null;
} | null;
