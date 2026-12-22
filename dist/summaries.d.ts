import { type SyncResult } from './sync.js';
/**
 * Write the summaries that are missing, for sessions that have been quiet for a while (what is summarized while it goes
 * on is never brought up to date). At most `limit` conversations have calls made for them, `width` at a time; one with
 * nothing to summarize takes no place. One that failed waits an hour, then twice as long each time, behind the ones
 * that did not: so the same few cannot keep the others from theirs.
 */
export declare function summarizeConversations(files: readonly string[], result: SyncResult, { limit, width, quietMs }?: {
    limit?: number | undefined;
    width?: number | undefined;
    quietMs?: number | undefined;
}): Promise<void>;
