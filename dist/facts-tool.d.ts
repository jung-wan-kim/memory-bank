import type Database from 'better-sqlite3';
/**
 * What the fact tools answer, given the vector of the question. An answer has a size of its own, however much the
 * database holds, and says what it leaves out.
 */
/** Conversations listed for a traced fact, which can name thousands. */
export declare const TRACE_MAX_SOURCES = 5;
/** Connected facts listed for a seed of explore_graph, and the characters of each. */
export declare const EXPLORE_MAX_CONNECTED = 20;
export declare const EXPLORE_FACT_CHARS = 300;
export interface FactSearchParams {
    query: string;
    project: string;
    category?: string;
    coding_agent?: string;
    tags?: string[];
    include_revisions?: boolean;
    limit: number;
}
export declare function formatFactSearch(db: Database.Database, embedding: number[], params: FactSearchParams): string;
export declare function formatFactTrace(db: Database.Database, embedding: number[], params: {
    query: string;
    project: string;
    limit: number;
}): string;
export declare function formatCrossProjectInsights(db: Database.Database, embedding: number[], params: {
    query: string;
    currentProject: string;
    limit: number;
}): string;
/** The facts it begins with are of the project. What they are connected to is followed into others: that is what the tool is for. */
export declare function formatGraphExploration(db: Database.Database, embedding: number[], params: {
    query: string;
    hops: number;
    project?: string;
}): string;
/** The totals of the whole graph. They are counted in indexes, and once for as long as nothing changes. */
export declare const formatGraphStats: (db: Database.Database) => string;
