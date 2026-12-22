import Database from 'better-sqlite3';
import { type AgentSource } from './paths.js';
/**
 * From the folders where agents keep their transcripts into the archive and the index. Copying comes first, for the
 * transcripts are deleted after some weeks; then the text of all that is new, which is found by its words from then on;
 * then the vectors; and the summaries last (summaries.ts). What is new is decided by what the index has a record of
 * (archive-progress.ts), in the folders of the agents and in the archive: whatever a run that was killed, or another
 * one at the same time, has left undone, the next one finds it. Without anything new only folders are read. What
 * needs more than that is loaded when it is needed.
 */
export interface SyncResult {
    copied: number;
    skipped: number;
    /** Conversations of which turns were put into the index. */
    indexed: number;
    summarized: number;
    errors: Array<{
        file: string;
        error: string;
    }>;
}
export interface SyncRun extends SyncResult {
    /** Where the conversations that the agents have now are archived. */
    files: string[];
    /** Those that were read, how many of them have turns, and how many turns that is; excluded ones are not among them. */
    read: string[];
    withTurns: number;
    turns: number;
    excluded: string[];
}
export interface SyncOptions {
    /** Only the first conversation that has this in its name. */
    sessionId?: string;
    /** Only this transcript: for who knows which one has changed. The other folders are not looked into. */
    only?: string;
    /** Read all of them from the first line, whatever the index has a record of, and say how far that is. */
    again?: boolean;
    /** Leave it to the caller to write down that a session is excluded. */
    readOnly?: boolean;
    /** Write the text only. The next run without this comes back to the conversation for its vectors. */
    vectorsLater?: boolean;
    /** Write with this connection and leave it open, instead of with one of its own. */
    db?: Database.Database;
}
export declare const conversationSources: () => AgentSource[];
export declare function syncConversations(sources: readonly AgentSource[], options?: SyncOptions): Promise<SyncRun>;
/** What the index says, for which no more than SQLite has to be loaded. */
export declare function ask<T>(question: (db: Database.Database) => T): T;
