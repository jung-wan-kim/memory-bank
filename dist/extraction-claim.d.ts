import type Database from 'better-sqlite3';
/** Another run has the session now. This one stops, and nothing was wrong with it. */
export declare class ClaimLostError extends Error {
}
/** The user opted the session out while it was being extracted. */
export declare class SessionExcludedError extends Error {
}
/** What was said once. The index has it several times when the archive was moved, and then `id` is that of the last. */
export interface Turn {
    id: string;
    user_message: string;
    assistant_message: string;
    cwd: string | null;
    project: string;
    coding_agent: string | null;
    archive_path: string;
    last_indexed: number | null;
    /** Digest of its text and the number of times it was said by then. With a longer answer it is another turn. */
    text: string;
    /** Digests of the id and the text of the rows that have it, by which builds up to 1.10 know a turn. */
    versions: string[];
    /** 'deferred': left out for want of model calls. */
    state: 'new' | 'deferred' | 'done';
}
export interface SessionClaim {
    turns: Turn[];
    /** Keep it. Like `complete`, throws when it is lost or the session is opted out by now. */
    renew(): void;
    /** Everything but the deferred turns is done. To be called in the transaction that stores the facts. */
    complete(extracted: number, saved: number, droppedBatches: number): void;
    /** The attempt failed for a reason of ours. Returns how many have. */
    fail(): number;
    /** As if this run had not been there. */
    release(): void;
}
/** Why a session is not extracted now. */
export type NoClaim = 'excluded_marker' | 'not_indexed'
/** Another run has it, or finished it after the backfill chose it. */
 | 'claim_not_acquired' | 'no_new_exchanges'
/** Attempts were made and none ended well: the last of them left its claim behind. */
 | 'retries_exhausted';
/**
 * Sessions that had facts before there was a log are done, or their facts would be stored twice. Only a log without a
 * row is a new one: later on, a fact with a turn of the session among its sources may have come from another device.
 */
export declare function finishHistoricSessions(db: Database.Database): number;
/**
 * Take the session. 'hook': it has just ended, so whatever is new in it is extracted. 'worker': it was chosen from the
 * list of sessions with something left, and somebody may have been quicker.
 */
export declare function claimSession(db: Database.Database, sessionId: string, variant: 'hook' | 'worker'): SessionClaim | NoClaim;
