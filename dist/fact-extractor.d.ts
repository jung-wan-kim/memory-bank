import type Database from 'better-sqlite3';
import type { ExtractedFact } from './types.js';
import { type NoClaim, type SessionClaim, type Turn } from './extraction-claim.js';
export declare const EXTRACTION_SYSTEM_PROMPT = "You are an expert at extracting long-term facts from conversations.\n\n## Rules\n- 1 fact = 1 sentence (concise)\n- Ignore trivial exchanges (greetings, \"yes\", \"thanks\")\n- Code snippets are NOT facts - extract only decisions/patterns\n- Credentials are NOT facts - never copy an API key, token, password or any other\n  secret value into a fact (that a credential exists, or where it is kept, can be one)\n- No duplicate facts within the same batch\n- Prefer durable facts (decisions, conventions, constraints, lessons) over\n  session-ephemeral details (\"user is currently editing file X\" is NOT a fact)\n- The session's environment is NOT a fact: where the project folder is, that it\n  is a git repository, which branch is checked out\n- Capture problem\u2192solution lessons as \"pattern\"\n  (e.g., \"X error in this project is caused by Y and fixed by Z\")\n\n## scope determination\n- project: specific files/paths/DB/API/framework/business logic\n- global: coding style, language/response format, common tool usage\n\n## Output format (JSON array)\n[\n  {\n    \"fact\": \"<one English sentence stating the fact>\",\n    \"fact_kr\": \"<the same sentence in natural Korean>\",\n    \"category\": \"decision\",\n    \"scope_type\": \"project\",\n    \"confidence\": 0.9\n  }\n]\n(This shows the shape only. Write real sentences in \"fact\" and \"fact_kr\" \u2014 never copy the bracketed text.)\n\n## fact_kr rules\n- Natural Korean translation of \"fact\"\n- Keep technical terms (API/tool/framework names, file paths, commands) in English\n\n## category choices\n- decision: architecture/technology decisions\n- preference: user preferences\n- pattern: repeated patterns\n- knowledge: project knowledge\n- constraint: constraints\n\n## confidence criteria\n- 0.9+: explicit decision/declaration\n- 0.7-0.9: inferred from behavior\n- Below 0.7: do not extract";
/** With this many batches the best fact of each fills the session's places: what a further call finds could not be stored. */
export declare const MAX_CALLS = 60;
/** Is a turn worth a model's time? */
export declare function isSubstantiveExchange(userMessage: string, assistantMessage: string): boolean;
export declare const buildExtractionPrompt: (turns: ReadonlyArray<Pick<Turn, "user_message" | "assistant_message">>) => string;
/** At most `max` of the batches, evenly spread: with two or more the first and the last are among them. */
export declare function selectSpreadBatches<T>(batches: T[], max: number): T[];
/** A fact with the turns the model was shown when it found it. */
interface FoundFact extends ExtractedFact {
    sources?: string[];
}
export declare const describeReasons: (losses: Record<string, number>) => string;
/** The same for two sentences that differ only in case, white space and what they end with. */
export declare const normalizeFactText: (fact: string) => string;
export declare const sessionFactCap: (batches: number) => number;
/**
 * At most `cap` facts, in the order they were found: the best of every batch, then the second best of each, and so on.
 * Where places run out in the middle of a round, the surer facts go first, and of equal ones the later batch's.
 */
export declare function selectFactsAcrossBatches<T extends {
    confidence: number;
}>(found: T[][], cap: number): T[];
/** Where a session's project facts belong: a linked worktree is gone one day, so they go to its repository, unless that one is excluded. */
export declare function extractionScopeProject(project: string): string;
/** Store the facts, all of them and with them the completion of the claim, or nothing. Then they get their place in the ontology. */
export declare function saveExtractedFacts(db: Database.Database, facts: FoundFact[], project: string, sourceExchangeIds: string[], codingAgent?: string, claim?: Pick<SessionClaim, 'renew'> & {
    complete: (saved: number) => void;
}): Promise<string[]>;
/** Another run took over; the provider was not to be had; or something of ours is broken. */
export type ExtractionFailureKind = 'handoff' | 'provider_transient' | 'internal';
export declare function classifyExtractionFailure(error: unknown): ExtractionFailureKind;
export type SkipReason = NoClaim | 'claim_error' | 'excluded_project';
export interface ExtractionRunResult {
    extracted: number;
    saved: number;
    /** Facts found that the session had no place for. */
    truncated?: number;
    /** Facts not stored because they carried a credential. */
    rejectedSecrets?: number;
    /** Facts not stored for another reason, by reason. */
    rejectedInvalid?: Record<string, number>;
    /** The project of the facts, when it is not the one given. */
    scopeProject?: string;
    /** Nothing was asked, and why. */
    skipped?: SkipReason;
}
/**
 * Extract what is new in a session. Throws when that fails; the session's row in the log then says when it is tried
 * again (extraction-claim.ts). `project` is where the session ended, for turns that do not say where they were.
 */
export declare function runFactExtraction(db: Database.Database, sessionId: string, project: string | null, codingAgent?: string, { claimVariant }?: {
    claimVariant?: 'worker' | 'hook';
}): Promise<ExtractionRunResult>;
export {};
