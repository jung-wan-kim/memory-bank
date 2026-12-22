import type Database from 'better-sqlite3';
import { type LinePosition } from './archive-lines.js';
import type { ConversationExchange } from './types.js';
/**
 * What the index says about each archived conversation: which state of its source it holds in full, and where the next
 * run can begin when it has grown. A transcript is only appended to and its turns do not depend on each other, so that
 * is the last turn seen (it may have grown too): one more turn of a session of 356 MB is read in milliseconds.
 *
 * A record is true or it is not there. It is written after the turns, in one transaction that looks whether they are
 * all there and whether the place that was gone on from still counts; and a turn that is deleted, by whomever, takes
 * back what the record says (FORGET_PROGRESS). A conversation without a true record is read again.
 */
/**
 * Raise it when other turns are taken from the same bytes, be it by the parser or by the rules for what is left out
 * (test/noise.test.ts knows when). Then no record counts, and every conversation is read again.
 */
export declare const RECORD_VERSION = 2;
/** What a trigger of `exchanges` does when a turn is deleted (schema.ts). */
export declare const FORGET_PROGRESS = "\n  UPDATE archive_progress SET source = NULL, version = CASE WHEN old.line_start < line THEN 0 ELSE version END\n  WHERE archive_path = old.archive_path;";
export declare function ensureArchiveProgressTable(db: Database.Database): void;
export interface Records {
    /** The states of sources that are indexed in full, with where they are archived. */
    sources: Map<string, string>;
    /** The archived files of which all is indexed, with what they were then. */
    files: Map<string, string>;
}
export declare function recordsOf(db: Database.Database): Records;
/**
 * Where to begin in a conversation: at the first line, unless there is a place before which all is indexed. That is so
 * when the file is the one that is recorded, or was when more was appended to it: `before`.
 */
export declare function placeToBegin(db: Database.Database, file: string, before: string): LinePosition;
export interface Indexed {
    file: string;
    /** What the source and the archived file were before it was read; no source when something of it is still to do. */
    source: string | null;
    archived: string;
    /** Where it was read from. */
    from: LinePosition;
    /** The turns there that belong into the index. */
    turns: ReadonlyArray<Pick<ConversationExchange, 'id' | 'lineStart' | 'lineEnd'>>;
    /** Where the next run can begin; absent: at the first line. */
    lastTurn?: LinePosition;
}
/** Record that this state of a conversation is indexed. False, with nothing written, when it is not (any more). */
export declare function recordIndexed(db: Database.Database, { file, source, archived, from, turns, lastTurn }: Indexed): boolean;
