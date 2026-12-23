import type Database from 'better-sqlite3';
import type { Fact } from './types.js';
/**
 * Labels that people give to facts. The model puts facts into domains and categories, which nobody else can change;
 * nothing but the program of a person writes tags, and they stay when a fact is classified or embedded again.
 */
export declare const MAX_TAG_LENGTH = 64;
export declare const MAX_TAGS_PER_FACT = 32;
/** Two spellings of one tag have the same key: case, the Unicode form and the kind of white space do not count. */
export declare function tagKey(tag: string): string;
/** What is stored for a tag that somebody typed, or null when it cannot be one: letters, digits and - _ . / :, and no marks that some scripts put on letters. */
export declare function normalizeTag(typed: string): string | null;
/** Whether tags are all, or any, of the wanted ones, which are keys. */
export declare function hasTags(tags: readonly string[], wanted: readonly string[], match?: 'all' | 'any'): boolean;
/** The tags of a fact. Throws when there is no such fact. */
export declare function getFactTags(db: Database.Database, factId: string): string[];
/** Add tags, all or none: with one that cannot be a tag, or too many of them, nothing changes. */
export declare function addFactTags(db: Database.Database, factId: string, typed: string[]): {
    tags: string[];
    added: string[];
};
/** Take tags off. The ones that were not there are named. */
export declare function removeFactTags(db: Database.Database, factId: string, typed: string[]): {
    tags: string[];
    removed: string[];
    absent: string[];
};
/** Give a fact these tags and no others. */
export declare const setFactTags: (db: Database.Database, factId: string, typed: string[]) => string[];
/** The tags in use with the number of facts that have them, the most used first and then in the order of `locale`. */
export declare function listTags(db: Database.Database, { project, locale }?: {
    project?: string;
    locale?: string;
}): Array<{
    tag: string;
    count: number;
}>;
/** The facts with all of these tags, or any of them, the last changed first. */
export declare function findFactsByTags(db: Database.Database, typed: string[], { project, match, limit }?: {
    project?: string;
    match?: 'all' | 'any';
    limit?: number;
}): Fact[];
