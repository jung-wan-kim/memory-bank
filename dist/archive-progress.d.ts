import type Database from 'better-sqlite3';
import type { LinePosition } from './archive-lines.js';
import type { ConversationExchange } from './types.js';
export declare function ensureArchiveProgressTable(db: Database.Database): void;
/** A place to begin at, with the number of indexed turns before it. */
export interface ResumePoint extends LinePosition {
    turns: number;
}
/** Where to begin in this file, or undefined: from its first line. */
export declare function resumePoint(db: Database.Database, archivePath: string): ResumePoint | undefined;
/**
 * Record how far a conversation is indexed, after its exchanges were written.
 * `from`: where the parse began (resumePoint; absent: at the first line), `lastTurn`: where its last turn begins.
 */
export declare function recordProgress(db: Database.Database, archivePath: string, { exchanges, lastTurn, from }: {
    exchanges: readonly ConversationExchange[];
    lastTurn?: LinePosition;
    from?: ResumePoint;
}): void;
