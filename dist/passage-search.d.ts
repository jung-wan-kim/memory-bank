import type Database from 'better-sqlite3';
import type { ConversationExchange } from './types.js';
import { type PassageRole, type PassageSpan } from './passages.js';
import { type Needles } from './text-match.js';
/**
 * Ranking of the default (`both`) conversation search.
 *
 * Two lanes propose turns - the keyword index over passages here, the vectors of the turns in search.ts - and one
 * score, worked out from the text of the turn, orders them: a turn is judged the same whichever lane proposed it.
 *   3.5 x keyword     BM25 of its best passage, as a share of the most this query could score
 *   1.5 x window      share of the query's terms in one passage and the ones next to it
 *   1.4 x word        share of the query's words that are in one passage as they were written
 *   0.9 x project     how fully the query names the turn's project ("memory-bank push blocked")
 *   4.0 x similarity  cosine of the query and the turn's vector
 * The first four are shares (0 to 1) of what the query asks for, not of the best hit: when no turn has the words they
 * are all near 0 and the similarity decides. The weights were fitted (docs/bench/2026-12-22-passages.md).
 */
export declare const WEIGHT: {
    readonly keyword: 3.5;
    readonly window: 1.5;
    readonly word: 1.4;
    readonly project: 0.9;
    readonly similarity: 4;
};
/** Turns each lane proposes at least. From 25 / 15 to 100 / 60 rank the same (docs/bench/2026-12-22-passages.md). */
export declare const KEYWORD_POOL = 50;
export declare const SEMANTIC_POOL = 30;
/** Similarity assumed for a turn without a vector: what this model gives two unrelated texts. */
export declare const UNKNOWN_SIMILARITY = 0.8;
export declare const MIN_LOOKUP_TERMS = 3;
/** Index entries one lookup reads at most, unless its MIN_LOOKUP_TERMS rarest terms alone have more. */
export declare const ENTRY_BUDGET = 20000;
export declare const MAX_QUERY_TERMS = 60;
/** Most passage texts one lookup goes through to fill the pool (many of them can belong to one long turn). */
export declare const TEXTS_MAX = 4096;
/** The statement of `sql` on this connection, compiled once. Not for one that is still being iterated. */
export declare function statement(db: Database.Database, sql: string): Database.Statement;
/** A lookup term of the query. */
interface QueryTerm {
    text: string;
    /** How telling it is in this index (inverse passage frequency). */
    weight: number;
    /** Passage texts it is in. */
    count: number;
    /** Those texts by their ids, one entry per occurrence; undefined for a term this search did not look up (lookUp). */
    texts?: number[];
}
/** A word of the query as it was written. Function words are not among them. */
interface QueryWord {
    text: string;
    weight: number;
    /** The term it begins with (place in SearchQuery.terms), and all its terms; undefined: past MAX_QUERY_TERMS. */
    term: number;
    pieces: Array<number | undefined>;
}
export interface SearchQuery {
    /** As it was asked. */
    query: string;
    terms: QueryTerm[];
    words: QueryWord[];
    /** Sum of the terms' weights, and of the words': the denominators of the shares (1 when there are none). */
    termTotal: number;
    wordTotal: number;
    /** Passage texts in the index. */
    texts: number;
    /** Per project: how fully the query names it (0-1). Projects it does not name are absent (analyzeQuery). */
    projects: Map<string, number>;
    /** The terms, and the words, as they are looked for in a text. */
    termNeedles: Needles;
    wordNeedles: Needles;
    /** By the id of a passage text: the weight of the looked-up terms it holds (lookUp). */
    scores?: Float64Array;
    /** The common terms were looked up as well (lookUpTheRest). */
    isWhole?: boolean;
    /** What was read of the index for this query, by any search: the texts of a term, and turns (outlineTurns). */
    postings: Map<string, number[]>;
    outlines: Map<string, Outline>;
}
/** The rarer something is among `total`, the more it tells (the inverse document frequency of BM25). An index can hold more than there is. */
export declare const rarity: (total: number, holding: number) => number;
/** A query as the turns are searched for it: its words, and the projects it names. */
export declare function analyzeQuery(db: Database.Database, query: string): SearchQuery;
/** The terms and words of a query with their weights in this index. */
export declare function analyzeWords(db: Database.Database, query: string): SearchQuery;
/** The terms worth looking up: rarest first, within the entry budget, without the common ones when enough are left. */
export declare function lookupTerms({ terms, texts }: Pick<SearchQuery, 'terms' | 'texts'>): QueryTerm[];
/** Look up the terms that were left out as well, for an answer that is not full without them. False: there are none, or it was done. */
export declare function lookUpTheRest(db: Database.Database, q: SearchQuery): boolean;
/**
 * The `want` texts that hold most of the looked-up terms, `among` these or all; of equal ones the newest first. How
 * often a text holds a term and how long it is count for nothing here: with them (BM25) no more is found, and having
 * FTS5 rank its matches takes more than twice as long.
 */
