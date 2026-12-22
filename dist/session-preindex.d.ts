export { EXCLUSION_MARKERS as INDEX_EXCLUSION_MARKERS } from './conversation-guard.js';
export type PreindexResult = {
    status: 'indexed' | 'no_transcript' | 'excluded_marker' | 'invalid_session_id';
} | {
    status: 'failed';
    error: string;
};
/**
 * Index the transcript of a session that has just ended. Facts are taken from the index, and the next sync comes with
 * the next session: without this they would be taken before the session is in it. That a session is excluded is only
 * said, for the worker that asks writes it down in its own way. Never throws.
 */
export declare function preindexSession(sessionId: string): Promise<PreindexResult>;
