/** Replace a file whole: whoever reads it sees the text before or this one, and two writers do not mix. */
export declare function replaceFile(file: string, text: string): void;
/** What a JSON file says, or null when there is none. Throws when it is there and cannot be read. */
export declare function readJson<T>(file: string): T | null;
/**
 * Append one line to `<index dir>/logs/<name>.jsonl`, for programs whose output nobody sees. A log that has grown
 * past `maxBytes` starts anew, the old one is kept once. Throws when the line cannot be written.
 */
export declare function appendJsonLog(name: string, entry: object, { maxBytes, old }?: {
    maxBytes?: number | undefined;
    old?: string | undefined;
}): void;
