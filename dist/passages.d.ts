import type Database from 'better-sqlite3';
/**
 * The passage index: every turn cut into short passages, each found by its words, so that a search can answer with the
 * passage and not with the beginning of the turn. No text is copied - a passage is a range of a message in `exchanges`.
 *  - `passage_owners`: a turn that has been cut, by which version of the rules, and the lines its answer is on;
 *  - `passages`: its passages, in order;
 *  - `passage_texts`: one row for a text, however many turns repeat it (a third of all passages are repeated prompts);
 *  - `passages_fts`: the terms of each text, under the same id.
 */
/** Raise it when splitPassages or passageTerms return something else: every turn is cut again then. */
export declare const PASSAGE_VERSION = 1;
export declare const PASSAGE_TARGET_CHARS = 200;
export declare const PASSAGE_MAX_CHARS = 280;
/**
 * `passage_owners.answers`: where in the answer each of its messages starts, and its line, as JSON; NULL until that was
 * looked for. A passage can hold the end of one message and the whole of the next, so it has no line of its own.
 */
export declare const LINES_UNAVAILABLE = "[]";
/** Of a turn that has no passages: nothing is missing. */
export declare const NO_PASSAGES = "";
declare const ROLES: readonly ["user", "assistant"];
export type PassageRole = (typeof ROLES)[number];
export interface PassageSpan {
    start: number;
    end: number;
}
/** Cut a message: ranges in order that begin and end with a character that is no space, and together hold every such one. */
export declare function splitPassages(text: string, target?: number, max?: number): PassageSpan[];
/** All but letters and digits, and the letters that were marks in Unicode 6.1, by which the tokenizer of SQLite goes. */
export declare const BETWEEN_WORDS: RegExp;
export declare const isUnspaced: (word: string) => boolean;
/** The words of a text in lower case, cut where an unspaced script begins or ends. */
export declare const passageWords: (text: string) => string[];
/**
 * What a word is found by: itself, or its overlapping pairs of characters in an unspaced script. "설정을" and "설정이"
 * have the pair of "설정", and the ranking makes little of the pairs that are in every sentence.
 */
export declare function termsOfWord(word: string): string[];
/** The terms of a text, for the index and for a query. */
export declare const passageTerms: (text: string) => string[];
/** The same for texts that differ in white space only, which have the same terms; another one in each version. */
export declare const passageHash: (text: string, version?: number) => Buffer;
/** An older database that is only read has none. */
export declare const hasPassageTables: (db: Database.Database) => boolean;
/** A text as it comes back from the database: half of a character is stored as U+FFFD. */
export declare const asStored: (text: string) => string;
export interface PreparedPassage extends PassageSpan {
    role: PassageRole;
    text: string;
}
/** Cut a turn: the question, then the answer. */
export declare const passagesOfTurn: ({ userMessage, assistantMessage }: {
    userMessage: string;
    assistantMessage: string;
}) => PreparedPassage[];
/** Where in the answer of a turn each of its messages starts, and its line in the transcript, in order. */
export type AnswerLines = ReadonlyArray<{
    start: number;
    line: number;
}>;
export declare const storedLines: (lines: AnswerLines) => string;
/** Store the passages of a turn in the place of those it had, in the transaction that writes or has just read the turn. */
export declare function writePassages(db: Database.Database, exchangeId: string, passages: readonly PreparedPassage[], lines?: AnswerLines): void;
export {};
