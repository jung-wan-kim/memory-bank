import type Database from 'better-sqlite3';
/** Most characters one answer of `search_ontology` has. Unlimited, the largest filter gave millions. */
export declare const ONTOLOGY_MAX_OUTPUT_CHARS = 20000;
export declare const ONTOLOGY_MAX_CATEGORIES = 200;
export interface OntologyBrowseParams {
    /** Parts of names, in any case. */
    domain?: string;
    category?: string;
    include_relations?: boolean;
    /** Facts shown for each category. 0: names and counts. */
    facts_per_category?: number;
    /** Categories listed for each domain, the largest first, after `category_offset` of them. */
    max_categories?: number;
    category_offset?: number;
}
/**
 * The answer of `search_ontology`: domains with their largest categories, and with a `category` filter (or
 * `facts_per_category`) the facts confirmed most. It says what was left out and how to get at it. `locale` is the one
 * of the session that reads it.
 */
export declare function formatOntologyBrowse(db: Database.Database, params: OntologyBrowseParams, locale?: string): string;
