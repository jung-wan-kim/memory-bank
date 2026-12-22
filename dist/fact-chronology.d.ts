import type Database from 'better-sqlite3';
import type { Fact } from './types.js';
/**
 * Which of two facts was said later. A row does not tell: it keeps its age when a merge gives it a later sentence, and
 * a conversation can be read long after it was held. So the turns a fact was drawn from decide, as long as they do.
 */
/** Facts also name what they were drawn from when that is no turn: a note, or another program. Those have no time. */
export declare const isExchangeId: (source: string) => boolean;
/** `uncertain`: they may have been said in either order. `window`: when the later sentence was said, if its turns tell. */
export interface FactOrder {
    older: Fact;
    newer: Fact;
    uncertain: boolean;
    window: string | null;
}
export declare const orderFacts: (db: Database.Database, a: Fact, b: Fact) => FactOrder;
/** `fact` and the first of the others that was certainly said earlier or later. */
export declare function firstOrderedPair(db: Database.Database, fact: Fact, others: Array<{
    fact: Fact;
}>): FactOrder | null;
/** Note when the sentence a fact has now was said: of the turns it names after a merge, some speak for older ones. */
export declare function saveStatementWindow(db: Database.Database, id: string, window: string): void;
/** The sentence a fact has was said again, as late as `time`. */
export declare function raiseFactContentTime(db: Database.Database, id: string, time: string): void;
