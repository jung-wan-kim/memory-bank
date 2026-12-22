import { type SyncFactRefusal } from './import-guard.js';
/**
 * What the folder sync/ holds, for the devices that share it: a file per table with a JSON object per line, and
 * meta.json, which says what the files were when they were written. What a device keeps for itself (vectors, attempts,
 * name keys) is not in them. Versions up to 1.10.0 read and write the same files with fewer columns.
 */
export type Value = string | number | null;
export type Row = Record<string, Value>;
/** What to store for what a line says, or undefined when no row can have that. `now` is the moment of the import. */
type Reading = (said: unknown, now: string) => Value | undefined;
export interface SyncFile {
    name: string;
    table: string;
    /** How meta.json calls the number of its lines. */
    count: 'facts_count' | 'domains_count' | 'categories_count' | 'relations_count';
    /** Which rows of the table go into it. */
    rows: string;
    columns: Record<string, Reading>;
    /** Members of a line that are no column of the table: how to read them from the database. */
    derived?: Record<string, string>;
}
export declare const FACTS: SyncFile;
export declare const DOMAINS: SyncFile;
export declare const CATEGORIES: SyncFile;
export declare const RELATIONS: SyncFile;
/** In the order they are written; meta.json comes last. */
export declare const SYNC_FILES: SyncFile[];
/** The row of a line, or null when it is none: no JSON object, or a value in it that no row can have. */
export declare function rowOf(line: string, file: SyncFile, now: string): Row | null;
/**
 * Why a fact is not handed on and not taken over, or null. The export and the import ask the same question, so no
 * device gets lines it refuses at every start. Labels are text that is shown, so they are judged like the sentence.
 */
export declare function refusalOf(fact: Row): SyncFactRefusal | null;
export interface SyncMeta extends Record<SyncFile['count'], number> {
    exported_at: string;
    hostname: string;
    files: Record<string, {
        sha256: string;
        bytes: number;
    }>;
    /** Active facts that are not in the files: how many, and why (never which). */
    withheld_facts: {
        count: number;
        by_reason: Record<string, number>;
    };
}
export declare const getSyncDir: () => string;
/** The meta.json in the folder, or null when there is none that can be read. It may be another device's. */
export declare function metaIn(folder: string): {
    text: string;
    meta: Partial<SyncMeta> | null;
} | null;
/**
 * The files that are missing or not as long as meta.json says: the folder was read while an export or the program that
 * carries it between devices was still writing. [] when there is no meta.json that says so.
 */
export declare function syncFilesNotMatchingMeta(folder: string): string[];
export {};
