import type Database from 'better-sqlite3';
export interface RepeatMatch {
    exchangeId: string;
    project: string;
    timestamp: string;
    userMessage: string;
    assistantSummary: string;
    similarity: number;
    archivePath: string;
    lineStart: number;
    lineEnd: number;
}
/**
 * Turns whose question was like this one, the most similar first. The search itself is limited to the project and to
 * vectors of the current model: filtered afterwards, nearer turns of other projects would leave none of its own.
 * Every id it is limited to has to be one in the vector table: with one that is not, sqlite-vec finds nothing at all.
 * `embedding` and `db`: those the caller has at hand; a database given here stays open.
 */
export declare function detectRepeat(prompt: string, project: string | null, limit?: number, threshold?: number, { embedding, db: given }?: {
    embedding?: number[];
    db?: Database.Database;
}): Promise<RepeatMatch[]>;
export declare function formatRepeatContext(matches: RepeatMatch[]): string;
