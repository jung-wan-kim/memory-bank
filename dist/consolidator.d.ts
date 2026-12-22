import type Database from 'better-sqlite3';
import { type ConsolidateFailure } from './consolidate-health.js';
export declare const CONSOLIDATION_SYSTEM_PROMPT = "Compare two facts and determine their relationship.\n\n## Relationship types (choose one)\n- DUPLICATE: same content - merge\n- CONTRADICTION: conflicting - new fact replaces old\n- EVOLUTION: old fact evolved - update\n- INDEPENDENT: separate - keep both\n\n## Output format\n{\n  \"relation\": \"DUPLICATE|CONTRADICTION|EVOLUTION|INDEPENDENT\",\n  \"merged_fact\": \"<the final fact sentence for DUPLICATE/CONTRADICTION/EVOLUTION, written out>\",\n  \"merged_fact_kr\": \"<merged_fact in natural Korean>\",\n  \"reason\": \"one-line justification\"\n}\n(merged_fact_kr: the same sentence as merged_fact, in natural Korean \u2014 API/tool/framework names, file paths and commands stay in English.)";
/** The comparisons one run may ask the model for. */
export declare const MAX_HAIKU_CALLS = 10;
/** Runs in which the provider refuses the request about a fact before that fact is passed over. */
export declare const MAX_REFUSALS = 3;
export interface ConsolidationRun {
    /** Facts the run is done with, and the last of them. */
    processed: number;
    position: string | null;
    /** Calls made, whatever came of them. */
    haikuCalls: number;
    merged: number;
    contradictions: number;
    evolutions: number;
    /** Facts whose sentence changed, and of those the ones left without a Korean sentence. */
    rewrites: number;
    rewritesWithoutKorean: number;
    /** Verdicts not applied: another process changed one of the two facts while the model was asked. */
    changedPairs: number;
    /** Searches that ended at the KNN limit with neighbours possibly unread. */
    cappedSearches: number;
    /** The last failure. `held`: the run ended there and the next one begins with this fact. */
    lastError: (ConsolidateFailure & {
        factId: string;
        held: boolean;
    }) | null;
}
/** JSON strings: a fact with quotes or line breaks in it cannot pass for another line of the question. */
export declare const buildConsolidationPrompt: (existingFact: string, newFact: string) => string;
/** Compare every fact stored since the last run with its neighbours, one after the other, until the budget is spent. */
export declare function consolidateAllPending(db: Database.Database): Promise<ConsolidationRun>;
