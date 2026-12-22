import type Database from 'better-sqlite3';
import type { SearchHit, SearchMeta } from './search-format.js';
import type { MultiConceptResult } from './types.js';
export * from './search-format.js';
/** Default mmap window of the search connection: it covers the fact vector tables, which every prompt scans. */
export declare const DEFAULT_SEARCH_MMAP_BYTES = 268435456;
/** MEMORY_BANK_SQLITE_MMAP_BYTES, 0 turns mmap off. A value that is no such number is said to be none, once. */
export declare function searchMmapBytes(raw?: string): number;
/**
 * The connection the searches of this process share. Never close it. Which file is at the path is looked at each time: a
 * database that was rebuilt or put back is another file under the same name. One that is not there is an error and is
 * not made here - an empty answer would hide that it is gone, and an empty file would be in the way of putting it back.
 */
export declare function getSearchDb(): Database.Database;
export interface SearchOptions {
    limit?: number;
    mode?: 'vector' | 'text' | 'both';
    /** Days, YYYY-MM-DD: from `after` on, and up to the day before `before`. */
    after?: string;
    before?: string;
    coding_agent?: string;
    /** Also return machine-generated turns (NOISE_EXCHANGE_SQL). */
    include_noise?: boolean;
}
/**
 * SQL condition over `exchanges AS e`: a machine wrote this turn (a sub-agent's warm-up, a prompt of another memory
 * plugin's observer). The twin of isNoiseExchange (noise.ts). substr(), not LIKE: `_` in the prefix is a wildcard.
 */
export declare const NOISE_EXCHANGE_SQL: string;
export declare const knnK: (k: number) => number;
/** The next k when `passed` turns of `want` came back: each round scans every vector, so twice what that rate asks for. */
export declare const nextK: (k: number, want: number, passed: number) => number;
export declare function searchConversations(query: string, options?: SearchOptions): Promise<SearchHit[]>;
/** searchConversations plus how the search ran - pass both to formatResults. */
export declare function searchConversationsDetailed(query: string, options?: SearchOptions): Promise<{
    results: SearchHit[];
    meta: SearchMeta;
}>;
export declare const passageBudget: (limit: number) => number;
/**
 * One ranking out of the two sides of a multi-concept search, cut to `limit`, by reciprocal rank: at the same rank the
 * keyword match is first. A conversation on both lists is above every one that is on one of them only, because the
 * constant is no less than either list is long, and is listed as its keyword match.
 */
export declare function fuse<T extends {
    turn: string;
}>(keyword: readonly T[], semantic: readonly T[], limit: number): T[];
/**
 * Conversations that match ALL concepts, in one ranking: those that have every word of every concept, and those in
 * which every concept has a semantically near exchange.
 */
export declare function searchMultipleConcepts(concepts: string[], options?: Omit<SearchOptions, 'mode'>): Promise<MultiConceptResult[]>;
/**
 * The best other conversations for the words of all concepts taken together, to fill `limit` when fewer than that
 * match every concept. They are no matches: formatMultiConceptResults lists them apart from `found`.
 */
export declare function closestToConcepts(concepts: string[], options: Omit<SearchOptions, 'mode'>, found: MultiConceptResult[]): Promise<SearchHit[]>;
/** Characters of a fact in the Related Knowledge section: the full text is one search_facts away. */
export declare const KNOWLEDGE_FACT_CHARS = 300;
export type KnowledgeContext = Awaited<ReturnType<typeof getKnowledgeContext>>;
/** Facts close to a query, with their place in the ontology and a few of their neighbours. */
export declare function getKnowledgeContext(query: string, project?: string | null, limit?: number): Promise<{
    facts: {
        fact: string;
        category: import("./types.js").FactCategory;
        domain: string;
        categoryName: string;
        similarity: number;
        relatedFacts: {
            fact: string;
            relationType: string;
        }[];
        relatedOmitted: number;
    }[];
}>;
