import type Database from 'better-sqlite3';
import type { ConversationExchange } from './types.js';
export interface IndexExchangesResult {
    indexed: number;
    /** Already indexed as they stand: same id, current embedding version, vector there. */
    unchanged: number;
    /** Never indexed: the plugin's own worker prompts and machine noise. */
    filtered: number;
    /** Not written: the turn is indexed from a later state of its file. */
    superseded: number;
}
/**
 * The one way a parsed exchange gets into the index, so that sync, the indexer commands and repair refuse the same
 * things. The text goes first and is found by its words from then on; the vectors, which take a hundred times as long,
 * follow - with `vectorsLater` only when the caller asks for them (fillVectors).
 */
export declare function indexExchanges(db: Database.Database, exchanges: ConversationExchange[], { codingAgent, vectorsLater }?: {
    codingAgent?: string;
    vectorsLater?: boolean;
}): Promise<IndexExchangesResult>;
/**
 * Give turns without a vector of the current model one: the given ones, or all, newest first. Returns how many got
 * one. A turn that is replaced while its text is being embedded gets none: its vector would belong to no turn.
 */
export declare function fillVectors(db: Database.Database, { ids, limit, stop }?: {
    ids?: readonly string[];
    limit?: number;
    stop?: () => boolean;
}): Promise<number>;
