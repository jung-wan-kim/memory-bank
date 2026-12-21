import type Database from 'better-sqlite3';
/**
 * Passage index over the conversations: every turn cut into short passages, each findable by its words.
 *
 * Why: a turn used to be found through ONE vector made from its first 2,000 characters (and of those the model
 * reads 512 tokens, about 1,000 Korean characters) and through a keyword index of whole words over the whole
 * turn. On the measured index 63% of the turns are longer than that window and in 43% of them the answer lay
 * outside it altogether; a Korean word with a particle attached was a different word; and the result showed the
 * first 200 characters of the question, so the answer itself was visible in 2% of the searches.
 *
 * What is stored:
 *  - `passage_owners`: one row per indexed turn (its exchange id under a small integer) with the version of the
 *    splitter that cut it. A turn without a row at PASSAGE_VERSION has not been cut yet; the search keeps using
 *    the whole-turn keyword index for it, so nothing is out of reach while a backfill runs.
 *  - `passages`: where each passage lies in the turn's stored messages (role + character range) and, when the
 *    transcript was read, the physical line of the message that holds it (`passage_owners.lines`: LINES_*).
 *  - `passage_texts`: one row per DISTINCT passage text. Skill bodies, pipeline prompts and pasted documents
 *    repeat across turns (a third of all passage text on the measured index), so a text is indexed once however
 *    many turns hold it - and a phrase of a prompt that was sent 134 times counts as one text in the ranking.
 *  - `passages_fts`: the keyword index over passageTerms(), keyed by passage_texts.id. No message text is
 *    copied: a passage is sliced out of `exchanges` when it is shown.
 *
 * Passages have no vectors of their own. That was built and measured first (docs/bench/2026-12-22-passages.md):
 * about an hour of CPU for this index and +3 points of Hit@10 over the ranking in passage-search.ts, which gets
 * more out of the one vector each turn already has.
 *
 * Consistency with code that does not know these tables (an older version sharing the database, a maintenance
 * command): deleting or replacing an `exchanges` row removes its passages through a trigger that touches
 * ordinary tables only. The index rows of a text no turn holds any more are removed by
 * collectUnusedPassageTexts().
 */
/** Whether the lines of a turn's passages are recorded: not looked up yet, recorded, or not to be had. */
export declare const LINES_PENDING = 0;
export declare const LINES_RECORDED = 1;
/** The transcript is gone or unreadable, or does not hold the stored text at that place. */
export declare const LINES_UNAVAILABLE = 2;
/** Bump when splitPassages or passageTerms change what they return: turns cut by an older version are cut again. */
export declare const PASSAGE_VERSION = 1;
/**
 * A passage ends at the first paragraph / line / sentence end after half of the target, never past the max.
 * Measured at 200/280, 300/420, 360/480 and 480/640: the ranking is the same within noise, and the short ones
 * put the answer on the screen with about half the characters.
 */
export declare const PASSAGE_TARGET_CHARS = 200;
export declare const PASSAGE_MAX_CHARS = 280;
export type PassageRole = 'user' | 'assistant';
export declare const roleOfCode: (code: number) => PassageRole;
export interface PassageSpan {
    start: number;
    end: number;
}
/**
 * Cut a message into passages: consecutive, trimmed, non-empty character ranges that together hold every
 * non-space character of it exactly once.
 */
export declare function splitPassages(text: string, target?: number, max?: number): PassageSpan[];
export declare const isUnspaced: (word: string) => boolean;
/** The words of a text: lower-cased runs of letters and digits, cut where an unspaced script begins or ends. */
export declare function passageWords(text: string): string[];
/**
 * The index terms of one word. A Latin word or a number is one term. A Hangul run becomes its overlapping
 * two-character pieces: Korean attaches particles to the word ("설정을", "설정이") and writes compounds with or
 * without spaces, so whole words miss; the pieces of "설정" are in every form, and the ranking discounts the
 * pieces that are in every sentence. Chinese and Japanese runs are cut the same way. A single character stays.
 */
export declare function termsOfWord(word: string): string[];
/** The terms of a text, as the keyword index holds them and as a query is looked up. */
export declare function passageTerms(text: string): string[];
/** Identity of a passage text: white space folded, so a re-wrapped copy is the same text. */
export declare function passageHash(text: string): Buffer;
export declare const PASSAGE_TABLES: readonly ["passage_owners", "passages", "passage_texts", "passages_fts"];
/** Whether the passage tables are in this database (an older database gets them on its next writable open). */
export declare function hasPassageTables(db: Database.Database): boolean;
/** Create the passage tables. Idempotent; creates nothing that has to read existing rows. */
export declare function ensurePassageTables(db: Database.Database): void;
/** The messages of one turn, with the physical line each part of them came from when that is known. */
export interface TurnText {
    userMessage: string;
    assistantMessage: string;
    /** Line of the user message in the transcript. */
    userLine?: number;
    /** Where each assistant message starts in `assistantMessage`, and its line in the transcript, in order. */
    assistantLines?: ReadonlyArray<{
        start: number;
        line: number;
    }>;
}
export interface PreparedPassage extends PassageSpan {
    role: PassageRole;
    line: number | null;
    text: string;
    hash: Buffer;
}
/** Cut one turn: its user message, then its answer. */
export declare function passagesOfTurn(turn: TurnText): PreparedPassage[];
/**
 * Store the passages of one indexed turn, replacing what was stored for it. Call inside the transaction that
 * writes (or has just read) the exchange row, so a turn and its passages are never seen apart.
 * `lines`: left out, it follows from the passages - recorded when each of them has its line.
 */
export declare function writePassages(db: Database.Database, exchangeId: string, passages: readonly PreparedPassage[], lines?: number): void;
/** Whether the index holds a text no turn holds any more. */
export declare function hasUnusedPassageTexts(db: Database.Database): boolean;
/**
 * Remove the index rows of texts no turn holds any more (their turns were deleted, replaced by a longer
 * snapshot, or cut again). At most `max` per call, in one short transaction; returns how many went.
 */
export declare function collectUnusedPassageTexts(db: Database.Database, max?: number): number;
