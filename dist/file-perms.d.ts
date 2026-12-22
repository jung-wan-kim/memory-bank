/**
 * Nobody but the owner can read what this plugin stores, as Claude Code has it for its transcripts. New folders and files
 * are made that way; what older versions made is closed once. On Windows these modes mean nothing.
 */
/** Make an empty file for its owner alone, when there is none. SQLite gives the files beside a database the same mode. */
export declare function ensurePrivateFile(file: string): void;
/**
 * Close the index folder, sync/ and logs/ in it and the files right in those, and the archive, whose door is enough. A
 * program stays one. An index folder that is a link is followed, for the database is opened through it; any other link is
 * the user's arrangement, so it is left alone and told of.
 */
export declare function closeToOthers(indexDir: string): {
    changed: string[];
    failed: string[];
    links: string[];
};
/** Before the database is opened. Around one whose path was given the folders are somebody else's, and stay as they are. */
export declare function preparePrivateDbFile(dbPath: string): void;
