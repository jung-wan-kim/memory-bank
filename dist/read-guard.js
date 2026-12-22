import fs from 'node:fs';
import path from 'node:path';
import { resolveArchiveFile } from './archive-io.js';
/**
 * Which file the `read` tool may open. Its path comes from a model, which takes text from anywhere, so it is confined
 * to the folders conversations are in. A path outside of them gets one answer whether or not a file is there, or the
 * tool would tell what files this machine has.
 */
export const ACCESS_DENIED_MESSAGE = 'Access denied: path is outside the conversation archive';
/** The path without symbolic links as far as it exists; the rest of it is added as it is. */
function realpathOfExisting(p) {
    let current = path.resolve(p);
    const rest = [];
    for (;;) {
        try {
            return path.join(fs.realpathSync(current), ...rest);
        }
        catch {
            const parent = path.dirname(current);
            if (parent === current)
                return path.join(current, ...rest);
            rest.unshift(path.basename(current));
            current = parent;
        }
    }
}
/**
 * The real path of the file to read for `requestedPath`: symbolic links followed, the compressed form when only that
 * is there. Read exactly this file - whoever chooses the form again may open one that was not looked at here.
 * `baseDir`: the working directory of the session that asks, which a relative path is meant in; null when that is not
 * known. The directory this process runs in is another one, and nobody's.
 */
export function resolveReadableConversation(requestedPath, allowedRoots, baseDir = null) {
    if (!path.isAbsolute(requestedPath) && baseDir === null) {
        throw new Error("a relative path cannot be resolved: this session's working directory could not be read — pass the absolute path a search result gave");
    }
    const resolvedPath = path.isAbsolute(requestedPath) ? path.resolve(requestedPath) : path.resolve(baseDir, requestedPath);
    if (!/\.jsonl(\.zst)?$/.test(resolvedPath))
        throw new Error('Invalid file type: only .jsonl files are supported');
    // A root that is no absolute path is a mistake in the list of agents' folders, and allows nothing.
    const roots = allowedRoots.filter((root) => typeof root === 'string' && path.isAbsolute(root)).map(realpathOfExisting);
    const checkInside = (real) => {
        if (!roots.some((root) => real === root || real.startsWith(root + path.sep)))
            throw new Error(ACCESS_DENIED_MESSAGE);
    };
    checkInside(realpathOfExisting(path.dirname(resolvedPath))); // before it is asked whether anything is there
    const file = resolveArchiveFile(resolvedPath);
    if (!file)
        throw new Error(`File not found: ${resolvedPath}`);
    const realFile = fs.realpathSync(file);
    checkInside(realFile); // the file can be a link out of the root as well
    return realFile;
}
