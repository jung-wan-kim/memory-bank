import fs from 'node:fs';
import path from 'node:path';
import { Readable, pipeline } from 'node:stream';
import * as zlib from 'node:zlib';
import { archiveLines, FILE_START, lineText } from './archive-lines.js';
import { replaceFile } from './files.js';
/**
 * Reading the archived conversations. A job outside this program may compress them (`x.jsonl` becomes `x.jsonl.zst`).
 * The database goes on saying `x.jsonl`, so whoever reads one takes either form.
 */
const ZST = '.zst';
const canUnpack = typeof zlib.zstdDecompressSync === 'function'; // Node has it from 22.15 on
export const canonicalArchiveName = (fileName) => (fileName.endsWith(ZST) ? fileName.slice(0, -ZST.length) : fileName);
/** Next to the conversation. Only the end of the path is changed: a folder may have ".jsonl" in its name. */
export function summaryPathFor(archivePath) {
    const conversation = canonicalArchiveName(archivePath);
    if (!conversation.endsWith('.jsonl'))
        throw new Error('Expected a JSONL conversation path');
    return `${conversation.slice(0, -'.jsonl'.length)}-summary.txt`;
}
export const writeSummary = (file, summary) => { replaceFile(file, summary); };
/** Undefined when there is none. In whole numbers: `fs.Stats` rounds a large inode, to that of another file maybe. */
export const statOf = (file) => fs.statSync(file, { bigint: true, throwIfNoEntry: false });
/** What tells a file from every other one, and from itself before it was changed. Empty when there is none. */
export const identityOf = (stat) => (stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : '');
function statOrNull(file) {
    try {
        return statOf(file) ?? null;
    }
    catch {
        return null;
    }
}
/**
 * The file to read for an archive path, or null when there is neither form of it: the newer one - a session may go on
 * after its file was compressed - but never one that this Node cannot unpack while the other is there.
 */
function formToRead(filePath) {
    const plain = canonicalArchiveName(filePath);
    const plainStat = statOrNull(plain);
    const packedStat = statOrNull(plain + ZST);
    if (packedStat && (!plainStat || (canUnpack && packedStat.mtimeNs > plainStat.mtimeNs)))
        return { file: plain + ZST, stat: packedStat };
    return plainStat && { file: plain, stat: plainStat };
}
export const resolveArchiveFile = (filePath) => formToRead(filePath)?.file ?? null;
export const archivedIdentity = (filePath) => identityOf(formToRead(filePath)?.stat);
export const statArchiveFile = (filePath) => fs.statSync(resolveArchiveFile(filePath) ?? filePath, { throwIfNoEntry: false }) ?? null;
export const archiveFileExists = (filePath) => ['', ZST].some((form) => fs.existsSync(canonicalArchiveName(filePath) + form));
/** Both forms: the one that is left would be taken for the file. */
export function removeArchiveFile(filePath) {
    for (const file of [filePath, filePath + ZST])
        fs.rmSync(file, { force: true });
}
/** Delete the summaries of the conversations of every project, in either form. Returns how many there were. */
export function removeAllSummaries(archiveDir) {
    let removed = 0;
    for (const project of fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : []) {
        const folder = path.join(archiveDir, project);
        if (!statOrNull(folder)?.isDirectory())
            continue;
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            if (!entry.isFile() || !canonicalArchiveName(entry.name).endsWith('-summary.txt'))
                continue;
            fs.unlinkSync(path.join(folder, entry.name));
            removed++;
        }
    }
    return removed;
}
const UNPACKED_MAX = 256 * 1024 * 1024; // configurable-ok: the setting below may only lower it
const UNPACKED_RATIO_MAX = 100; // configurable-ok
/**
 * How much a compressed file may unpack to. A small one that fills the memory is an attack; a large one is a long
 * session - transcripts shrink to a tenth or so - and who can plant that could plant what it unpacks to as well.
 */
