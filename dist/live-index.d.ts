import type Database from 'better-sqlite3';
import { type AgentSource } from './paths.js';
export interface LiveIndexOptions {
    sources: readonly AgentSource[];
    db: () => Database.Database;
    /** Start a sync that writes no summaries. */
    startSync: () => void;
    log: (line: string) => void;
    /**
     * How long after a change it looks again; in a long silence it looks less often, up to a tenth of that. And after how
     * long without a change it forgets a session: the next prompt names it again.
     */
    lookMs?: number;
    forgetMs?: number;
    /** A sync is started when nothing was taken over for `quietMs`, or `longestMs` after the first that it has to do. */
    rest?: {
        quietMs: number;
        longestMs: number;
    };
}
export interface LiveIndex {
    /** The session that writes this transcript has a new prompt. */
    follow(transcript: string): void;
    stop(): void;
}
export declare function startLiveIndex({ sources, db, startSync, log, lookMs, forgetMs, // configurable-ok
rest, }: LiveIndexOptions): LiveIndex;
/** For a server: of the agents on this machine, unless MEMORY_BANK_LIVE_INDEX=0 leaves it all to the syncs. */
export declare function startLiveIndexOfServer(): LiveIndex | undefined;
