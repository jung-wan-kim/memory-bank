/**
 * Replace a file whole: whoever reads it sees the text before or this one, and two writers do not mix. Returns what the
 * new file is known by, as `fileIdentity` has it.
 */
export declare function replaceFile(file: string, text: string | Uint8Array, mode?: number): string;
/**
 * Which file has that name now, or null when none has: `known` stays the same when a file gets another name, `whole`
 * changes with everything that is done to it. One that cannot be looked at is an error, not a missing one.
 */
export declare function fileIdentity(file: string): {
    known: string;
    whole: string;
} | null;
/** What a JSON file says, or null when there is none. Throws when it is there and cannot be read. */
export declare function readJson<T>(file: string): T | null;
/**
 * Append one line to `<index dir>/logs/<name>.jsonl`, for programs whose output nobody sees. A log that has grown
 * past `maxBytes` starts anew, the old one is kept once. Never throws: the program has done its work.
 */
export declare function appendJsonLog(name: string, entry: object, { maxBytes, old }?: {
    maxBytes?: number | undefined;
    old?: string | undefined;
}): void;
