import { type SyncRun } from './sync.js';
/** Everything, whatever the index has already. */
export declare function indexConversations(concurrency?: number, noSummaries?: boolean): Promise<SyncRun>;
/** What the index does not have. */
export declare function indexUnprocessed(concurrency?: number, noSummaries?: boolean): Promise<SyncRun>;
export declare function indexSession(sessionId: string, concurrency?: number, noSummaries?: boolean): Promise<SyncRun>;
