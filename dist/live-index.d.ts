import type Database from 'better-sqlite3';
import { type AgentSource } from './paths.js';
export interface LiveIndexOptions {
    sources: readonly AgentSource[];
    db: () => Database.Database;
    /** Start a sync that writes no summaries. */
    startSync: () => void;
    log: (line: string) => void;
    /** How often it looks, and after how long without a change it forgets a session: the next prompt names it again. */
    lookMs?: number;
    forgetMs?: number;
    /** Agents write a line at a time, and each line changes what is indexed of the turn it belongs to. */
    text?: {
        quietMs: number;
        longestMs: number;
    };
    rest?: {
        quietMs: number;
        longestMs: number;
    };
}
export interface LiveIndex {
    /** The session that writes this transcript goes on. */
    follow(transcript: string): void;
    stop(): void;
}
export declare function startLiveIndex({ sources, db, startSync, log, lookMs, forgetMs, // configurable-ok
text, // configurable-ok
rest, }: LiveIndexOptions): LiveIndex;
/** For a server: of the agents on this machine, unless MEMORY_BANK_LIVE_INDEX=0 leaves it all to the syncs. */
export declare function startLiveIndexOfServer(): LiveIndex | undefined;
