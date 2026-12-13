import type Database from 'better-sqlite3';
import { type GuardedConversation } from './conversation-guard.js';
export declare const SESSION_ID: RegExp;
/** Keep the opt-out through a DB-open failure or a crash before the SQL commit.
 * Only the existence of a private, empty file matters. No raw session id or text. */
export declare function stageSessionExclusion(sessionId: string, dbPath?: string): void;
/** Inspection never writes. Extraction can recover an interrupted exclusion
 * before claiming the session, removing it from both backfill selectors. */
export declare function isSessionExcluded(db: Database.Database, sessionId: string | undefined, options?: {
    recover?: boolean;
}): boolean;
/** Revoke a current claim too. Its heartbeat, completion and rollback must all lose ownership. */
export declare function markSessionExcluded(db: Database.Database, sessionId: string): void;
/** Exclusion survives re-indexing an older copy from which the marker is absent. */
export declare function parseForIndex(db: Database.Database, file: string, project: string, options?: {
    readOnly?: boolean;
}): Promise<GuardedConversation & {
    sessionId?: string;
}>;
