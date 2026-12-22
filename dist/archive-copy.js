import fs from 'node:fs';
import { archiveChunks, identityOf, readAt, resolveArchiveFile, statOf } from './archive-io.js';
import { takeLock } from './pid-lock.js';
/** Copying conversations into the archive: what was archived once is never lost, whatever becomes of its source. */
const FIRST_BYTES = 4 * 1024; // configurable-ok
const LAST_BYTES = 64 * 1024; // configurable-ok
const edgesOf = (file, end) => readAt(file, (read, size) => {
    const length = Math.min(end, size);
    const lastFrom = Math.max(0, length - LAST_BYTES);
    return { length, first: read(0, Math.min(length, FIRST_BYTES)), last: read(lastFrom, length - lastFrom) };
});
/** The same of a compressed file. It is read to its end even so: a broken one has to be known as such. */
async function edgesOfPacked(file, end) {
    const edges = { first: Buffer.alloc(0), last: Buffer.alloc(0), length: 0 };
    try {
        for await (const chunk of archiveChunks(file)) {
            const part = chunk.subarray(0, end - edges.length);
            if (edges.length < FIRST_BYTES)
                edges.first = Buffer.concat([edges.first, part]).subarray(0, FIRST_BYTES);
            edges.last = Buffer.concat([edges.last, part]).subarray(-LAST_BYTES);
            edges.length += part.length;
        }
    }
    catch {
        edges.isBroken = true;
    }
    return edges;
}
/** Whether a file has the same up to the place where these end. */
function holds(file, { first, last, length }) {
    const own = edgesOf(file, length);
    return own.length === length && own.first.equals(first) && own.last.equals(last);
}
const formsOf = (file) => [statOf(`${file}.zst`), statOf(file)];
const isStill = (file, forms) => formsOf(file).every((stat, i) => identityOf(stat) === identityOf(forms[i]));
/** The newer of the two forms is the one that is read: one that goes on where the compressed one ends has to be it. */
const timesFor = ({ stat, forms }) => [Number(stat.atimeNs) / 1e9, Math.max(Number(stat.mtimeNs), Number(forms[0]?.mtimeNs ?? -1) + 1e6) / 1e9];
/** Put a copy of the source in the place of the archived file, if it has all that this one has. Readers see one or the other, whole. */
function replace(change) {
    const { source, file, forms, held } = change;
    const staged = `${file}.tmp`;
    try {
        fs.copyFileSync(source, staged, fs.constants.COPYFILE_FICLONE);
        fs.chmodSync(staged, 0o600);
        fs.utimesSync(staged, ...timesFor(change));
        if ((!held || holds(staged, held)) && isStill(file, forms))
            fs.renameSync(staged, file);
    }
    finally {
        fs.rmSync(staged, { force: true });
    }
}
const ADDED_BYTES_MAX = 64 * 1024 * 1024; // configurable-ok: they are in memory in one piece
/** Only to a file as this program makes them: one with a second name may be a backup, which has to stay as it is. */
const canAppend = (archived, added) => archived?.nlink === 1n && (archived.mode & 511n) === 384n && added <= ADDED_BYTES_MAX;
/**
 * Write what the source has more behind what the archived file has: a session of hundreds of megabytes grows by some
 * kilobytes at a time. Wherever this stops, the file holds the beginning of its source, and the next run goes on.
 * Returns what the file is then.
 */
function append(change, from) {
    const { source, stat, file, forms } = change;
    const fd = fs.openSync(file, 'r+');
    try {
        const more = readAt(source, (read) => read(from, Number(stat.size) - from));
        if (identityOf(statOf(source)) !== identityOf(stat) || !isStill(file, forms))
            return undefined;
        for (let done = 0; done < more.length;)
            done += fs.writeSync(fd, more, done, more.length - done, from + done);
        fs.futimesSync(fd, ...timesFor(change));
        return identityOf(fs.fstatSync(fd, { bigint: true }));
    }
    finally {
        fs.closeSync(fd);
    }
}
/**
 * Bring what a conversation file holds into the archive, at `wanted` or, when that is taken, under the next free name:
 *  - the archive has the same and maybe more: nothing is done;
 *  - the source goes on where the archived one ends: what it has more is copied;
 *  - they differ, from the first bytes on or later: both are kept, for nobody can tell which of them will be asked for.
 * Times say nothing here: a compressor sets its own, and disks round them. A copy is made when it is found there:
 * versions before this one know of no lock and may have put one of theirs in its place.
 */
export async function archiveConversation(source, wanted, taken = new Set(), tries = 3) {
    const stat = fs.statSync(source, { bigint: true });
    const size = Number(stat.size);
    for (let n = 1;; n++) {
        const file = n === 1 ? wanted : wanted.replace(/\.jsonl$/, `.${n}.jsonl`);
        if (taken.has(file))
            continue;
        const forms = formsOf(file);
        const form = resolveArchiveFile(file);
        const isPlain = form === file;
        const held = form === null ? null : isPlain ? edgesOf(form, size) : await edgesOfPacked(form, size);
        if (held && !holds(source, held))
            continue;
        const before = identityOf(forms[isPlain ? 1 : 0]);
        if (held?.length === size && !held.isBroken)
            return { file, source: identityOf(stat), archived: before, before, copied: false };
        if (tries === 0)
            throw new Error('Conversation or archive changed during copy. Retry sync.');
        const lock = takeLock(`${file}.publish.lock`);
        if (!lock.acquired)
            throw new Error(lock.problem ?? 'Archive publication busy; retry required');
        let appended;
        try {
            const change = { source, stat, file, forms, held };
            if (held && isPlain && canAppend(forms[1], size - held.length))
                appended = append(change, held.length);
            else
                replace(change);
        }
        finally {
            lock.release();
        }
        const found = await archiveConversation(source, wanted, taken, tries - 1);
        return { ...found, copied: true, before: found.before === appended ? before : found.before };
    }
}
