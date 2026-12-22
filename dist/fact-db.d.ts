import type Database from 'better-sqlite3';
import type { Fact, FactRevision } from './types.js';
type Row = Record<string, unknown>;
export declare const parseTags: (stored: unknown) => string[];
export declare function rowToFact(row: Row): Fact;
export interface NewFact {
    fact: string;
    category: string;
    scope_type: string;
    scope_project: string | null;
    source_exchange_ids: string[];
    /** The vector of the sentence. Without it no search finds the fact until the re-embedding worker has made one. */
    embedding: number[] | null;
    /** Default: claude-code. */
    coding_agent?: string;
    /** The sentence in Korean, with its vector: a question in Korean is nearer to that. */
    fact_kr?: string | null;
    embedding_kr?: number[] | null;
}
export declare function insertFact(db: Database.Database, params: NewFact): string;
/** The fact as it is stored now, or null when it is gone or switched off. */
export declare function getActiveFact(db: Database.Database, id: string): Fact | null;
export interface FactChanges {
    /** Another sentence, the reason for it and, if not now, when it was given. The old one goes into the history of the fact. */
    fact?: string;
    reason?: string | null;
    at?: string;
    /** The vector of the sentence. A sentence that changes without one is not found until the re-embedding worker has made it. */
    embedding?: number[] | null;
    /** The sentence in Korean. When it is not given with another sentence there is none: the old one says the old sentence. */
    fact_kr?: string | null;
    embedding_kr?: number[] | null;
    /** The confirmations and the sources of a fact that is merged into this one. */
    consolidated_count_add?: number;
    add_source_exchange_ids?: string[];
}
export declare function updateFact(db: Database.Database, id: string, changes: FactChanges): void;
/** The Korean sentence of a fact, or null. `vector` is null when it has none, as that of a fact that is switched off. */
export declare function getFactKorean(db: Database.Database, id: string): {
    text: string;
    vector: number[] | null;
} | null;
/** Give a fact its Korean sentence. That is no change of the fact: `updated_at`, which says how recent it is, stays. */
export declare function setFactKorean(db: Database.Database, id: string, text: string, vector: number[]): void;
/** Switch a fact off: it stays, and nothing finds it. */
export declare function deactivateFact(db: Database.Database, id: string): void;
export declare function insertRevision(db: Database.Database, revision: Omit<FactRevision, 'id' | 'created_at'>, at?: string): string;
/** The last one first. */
export declare const getRevisions: (db: Database.Database, factId: string) => FactRevision[];
export {};
