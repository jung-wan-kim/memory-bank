import type Database from 'better-sqlite3';
import type { ConversationExchange } from './types.js';
export interface IndexExchangesResult {
    indexed: number;
    /** In the index with this text and a vector. */
    unchanged: number;
    /** Never indexed: the plugin's own worker prompts and machine noise. */
    filtered: number;
    /** Not written: the index has a later state of the turn. */
    superseded: number;
}
/**
 * The one way a parsed exchange gets into the index: sync, the indexer commands and repair refuse the same things. The
 * text goes first and is found by its words from then on. The vectors take a hundred times as long and follow, with
 * `vectorsLater` when the caller asks for them (fillVectors).
 */
export declare function indexExchanges(db: Database.Database, exchanges: ConversationExchange[], { codingAgent, vectorsLater }?: {
    codingAgent?: string;
    vectorsLater?: boolean;
}): Promise<IndexExchangesResult>;
/**
 * Give turns that have no vector of the current model one: the given ones, those of a conversation or all, newest first,
 * up to `limit` and until `stop` says so. Returns how many got one. What another process changes while the model works is left for the next run.
 */
export declare function fillVectors(db: Database.Database, { ids, archivePath, limit, stop }?: {
    ids?: readonly string[];
    archivePath?: string;
    limit?: number;
    stop?: () => boolean;
}): Promise<number>;
/**
 * Facts and revisions that name a replaced snapshot of a turn as their source get the row that took its place, which
 * insertExchange wrote down. Every fact is read for it, without the write lock:
 *  - at once when facts had been taken from the session before, unless they are being taken from it right now;
 *  - for every pair once more when it is a day old, since an extraction can have read the old row and saved its facts
 *    later, and a fact from another machine can name a turn of a session nothing was taken from.
 * Nothing can name the old row then, and the pair goes. Returns how many facts and revisions were changed.
 */
export declare function repointQueuedExchangeSources(db: Database.Database): number;
