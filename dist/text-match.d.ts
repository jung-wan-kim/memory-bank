/**
 * Finding the terms of a query in a text as the passage index cut them out of it (passages.ts) and as its tokenizer
 * folded them. The text is read once from left to right and no other text is made of it: judging the turns a search
 * proposes means going through hundreds of thousands of characters.
 *
 * Every UTF-16 code unit has a kind and a unit it is compared as, worked out the first time it is met.
 */
/** Where a word ends for the tokenizer of the index: also at these, which JavaScript takes for letters. */
export declare const WORD_BREAK: RegExp;
/** A term as the index holds it. */
export declare const foldTerm: (term: string) => string;
interface Needle {
    /** The term it is, and the words that begin with it, by their places. */
    term: number;
    words: number[];
    units: number[];
    /** The kind of letter that may not stand next to it; 0 for a piece of an unspaced run, which is found anywhere. */
    apart: number;
}
/** Terms to look for, and the words of the query, each under the term it begins with. */
export interface Needles {
    /** The terms that begin with the same unit together. The first list is empty: that of a unit no term begins with. */
    lists: Needle[][];
    /** The list of a unit as the index folds it, and as it stands in a text: the one table a scan looks at, filled as units are met. */
    begins: Map<number, number>;
    listOf: Uint8Array;
    terms: number;
    words: number[][];
}
export declare function needlesOf(terms: readonly string[], words?: ReadonlyArray<{
    text: string;
    term: number;
}>): Needles;
/** What a stretch of text has: how often each term, and the longest part of each word. */
export interface Held {
    counts: number[];
    shares: number[];
}
/**
 * What text[from, to) has of the needles, or undefined when it has none. A Korean word counts by the part of it that
 * is there: Korean changes the end of a word, not its start. `cut`: the text is words with a space between them.
 */
export declare function heldIn(wanted: Needles, text: string, from: number, to: number, cut?: boolean): Held | undefined;
export {};
