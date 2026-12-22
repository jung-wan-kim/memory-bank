import type Database from 'better-sqlite3';
import type { Fact, OntologyRelation } from './types.js';
/**
 * Which facts the block of a prompt carries, and its text. The hook (inject-core.ts) and the replay bench
 * (bench/inject-replay.mjs) both run this code: a bench with a copy of it would measure the copy.
 */
export declare const TOP_K = 5;
/**
 * How far above the similarity to unrelated text a fact has to be. The model puts every pair of texts into a narrow
 * band, so there is no absolute limit: related pairs were 0.047 to 0.123 above, unrelated ones 0.028 to 0.091 below,
 * long compound facts leaked in up to 0.045.
 */
export declare const BASELINE_MARGIN = 0.045;
export declare const MAX_CONTEXT_FACTS = 8;
export declare const BLOCK_CHAR_BUDGET = 1000;
export declare const BLOCK_HEADER = "\uD83D\uDCCC \uAD00\uB828 \uACFC\uAC70 \uACB0\uC815:";
export declare const REL_SCORE_CAP = 30;
export interface InjectSelectOptions {
    /** Keep a SUPPORTS or INFLUENCES neighbour only this far above the baseline (null: keep all of them). */
    relMargin: number | null;
    /** Facts of the whole repository family (project-family.ts), not of the folder alone. */
    scopeFamily: boolean;
    /** For the bench: the facts and the relations there were at the moment it replays. */
    visibleFactId?: (id: string) => boolean;
    visibleRelation?: (relation: OntologyRelation) => boolean;
}
/** What the bench decided (docs/bench/2026-10-19-inject-replay.md, decisions block). */
export declare const PRODUCTION_SELECT_OPTIONS: Readonly<InjectSelectOptions>;
export interface SelectedLine {
    fact: Fact;
    /** What it is to the fact it was found through, '' for one found by itself. A correction stands behind what it corrects. */
    note: string;
    origin: 'vec' | 'rel';
    margin: number | null;
}
export interface InjectSelection {
    /** Not everything near was looked at. */
    searchTruncated: boolean;
    candidates: number;
    /** How far above the baseline each candidate is, nearest first. */
    topMargins: number[];
    gated: Array<{
        fact: Fact;
        margin: number;
    }>;
    lines: SelectedLine[];
    /** With `relMargin`: neighbours below it, and neighbours nobody looked at. */
    relGatedOut: number;
    relUnscored: number;
    timings: {
        search_ms: number;
        related_ms?: number;
    };
}
/** The facts nearest to a prompt that are near enough, what corrects them, and then neighbours of the first three. */
export declare function selectInjectFacts(db: Database.Database, embedding: number[], baseline: number, project: string, opts?: Readonly<InjectSelectOptions>): InjectSelection;
/** The block as lines: as many of the items as fit (the first `shown`), but no fact without the correction behind it. */
export declare function formatInjectBlock(items: ReadonlyArray<{
    fact: Fact;
    note: string;
}>): {
    lines: string[];
    shown: number;
};
