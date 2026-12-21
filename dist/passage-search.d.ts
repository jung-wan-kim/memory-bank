import type Database from 'better-sqlite3';
import type { ConversationExchange } from './types.js';
import { type PassageRole, type PassageSpan } from './passages.js';
/** Turns each lane proposes (or `limit`, when that is larger). 60 / 40 and 100 / 60 rank no better, 25 / 15 worse. */
export declare const KEYWORD_POOL = 40;
export declare const SEMANTIC_POOL = 30;
/** Most passage texts one lookup reads to fill the pool (many of them can belong to one long turn). */
export declare const TEXTS_MAX = 4096;
/** A lookup term of the query. */
interface QueryTerm {
    text: string;
    /** How telling it is in this index (inverse passage frequency). */
    weight: number;
    /** Passages it is in. */
    count: number;
    /** The words of the query that begin with it, each with the weight of all its terms. */
    words: Array<{
        text: string;
        weight: number;
    }>;
}
export interface SearchQuery {
    terms: QueryTerm[];
    /** Sum of the terms' weights, and of the words': the denominators of the shares. */
    termTotal: number;
    wordTotal: number;
    /** The words of the query as they were written, without function words. */
    words: string[];
    /** Passages in the index. */
    texts: number;
    /** Per project: how fully the query names it (0-1). Projects it does not name are absent (analyzeQuery). */
    projects: Map<string, number>;
}
/** A query as the turns are searched for it: its words, and the projects it names. */
export declare function analyzeQuery(db: Database.Database, query: string): SearchQuery;
/** The terms and words of a query with their weights in this index. */
export declare function analyzeWords(db: Database.Database, query: string): SearchQuery;
/** The terms worth looking up: rarest first, within the entry budget, without the common ones when enough are left. */
export declare function lookupTerms(q: SearchQuery): string[];
/** Conditions on `exchanges AS e` (" AND ..."), with their parameters. */
export interface RowFilter {
    /** What the caller asked for (dates, agent). */
    clause: string;
    params: readonly string[];
    /** Turns that are never an answer (machine noise); no parameters. */
    exclude: string;
}
/**
 * Ids of the turns with a passage that holds the query's terms, best passage first (BM25), at most `want`.
 *
 * The filter is applied before the cut: when the best passages of the whole index do not fill `want` under it,
 * the lookup is repeated among the passages of the turns that pass, so a date range of a few days is searched
 * as thoroughly as the whole index.
 * A passage text that several turns hold - a prompt sent again, a document pasted twice - proposes the newest
 * of them only, and none when one of them is on the list already: ten copies of one text are one answer.
 * `truncated`: the lookup stopped at its ceiling before `want` turns were found.
 */
export declare function keywordTurns(db: Database.Database, q: SearchQuery, want: number, filter?: RowFilter): {
    ids: string[];
    truncated: boolean;
};
/** A passage of a turn that holds terms of the query; `score` orders the passages a result shows. */
export interface PassageMatch extends PassageSpan {
    role: PassageRole;
    score: number;
}
export type TurnToRank = Pick<ConversationExchange, 'project' | 'userMessage' | 'assistantMessage'>;
export interface TurnMatch {
    /** See the header; `words` is the score without the similarity. */
    score: number;
    words: number;
    /** The passages that hold terms of the query, best first. */
    passages: PassageMatch[];
}
/** Judge one turn against the query. `similarity`: cosine of the query and the turn's vector, when it has one. */
export declare function matchTurn(q: SearchQuery, turn: TurnToRank, similarity?: number): TurnMatch;
/** The words of the query (as they were written, particles after them aside) that a turn or its project's name has. */
export declare function wordsHeld(q: SearchQuery, turn: TurnToRank): string[];
/** What a turn that holds none of the query's terms (found by meaning alone) has to show: how its answer starts. */
export declare function openingPassage(turn: TurnToRank): PassageMatch | undefined;
/**
 * Which passages an answer shows: the best ones of all its turns together, within `budget` characters - a turn
 * that matched far less than the first one is listed without any. Measured against a fixed number per turn, the
 * same share of the answers is on the screen with a third fewer characters. Each list is in reading order.
 */
export declare function choosePassages(turns: ReadonlyArray<{
    score: number;
    passages: readonly PassageMatch[];
}>, budget: number): PassageMatch[][];
/** Where a stored passage of a turn is: in the turn's message, and on which line of the transcript. */
export interface PassagePlace extends PassageSpan {
    role: PassageRole;
    line: number | null;
}
/** The stored passages of a turn, in order; empty for a turn that is not cut yet. */
export declare function passagePlaces(db: Database.Database, exchangeId: string): PassagePlace[];
/**
 * The line a result sends its reader to: the message of the best passage that is in a message short enough to
 * read at once, or of the best passage when none is. `matches`: best first. Null when no line is known.
 */
export declare function lineToRead(places: readonly PassagePlace[], matches: readonly PassageMatch[]): number | null;
/** Whether some indexed turn has not been cut into passages yet, so the whole-turn keyword index has to be asked too. */
export declare function passagesPending(db: Database.Database): boolean;
export {};
