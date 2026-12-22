import type Database from 'better-sqlite3';
import { getSyncDir } from './sync-files.js';
export { getSyncDir };
export interface SyncExport {
    facts: number;
    domains: number;
    categories: number;
    relations: number;
    /** The files this call wrote; none when nothing changed. */
    written: string[];
    /** Active facts an import would refuse: they stay here and are not in the files. */
    withheld: number;
    withheldByReason: Record<string, number>;
}
/**
 * Whether the folder holds what this device exported last and the database still has every row it had then: an import
 * would add nothing, so it need not read the files.
 */
export declare function ownExportStillInDb(db: Database.Database, folder: string): boolean;
/**
 * Write the active facts and their ontology into sync/ for the other devices. Only what changed is written, and
 * meta.json last.
 */
export declare function exportForSync(): SyncExport;
/** One line for a log: what went, what was written, and what stays here and why (kinds and numbers, never which). */
export declare function describeExport({ facts, domains, relations, written, withheld, withheldByReason }: SyncExport): string;