export function unpackedLimit(packedSize = 0) {
    const lower = Number(process.env.MEMORY_BANK_MAX_DECOMPRESSED_BYTES || NaN);
    return Number.isInteger(lower) && lower > 0 && lower <= UNPACKED_MAX ? lower : Math.max(UNPACKED_MAX, packedSize * UNPACKED_RATIO_MAX);
}
const MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
const SKIPPABLE_MAGIC = [0x50, 0x2a, 0x4d, 0x18]; // its first byte may be 0x50 to 0x5f
const begins = (head, magic, mask = 0xff) => head.length > 0 && head.every((byte, i) => (i === 0 ? byte & mask : byte) === magic[i]);
/** Where the frame at `start` ends. Throws a RangeError when the file ends in one of its headers. */
function frameEnd(read, start, skippable) {
    if (skippable)
        return start + 8 + read(start + 4, 4).readUInt32LE();
    const descriptor = read(start + 4, 1).readUInt8();
    const singleSegment = (descriptor >> 5) & 1;
    const dictionaryIdBytes = [0, 1, 2, 4][descriptor & 3];
    const contentSizeBytes = [singleSegment, 2, 4, 8][descriptor >> 6];
    let position = start + 5 + (1 - singleSegment) + dictionaryIdBytes + contentSizeBytes;
    for (let isLast = false; !isLast;) {
        const block = read(position, 3).readUIntLE(0, 3);
        const isOneByteRepeated = ((block >> 1) & 3) === 1;
        position += 3 + (isOneByteRepeated ? 1 : block >> 3);
        isLast = (block & 1) === 1;
    }
    const checksumBytes = descriptor & 4;
    return position + checksumBytes;
}
function framesOf(size, read) {
    const frames = { whole: [], trailingBytes: 0 };
    for (let start = 0; start < size;) {
        const head = read(start, 4);
        const skippable = begins(head, SKIPPABLE_MAGIC, 0xf0);
        if (!skippable && !begins(head, MAGIC)) {
            if (frames.whole.length > 0)
                frames.trailingBytes = size - start;
            break;
        }
        let end = Infinity;
        try {
            end = frameEnd(read, start, skippable);
        }
        catch (error) {
            if (!(error instanceof RangeError))
                throw error;
        }
        if (end > size)
            return { ...frames, cut: { start, end: size }, problem: `it ends inside the frame that starts at byte ${start} of ${size}` };
        if (!skippable)
            frames.whole.push({ start, end });
        start = end;
    }
    if (frames.whole.length === 0)
        frames.problem = size === 0 ? 'the file is empty' : 'it holds no zstd frame';
    return frames;
}
/** Reads an open file at any place; what is behind its end is not there in the answer. */
const readerOf = (fd) => (position, length) => {
    const bytes = Buffer.alloc(length);
    return bytes.subarray(0, fs.readSync(fd, bytes, 0, length, position));
};
/** What `use` makes of some places in a file. */
export function readAt(file, use) {
    const fd = fs.openSync(file, 'r');
    try {
        return use(readerOf(fd), fs.fstatSync(fd).size);
    }
    finally {
        fs.closeSync(fd);
    }
}
const incomplete = (file, problem) => new Error(`zstd archive is incomplete — ${problem}: ${file}`);
const tooLarge = () => new Error('Decompressed archive exceeds the byte limit');
function mustUnpack() {
    if (!canUnpack)
        throw new Error('Archive file is zstd-compressed but this Node runtime has no zstd support (need Node >= 22.15)');
}
/** Bytes behind the last frame of a compressed archive that no reader returns; 0 for a plain, a missing and a broken one. */
export function archiveTrailingBytes(filePath) {
    const file = resolveArchiveFile(filePath);
    return file?.endsWith(ZST) ? readAt(file, (read, size) => framesOf(size, read).trailingBytes) : 0;
}
/** Exactly this file as text: for a path that was checked, which the other form of the file was not (read-guard.ts). */
export function readResolvedArchiveFile(file) {
    const bytes = fs.readFileSync(file);
    if (!file.endsWith(ZST))
        return bytes.toString('utf8');
    mustUnpack();
    const { whole, problem } = framesOf(bytes.length, (position, length) => bytes.subarray(position, position + length));
    if (problem)
        throw incomplete(file, problem);
    let left = unpackedLimit();
    const parts = whole.map(({ start, end }) => {
        const part = zlib.zstdDecompressSync(bytes.subarray(start, end), { maxOutputLength: left + 1 });
        left -= part.length;
        if (left < 0)
            throw tooLarge();
        return part;
    });
    return Buffer.concat(parts).toString('utf8');
}
/** An archive file as text, all of it in memory: for summaries. */
export const readArchiveFile = (filePath) => readResolvedArchiveFile(resolveArchiveFile(filePath) ?? filePath);
/** Bytes per read. Lines are cut out of these pieces: with 64 KB ones it takes two and a half times as long. */
const PIECE_BYTES = 1024 * 1024; // configurable-ok
async function* pieces(handle, { start, end }) {
    for (let at = start; at < end;) {
        const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(Math.min(PIECE_BYTES, end - at)), { position: at });
        if (bytesRead === 0)
            return;
        at += bytesRead;
        yield buffer.subarray(0, bytesRead);
    }
}
/** What a broken file still holds comes first, so that the lines before the damage can be read; then it fails. */
async function* unpacked(handle, file, size) {
    mustUnpack();
    const { whole, cut, problem } = framesOf(size, readerOf(handle.fd));
    let left = unpackedLimit(size);
    for (const frame of cut ? [...whole, cut] : whole) {
        try {
            const chunks = pipeline(Readable.from(pieces(handle, frame)), zlib.createZstdDecompress(), () => { });
            for await (const chunk of chunks) {
                left -= chunk.length;
                if (left < 0)
                    throw tooLarge();
                yield chunk;
            }
        }
        catch (error) {
            const isEndOfCutFrame = frame === cut && left >= 0 && error.syscall === undefined;
            if (!isEndOfCutFrame)
                throw error;
        }
    }
    if (problem)
        throw incomplete(file, problem);
}
/** Everything about an archive file is read through one descriptor: another file may take its name at any time. */
async function* opened(filePath, use) {
    const file = resolveArchiveFile(filePath) ?? filePath;
    const handle = await fs.promises.open(file, 'r');
    try {
        const stat = await handle.stat({ bigint: true });
        const size = Number(stat.size);
        yield* use(!file.endsWith(ZST) ? { identity: identityOf(stat), chunks: (start) => pieces(handle, { start, end: size }) } : {
            chunks: (start) => {
                if (start > 0)
                    throw new Error(`A compressed archive can only be read from its start: ${file}`);
                return unpacked(handle, file, size);
            },
        });
    }
    finally {
        await handle.close();
    }
}
/** The bytes of an archive file, unpacked. `start`: leave out that many - of a plain one only. */
export const archiveChunks = (filePath, start = 0) => opened(filePath, ({ chunks }) => chunks(start));
/**
 * Where lines begin in files read before, one place per piece: the next page of a long conversation begins near
 * itself and not at the first line of the file. By identity, so a file that has changed is another one.
 */
