import type Database from 'better-sqlite3';
import type { Fact } from './types.js';
type Member = Pick<Fact, 'id' | 'fact' | 'scope_type' | 'scope_project'>;
/** The groups, oldest fact first. */
export declare function findExactDuplicateGroups(db: Database.Database): Member[][];
/** Merge the groups in one transaction, with a copy of what it changes in a new table. */
export declare function applyExactDedupe(db: Database.Database, groups: Member[][], { counts, now }: {
    counts: 'sum' | 'keep';
    now?: Date;
}): {
    groups: number;
    deactivated: number;
    groupsChangedSinceCheck: number;
    backupTable: string | null;
};
/**
 * Undo a run from its table: the facts it switched off come back, and the survivor gives back the count, the sources and
 * the time, all unless changed since. Each group is undone once: again would undo what a later clean-up did.
 */
export declare function restoreExactDedupe(db: Database.Database, table: string): {
    reactivated: number;
    survivorsRestored: number;
    skippedChanged: number;
};
export {};
