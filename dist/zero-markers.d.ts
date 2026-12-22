import type Database from 'better-sqlite3';
/**
 * Sessions marked "done, 0 facts" by an extraction that ran before any of the session was indexed. The marker keeps
 * them out of the backfill for good. This finds the ones whose marker can go, newest first, and counts why the others
 * keep theirs; `only` looks at those sessions. Reads only, and of each session its own rows. An exchange that was there
 * when the marker was written, or whose time is not known, may have been read. The backfill has to want the session, and
 * the extractor not to refuse it at once. And no fact may name one of its turns: they would be stored a second time.
 */
export declare function surveyZeroMarkers(db: Database.Database, only?: readonly string[]): {
    counts: {
        zeroMarkers: number;
        withExchanges: number;
        indexedAfterMarker: number;
        pendingWithoutMarker: number;
        excludedByExtractor: number;
        alreadyYieldedFacts: number;
        targets: number;
        targetExchanges: number;
    };
    targets: string[];
};
interface RequeueOptions {
    limit?: number;
    undoFile: string;
    dbPath: string;
    onSurvey(counts: ReturnType<typeof surveyZeroMarkers>['counts']): void;
}
/**
 * Remove the markers of at most `limit` sessions. The survey takes seconds, longer than others may be kept from writing,
 * so it is made without the write lock. It is used if nobody has written since; else the chosen are looked at again.
 */
export declare function requeueZeroMarkers(db: Database.Database, { limit, undoFile, dbPath, onSurvey }: RequeueOptions): {
    chosen: number;
    removed: number;
    lockedMs: number;
    judgedUnderLock: boolean;
};
/** Put markers back where there is none: a session that was claimed or extracted since stays as it is. */
export declare function restoreZeroMarkers(db: Database.Database, undoFile: string): {
    restored: number;
    of: number;
};
export {};
