import type Database from 'better-sqlite3';
import { type LinePosition } from './archive-lines.js';
import { type GuardedConversation } from './conversation-guard.js';
/**
 * Sessions that the user has taken out (conversation-guard.ts). It is written down in the extraction log, so it holds
 * when an older copy without the marker is read again, and stops an extraction that is under way.
 */
export declare const SESSION_ID: RegExp;
export declare function stageSessionExclusion(sessionId: string, dbPath?: string): void;
/** `recover`: write what only the file says into the database. Without it this changes nothing. */
export declare function isSessionExcluded(db: Database.Database, sessionId: string | undefined, { recover }?: {
    recover?: boolean | undefined;
}): boolean;
/** For good, and against an extraction that is under way: it loses its claim. */
export declare function markSessionExcluded(db: Database.Database, sessionId: string): void;
export interface IndexableConversation extends GuardedConversation {
    /** The session the conversation belongs to. */
    sessionId?: string;
    /** Where the parse began: `exchanges` are the turns from there on. */
    from: LinePosition;
}
/**
 * Parse an archived conversation for the index or a summary. `excluded` when it says so, and when its session is
 * excluded already - for a sub-agent that is the session that started it, but a marker in its own file does not
 * exclude that one. `readOnly`: do not write that down. `before`: only the turns that may have changed since the
 * file was that one (archive-progress.ts).
 */
export declare function parseForIndex(db: Database.Database, file: string, project: string, { readOnly, before }?: {
    readOnly?: boolean;
    before?: string;
}): Promise<IndexableConversation>;
