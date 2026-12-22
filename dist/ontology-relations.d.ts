import type Database from 'better-sqlite3';
export declare const DETECT_RELATION_SYSTEM_PROMPT = "You are analyzing relationships between technical decision facts.\nGiven a new fact and an existing fact, determine if there is a meaningful relationship.\n\n## Relation types\n- INFLUENCES: new fact affects or shapes the existing fact's domain\n- SUPERSEDES: new fact replaces or overrides the existing fact\n- SUPPORTS: new fact provides evidence or reinforcement for the existing fact\n- CONTRADICTS: new fact conflicts with the existing fact\n\n## Rules\n- Only report a relation if it is clear and meaningful\n- If no meaningful relation exists, set has_relation to false\n\n## Output format (JSON only, no markdown)\n{\n  \"has_relation\": true,\n  \"relation_type\": \"INFLUENCES|SUPERSEDES|SUPPORTS|CONTRADICTS\",\n  \"reasoning\": \"one-line explanation\"\n}";
/**
 * Remember that the neighbours of these facts have to be judged, until that is done: the process can end before, and
 * the model can be out of reach.
 */
export declare function oweRelations(db: Database.Database, factIds: string[]): void;
/** A fact got another sentence: its category and relations were judged by the old one and are asked again. SUPERSEDES stays: it is about the times. */
export declare function judgeAgain(db: Database.Database, factId: string): void;
/** Facts that have waited for longer than `ageMs`, the longest first: a save may be at work on younger ones. */
export declare function owedRelations(db: Database.Database, limit: number, ageMs?: number): string[];
/** Judge the neighbours of these facts, until a call fails: the rest stays owed. Returns how many are done. */
export declare function settleRelations(db: Database.Database, factIds: string[], savedTogether?: ReadonlySet<string>): Promise<number>;