export declare function bestTexts(scores: Float64Array, want: number, among?: ReadonlySet<number>): number[];
/** Conditions on `exchanges AS e` (" AND ..."), with their parameters. */
export interface RowFilter {
    /** What the caller asked for (dates, agent). */
    clause: string;
    params: readonly string[];
    /** Turns that are never an answer (machine noise); no parameters. They have no passages. */
    exclude: string;
}
/** A turn by its place, `<first line>:<file>`: a growing session is indexed again with the same turn under a new id. */
export declare const TURN = "e.line_start || ':' || e.archive_path";
export declare const fileOf: (turn: string) => string;
/**
 * The turns with a passage that holds terms of the query, the passage with most of them first, at most `want`.
 *
 * The filter is applied before the cut: when the best passages of the whole index do not fill `want` under it, the
 * lookup is repeated among the passages of the turns that pass, so a date range of a few days is searched as
 * thoroughly as the whole index.
 * A passage text that several turns hold - a prompt sent again, a document pasted twice - proposes the newest of them
 * only, and none when one of them is on the list already; the others follow when nothing else is left to propose.
 * `within`: only the passages with these texts. `truncated`: the lookup stopped at its ceiling before `want` turns
 * were found.
 */
export declare function keywordTurns(db: Database.Database, q: SearchQuery, want: number, filter: RowFilter, within?: ReadonlySet<number>): {
    turns: string[];
    truncated: boolean;
};
/**
 * The turns with one of the best passages for the query that are in a conversation which can have all its words: one
 * of these turns holds the word in the fewest texts. Any conversation can when a project can have each word in its name.
 */
export declare function turnsAroundRarestWord(db: Database.Database, q: SearchQuery, want: number, filter: RowFilter): Outline[];
/** What the index tells about a turn without its text being read. */
export interface Outline {
    turn: string;
    id: string;
    project: string;
    timestamp: string;
    lineEnd: number;
    embeddingVersion: number | null;
    /** The same for two turns with the same text. */
    text: string;
    /** matchTurn().words is not above this. */
    most: number;
    /** Whether its messages can hold each word of the query (by its place in SearchQuery.words). */
    maybe: boolean[];
}
/** The outlines of turns, each of its most complete snapshot. A turn that has no passages can hold anything. */
export declare function outlineTurns(db: Database.Database, q: SearchQuery, turns: readonly string[]): Outline[];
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
/** The words of the query (by their place in it) that one of the texts has, particles after them aside. */
export declare function wordsHeld(q: SearchQuery, ...texts: string[]): number[];
/** What a turn that holds none of the query's terms (found by meaning alone) has to show: how its answer starts. */
export declare function openingPassage(turn: TurnToRank): PassageMatch[];
/**
 * Which passages an answer shows: the best ones of all its turns together, within `budget` characters (the first one
 * whatever its length) - a turn that matched far less than the first one is listed without any. In reading order.
 */
export declare function choosePassages(turns: ReadonlyArray<{
    score: number;
    passages: readonly PassageMatch[];
}>, budget: number): PassageMatch[][];
/** What of a passage is in one message of the transcript: a passage can hold the end of an answer and the beginning of the next. */
export interface PassagePart extends PassageSpan {
    role: PassageRole;
    /** Null when it is not known. */
    line: number | null;
    /** Characters of the whole message, and the weight of the query's terms that are in this part. */
    messageChars: number;
    weight: number;
}
/** These passages of a turn, each by the messages it is in. */
export declare function partsOf(db: Database.Database, q: SearchQuery, turn: ConversationExchange, passages: readonly PassageMatch[]): PassagePart[][];
/**
 * The line a result sends its reader to: the message of the best passage that is in a message short enough to read at
 * once, or of the best passage when none is. `passages`: best first. Null when no line is known.
 */
export declare function lineToRead(passages: ReadonlyArray<readonly PassagePart[]>): number | null;
/** Whether some indexed turn has not been cut into passages yet, so the whole-turn keyword index has to be asked too. */
export declare const passagesPending: (db: Database.Database) => boolean;
export {};
