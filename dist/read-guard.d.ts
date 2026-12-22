/**
 * Which file the `read` tool may open. Its path comes from a model, which takes text from anywhere, so it is confined
 * to the folders conversations are in. A path outside of them gets one answer whether or not a file is there, or the
 * tool would tell what files this machine has.
 */
export declare const ACCESS_DENIED_MESSAGE = "Access denied: path is outside the conversation archive";
/**
 * The real path of the file to read for `requestedPath`: symbolic links followed, the compressed form when only that
 * is there. Read exactly this file - whoever chooses the form again may open one that was not looked at here.
 * `baseDir`: the working directory of the session that asks, which a relative path is meant in; null when that is not
 * known. The directory this process runs in is another one, and nobody's.
 */
export declare function resolveReadableConversation(requestedPath: string, allowedRoots: readonly string[], baseDir?: string | null): string;
