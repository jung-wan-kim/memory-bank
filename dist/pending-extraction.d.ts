/** What extraction_log.extracted says when it is not a number of facts. From PERMANENT up the session is finished. */
export declare const EXTRACTION_STATE: {
    /** It had facts before this table existed. */
    readonly SEED: -1;
    /** Given up after MAX_INTERNAL_RETRIES attempts. */
    readonly PERMANENT: -2;
    /** `claim_owner` is at work until the lease ends; `saved` counts the attempts before this one. */
    readonly CLAIMED: -3;
    /** To be tried again; `saved` counts the attempts so far. */
    readonly RETRIABLE_INTERNAL: -4;
    /** The user opted the session out. Nothing changes this row again. */
    readonly EXCLUDED: -5;
};
/** Attempts that end with a fault of ours, or with the death of the process. A provider's outage is not one. */
export declare const MAX_INTERNAL_RETRIES = 3;
/** A claim that has not been renewed for this long is a dead process's. The longest wait between two renewals is far below (llm.ts). */
export declare const CLAIM_LEASE_MINUTES = 30;
/** Its owner may be alive. */
export declare const isHeld: (row: string) => string;
/** A failure with an attempt to spare, or a claim whose owner is gone. */
export declare const isUnfinished: (row: string) => string;
export interface ExtractionConfig {
    minExchanges: number;
    /** Folders whose conversations are not extracted. When none is named it is those of this plugin's own checkouts. */
    excludeProjects: string[];
    /** With a turn in these last minutes (0: none) a session is in use, and left to its own SessionEnd. */
    quietMinutes?: number;
}
export declare function getExtractionConfig(): ExtractionConfig;
/** Is this folder one of those whose conversations are not extracted, or inside one? */
export declare function isExcludedProjectPath(project: string | null | undefined, { excludeProjects }?: Pick<ExtractionConfig, 'excludeProjects'>): boolean;
/**
 * The sessions with something to extract, or that one session if it has: `sid`, `ts` (its last turn) and `n` (its turns
 * that count: of the main conversation, outside the folders the setting names). Callers add the order and the limit.
 *
 * A finished session is among them when the log knows another number of its rows or another last one. The turns are read
 * only of the sessions that are left after a look at the session index and the log: most columns are behind the text.
 */
export declare function pendingExtractionCoreQuery(cfg: ExtractionConfig, { sessionId }?: {
    sessionId?: string;
}): {
    sql: string;
    params: string[];
};
