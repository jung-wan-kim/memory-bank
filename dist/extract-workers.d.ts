import type Database from 'better-sqlite3';
type Log = (line: string) => void;
export interface EndedSession {
    id: string | undefined;
    /** Where it ended. */
    project: string;
    /** Why it ended, for the log: SessionEnd often comes twice for one session. */
    reason?: string;
}
/**
 * Index the session, then extract it: otherwise conversations are indexed when the next session starts. One worker per
 * session: the claim in the database keeps the facts single, and the lock saves the second one the indexing.
 */
export declare function extractEndedSession({ id, project, reason }: EndedSession, log: Log): Promise<void>;
export declare function backfillSessions(db: Database.Database, log: Log, { max, concurrency }: {
    max: number;
    concurrency: number;
}): Promise<void>;
export {};
