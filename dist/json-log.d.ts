/**
 * Append one line to `<index dir>/logs/<name>.jsonl`, for programs whose output nobody sees. A log that has grown
 * past `maxBytes` starts anew, the old one is kept once. Throws when the line cannot be written.
 */
export declare function appendJsonLog(name: string, entry: object, { maxBytes, old }?: {
    maxBytes?: number | undefined;
    old?: string | undefined;
}): void;