const passedLines = new Map();
const PASSED_FILES_MAX = 32; // configurable-ok
function passedLinesOf(identity) {
    const passed = passedLines.get(identity) ?? [FILE_START];
    passedLines.delete(identity);
    passedLines.set(identity, passed);
    if (passedLines.size > PASSED_FILES_MAX)
        passedLines.delete(passedLines.keys().next().value);
    return passed;
}
/** The lines of an archive file from `startLine` on; a group before it may come first. */
const linesFrom = (filePath, startLine) => opened(filePath, async function* ({ identity, chunks }) {
    const passed = identity ? passedLinesOf(identity) : [FILE_START];
    const nearest = identity ? passed.filter(({ line }) => line <= startLine).at(-1) : FILE_START;
    for await (const group of archiveLines(chunks(nearest.offset), nearest)) {
        const [{ line, offset }] = group;
        if (offset > passed.at(-1).offset)
            passed.push({ line, offset });
        yield group;
    }
});
/**
 * The lines `startLine` to `endLine` and `lookahead` more. The file is left as soon as the last one is seen, so it costs
 * what the range is long, and works for files that do not fit into the memory and for the undamaged beginning of a
 * broken one. Any other read error rejects: a short answer is never given for a whole one. At least one line is
 * returned, however small `maxChars` is.
 */
export async function readArchiveLineRange(filePath, { startLine = 1, endLine = Infinity, lookahead = 0, maxChars = Infinity } = {}) {
    const lines = [];
    let last = 0;
    let chars = 0;
    for await (const group of linesFrom(filePath, startLine)) {
        for (const at of group) {
            last = at.lastLine;
            if (last < startLine)
                continue;
            const text = lineText(at);
            lines.push({ line: at.line, text });
            chars += text.length;
            if (last >= endLine + lookahead)
                return { lines, totalLines: null, stoppedEarly: false };
            if (chars >= maxChars)
                return { lines, totalLines: null, stoppedEarly: true };
        }
    }
    return { lines, totalLines: last, stoppedEarly: false };
}
