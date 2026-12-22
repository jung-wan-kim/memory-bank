import fs from 'node:fs';
import path from 'node:path';
import { privateDir } from './paths.js';
import { messageOf } from './text.js';
/**
 * Nobody but the owner can read what this plugin stores, as Claude Code has it for its transcripts. New folders and files
 * are made that way; what older versions made is closed once. On Windows these modes mean nothing.
 */
/** Make an empty file for its owner alone, when there is none. SQLite gives the files beside a database the same mode. */
export function ensurePrivateFile(file) {
    if (fs.existsSync(file))
        return;
    privateDir(path.dirname(file));
    fs.closeSync(fs.openSync(file, 'a', 0o600)); // of another process by now, it is not emptied
}
/** Says which folder it was closed for by its inode: a copy of the folder on another computer has the file, but open doors. */
const MARKER = '.owner-only-v1';
/**
 * Close the index folder, sync/ and logs/ in it and the files right in those, and the archive, whose door is enough. A
 * program stays one. An index folder that is a link is followed, for the database is opened through it; any other link is
 * the user's arrangement, so it is left alone and told of.
 */
export function closeToOthers(indexDir) {
    const done = { changed: [], failed: [], links: [] };
    const close = (file, mode) => {
        try {
            if ((fs.lstatSync(file).mode & 0o077) === 0)
                return;
            fs.chmodSync(file, mode);
            done.changed.push(file);
        }
        catch (error) {
            if (fs.existsSync(file))
                done.failed.push(`${file}: ${messageOf(error)}`); // else it has gone meanwhile
        }
    };
    const root = fs.realpathSync(indexDir);
    const archive = path.join(path.dirname(indexDir), 'conversation-archive');
    for (const folder of [root, path.join(root, 'sync'), path.join(root, 'logs'), archive]) {
        const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
        if (stat?.isSymbolicLink())
            done.links.push(folder);
        if (!stat?.isDirectory())
            continue;
        close(folder, 0o700);
        if (folder === archive)
            continue;
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            const file = path.join(folder, entry.name);
            if (entry.isFile() && !((fs.lstatSync(file, { throwIfNoEntry: false })?.mode ?? 0) & 0o111))
                close(file, 0o600);
        }
    }
    return done;
}
/** Once for a folder, and again at the next start when something could not be closed. It never keeps the database from opening. */
function closeOnce(indexDir) {
    const say = (text) => console.error(`memory-bank: ${text}`);
    const marker = path.join(indexDir, MARKER);
    try {
        const own = `${fs.statSync(indexDir).ino} `;
        if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').startsWith(own))
            return;
        const { changed, failed, links } = closeToOthers(indexDir);
        if (failed.length > 0)
            return say(`could not make ${failed.length} path(s) owner-only (first: ${failed[0]}) — will retry`);
        if (links.length > 0)
            say(`left ${links.length} symlinked folder(s) as they are (${links.join(', ')}): set the permissions of what they point at yourself`);
        fs.writeFileSync(marker, `${own}${new Date().toISOString()} changed=${changed.length} skipped_links=${links.length}\n`, { mode: 0o600 });
    }
    catch (error) {
        say(`could not make ${indexDir} owner-only: ${messageOf(error)} — will retry`);
    }
}
/** Before the database is opened. Around one whose path was given the folders are somebody else's, and stay as they are. */
export function preparePrivateDbFile(dbPath) {
    if (dbPath === ':memory:')
        return; // it has no file, and this would make one
    ensurePrivateFile(dbPath);
    const folder = path.dirname(dbPath);
    if (process.platform !== 'win32' && path.basename(dbPath) === 'db.sqlite' && path.basename(folder) === 'conversation-index')
        closeOnce(folder);
}
