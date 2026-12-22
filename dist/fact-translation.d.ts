import type Database from 'better-sqlite3';
/** Facts with the Korean sentence that a model has made of their sentence. */
export interface Untranslated {
    id: string;
    fact: string;
}
export declare const untranslatedFacts: (db: Database.Database) => Untranslated[];
export declare const TRANSLATION_PROMPT = "Translate the following English texts to natural Korean. Keep technical terms (API names, tool names, framework names, file paths, CLI commands, variable names) in English. Return ONLY a JSON object that maps the number of each text to its translation, for example {\"1\": \"\u2026\", \"2\": \"\u2026\"}. No markdown wrapper.";
/**
 * The sentences are asked for by number. A model that leaves one out or joins two would otherwise move every sentence
 * after it to the wrong fact, and nothing in an answer without numbers says so.
 */
export declare const numbered: (facts: readonly Untranslated[]) => string;
/** Store the translations of an answer; returns how many, or null when it holds no such object. A fact that has changed since it was asked about gets none. */
export declare function saveTranslations(db: Database.Database, facts: readonly Untranslated[], answer: string): number | null;
