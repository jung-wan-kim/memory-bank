import type { KnowledgeContext } from './search.js';
import type { MultiConceptResult, SearchResult } from './types.js';
/** What the search tools answer, as Markdown and as JSON. */
/** How a search ran: what tells "nothing matched" from "the search was cut short". */
export interface SearchMeta {
    /** The k of the last KNN, how many candidates it returned and how many of them passed the filters. */
    vector?: {
        k: number;
        candidates: number;
        matched: number;
        truncated: boolean;
    };
    text?: KeywordPass;
}
/** Whether the keyword index was used or every exchange scanned (and why); `partial`: too few turns have every word. */
export interface KeywordPass {
    path: 'fts' | 'like-scan';
    reason?: string;
    truncated: boolean;
    partial?: boolean;
}
export type SearchHit = SearchResult & {
    summary?: string;
};
/** What a caller should show with the results: what the search could not look at. */
export declare function searchNotes({ vector, text }?: SearchMeta): string[];
/** Characters of each message a json search result carries: the full exchange is one `read` away. */
export declare const SEARCH_JSON_MESSAGE_CHARS = 500;
export declare function searchResultsToJson(results: SearchHit[], meta: SearchMeta | undefined, mode: string): string;
/** `closest`: closestToConcepts(). */
export declare function multiConceptResultsToJson(results: MultiConceptResult[], concepts: string[], closest?: SearchHit[]): string;
export declare function formatResults(results: SearchHit[], meta?: SearchMeta): Promise<string>;
/** `closest`: closestToConcepts(), listed apart. */
export declare function formatMultiConceptResults(results: MultiConceptResult[], concepts: string[], closest?: SearchHit[]): Promise<string>;
/** The section under a search answer: facts close to the query. */
export declare function formatKnowledgeContext({ facts }: KnowledgeContext): string;
