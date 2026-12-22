import type Database from 'better-sqlite3';
import type { Fact } from './types.js';
/** So many of the facts of a session's beginning may be global ones. */
export declare const TOP_FACTS_GLOBAL_MAX = 3;
export declare function topFactsGlobalMax(setting: string | undefined): number;
/**
 * The facts a session begins with: those of its project, then at most `globalMax` global ones. These never take the
 * place of the project's, and a place the project cannot fill stays empty.
 *
 * Within each part they are ordered by how often a fact was confirmed (up to 4 times: every merge counts as one, so it
 * grows with what is repeated), by how recently it changed (within 7, 30 or 90 days), and by whether it is of this very
 * folder. Nearly all facts were confirmed once, so the later one of two equals comes first, and then the id decides:
 * the same facts always make the same block.
 */
export declare function getTopFacts(db: Database.Database, project: string, limit?: number, { globalMax }?: {
    globalMax?: number;
}): Fact[];
