import fs from 'fs';
import { createHash } from 'node:crypto';
import path from 'path';
import { Readable, Transform, pipeline } from 'stream';
import * as zlib from 'node:zlib';
import { ensurePrivateDir, OWNER_ONLY_DIR_MODE, OWNER_ONLY_FILE_MODE } from './file-perms.js';
import { acquirePidLock, releasePidLock } from './pid-lock.js';
import { archiveLines, FILE_START, lineText } from './archive-lines.js';
/**
 * Transparent access to archived conversation files.
 *
 * The conversation archive may be compressed out-of-band (an external job
 * rewrites `*.jsonl` → `*.jsonl.zst` to save disk). The database keeps the
 * canonical `.jsonl` paths, so every read path must resolve either variant.
 * Node >= 22.15 ships zstd support in node:zlib — no extra dependency.
 */
const ZST_SUFFIX = '.zst';
/** Bytes per read of a plain file. Lines are cut out of these blocks, so a small block costs time per block. */
const READ_CHUNK_BYTES = 1024 * 1024; // configurable-ok: measured, 64KB blocks take 2.5 times as long
/**
 * Cap for decompressed archive bytes — a hostile high-ratio `.zst` file
 * ("compression bomb") must not be able to exhaust process memory. Real
 * conversation files decompress to a few MB. Reads fail loudly when exceeded.
 * Override (mainly for tests): MEMORY_BANK_MAX_DECOMPRESSED_BYTES.
 */
const DEFAULT_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024; // configurable-ok: MEMORY_BANK_MAX_DECOMPRESSED_BYTES may only lower this safety limit.
function maxDecompressedBytes() {
    const parsed = parseInt(process.env.MEMORY_BANK_MAX_DECOMPRESSED_BYTES || '', 10);
    // Only allow tightening — raising the cap would defeat the bomb protection.
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= DEFAULT_MAX_DECOMPRESSED_BYTES) {
        return parsed;
    }
    return DEFAULT_MAX_DECOMPRESSED_BYTES;
}
// Optional access: older Node runtimes don't ship zstd in node:zlib.
const zstd = zlib;
/** Strip a trailing `.zst` so archive filenames compare in canonical form. */
export function canonicalArchiveName(fileName) {
    return fileName.endsWith(ZST_SUFFIX) ? fileName.slice(0, -ZST_SUFFIX.length) : fileName;
}
/** The directory itself can contain ".jsonl". Only replace the final suffix. */
export function summaryPathFor(archivePath) {
    const canonical = canonicalArchiveName(archivePath);
    if (!canonical.endsWith('.jsonl'))
        throw new Error('Expected a JSONL conversation path');
    return canonical.slice(0, -'.jsonl'.length) + '-summary.txt';
}
// Reuse the worker's atomic PID claim and dead-owner takeover for each target.
// Never hold this lock while parsing, embedding or calling a model.
function withPublicationLock(dest, operation) {
    const lock = dest + '.publish.lock';
    const claim = acquirePidLock(lock);
    if (!claim.acquired)
        throw new Error(claim.problem || 'Archive publication busy; retry required');
    try {
        return operation();
    }
    finally {
        releasePidLock(lock);
    }
}
/** Staging also protects copies that inherit a permissive source mode. */
function publishFile(dest, prepare) {
    const parent = ensurePrivateDir(path.dirname(dest));
    withPublicationLock(dest, () => {
        const staging = fs.mkdtempSync(path.join(parent, '.mb-stage-'));
        const temporary = path.join(staging, 'content');
        try {
            prepare(temporary);
            fs.renameSync(temporary, dest);
        }
        finally {
            fs.rmSync(staging, { recursive: true, force: true });
        }
    });
}
export function writeSummary(dest, summary) {
    publishFile(dest, tmp => fs.writeFileSync(tmp, summary, { flag: 'wx', mode: OWNER_ONLY_FILE_MODE }));
}
function sameFile(a, b) {
    return a?.dev === b?.dev && a?.ino === b?.ino && a?.size === b?.size &&
        a?.mtimeMs === b?.mtimeMs && a?.ctimeMs === b?.ctimeMs;
}
/** Equal timestamps cannot establish whether a changed transcript grew or was replaced. */
function hasPrefix(src, dest, size) {
    const a = fs.openSync(src, 'r');
    try {
        const b = typeof dest === 'string' ? fs.openSync(dest, 'r') : dest;
        try {
            const left = Buffer.allocUnsafe(Math.min(size, 65536));
            const right = typeof b === 'number' ? Buffer.allocUnsafe(left.length) : b;
            for (let pos = 0; pos < size; pos += left.length) {
                const n = Math.min(left.length, size - pos);
                if (fs.readSync(a, left, 0, n, pos) !== n)
                    return false;
                if (typeof b === 'number' && fs.readSync(b, right, 0, n, pos) !== n)
                    return false;
                const offset = typeof b === 'number' ? 0 : pos;
                if (!left.subarray(0, n).equals(right.subarray(offset, offset + n)))
                    return false;
            }
            return true;
        }
        finally {
            if (typeof b === 'number')
                fs.closeSync(b);
        }
    }
    finally {
        fs.closeSync(a);
    }
}
export function loadComparisons(file) {
    const previous = new Set();
    try {
        const info = fs.lstatSync(file, { throwIfNoEntry: false });
        if (info?.isFile() && info.size <= 8 * 1024 * 1024) {
            for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
                if (/^[0-9a-f]{64}$/.test(line))
                    previous.add(line);
            }
        }
    }
    catch { /* An unreadable hint requires a fresh byte comparison. */ }
    return { previous, verified: new Set() };
}
export function saveComparisons(file, { previous, verified }) {
    if (previous.size === verified.size && [...verified].every(k => previous.has(k)))
        return;
    try {
        publishFile(file, tmp => fs.writeFileSync(tmp, [...verified].join('\n'), { flag: 'wx', mode: OWNER_ONLY_FILE_MODE }));
    }
    catch { /* A lost cache race costs only a comparison on the next run. */ }
}
const copyBytes = (from, to) => fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
/** An interrupted copy leaves the last archive readable. */
export function copyArchiveIfNewer(src, dest, beforePublish, cache, copyFile = copyBytes) {
    const source = fs.statSync(src);
    if (!source.isFile())
        throw new Error('Expected a regular conversation file');
    const plain = fs.lstatSync(dest, { throwIfNoEntry: false });
    const compressed = fs.lstatSync(dest + ZST_SUFFIX, { throwIfNoEntry: false });
    if ((plain && !plain.isFile()) || (compressed && !compressed.isFile())) {
        throw new Error('Expected a regular archive file');
    }
    const useCompressed = compressed && (!plain || (compressed.mtimeMs > plain.mtimeMs && zstd.zstdDecompressSync));
    const previous = useCompressed ? compressed : plain;
    if (previous) {
        // utimes can round a nanosecond timestamp to microseconds. Compare the bytes
        // for this narrow range, unless both files are exactly the pair checked before.
        const sameTime = Math.abs(previous.mtimeMs - source.mtimeMs) <= 0.002;
        if (!sameTime && previous.mtimeMs > source.mtimeMs)
            return false;
        if (sameTime) {
            const key = cache && (useCompressed || source.size === previous.size)
                ? createHash('sha256').update(useCompressed ? 'zstd:' + maxDecompressedBytes() : 'plain')
                    .update(JSON.stringify([source, previous].map(st => [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs]))).digest('hex') : undefined;
            if (key && cache?.previous.has(key)) {
                cache.verified.add(key);
                return false;
            }
            let archived = dest;
            if (useCompressed) {
                const file = dest + ZST_SUFFIX;
                if (previous.size > DEFAULT_MAX_DECOMPRESSED_BYTES || zstdLayoutOfFile(file).trailingBytes) {
                    throw new Error('Cannot establish the complete compressed archive prefix');
                }
                archived = requireZstdSync()(fs.readFileSync(file), file);
            }
            const length = typeof archived === 'string' ? previous.size : archived.length;
            if (source.size < length || !hasPrefix(src, archived, length)) {
                throw new Error('Archive conflict: different content at the same modification time');
            }
            if (source.size === length) {
                if (key)
                    cache?.verified.add(key);
                return false;
            }
        }
    }
    publishFile(dest, tmp => {
        copyFile(src, tmp);
        if (process.platform !== 'win32')
            fs.chmodSync(tmp, OWNER_ONLY_FILE_MODE);
        fs.utimesSync(tmp, source.atimeMs / 1000, source.mtimeMs / 1000);
        // Preserve the logical ordering if utimes rounded the new plain copy below its compressed prefix.
        if (compressed && fs.statSync(tmp).mtimeMs < compressed.mtimeMs) {
            fs.utimesSync(tmp, source.atimeMs / 1000, (compressed.mtimeMs + 0.001) / 1000);
            if (fs.statSync(tmp).mtimeMs < compressed.mtimeMs)
                throw new Error('Archive timestamp precision conflict');
        }
        beforePublish?.(tmp);
        if (fs.statSync(tmp).size !== source.size || !sameFile(source, fs.statSync(src)) ||
            !sameFile(plain, fs.lstatSync(dest, { throwIfNoEntry: false })) ||
            !sameFile(compressed, fs.lstatSync(dest + ZST_SUFFIX, { throwIfNoEntry: false }))) {
            throw new Error('Conversation or archive changed during copy. Retry sync.');
        }
    });
    return true;
}
export function archiveIndexPending(file) {
    return fs.existsSync(file + '.index-pending.d') || fs.existsSync(file + '.index-pending');
}
// Each publication owns a different empty marker, created before the archive
// rename. An older indexer can only unlink the generations it saw at the start.
export function prepareArchiveIndex(src, file, cache, copyFile) {
    const legacy = file + '.index-pending';
    const dir = legacy + '.d';
    const previous = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (previous && !previous.isDirectory())
        throw new Error('Invalid index marker directory');
    // A crash between mkdir and rename leaves the old token intact.
    const old = fs.lstatSync(legacy, { throwIfNoEntry: false });
    const generations = [];
    if (previous || old)
        withPublicationLock(file, () => {
            if (old) {
                if (!old.isFile() || old.size || old.nlink !== 1)
                    throw new Error('Invalid legacy index marker');
                fs.mkdirSync(dir, { recursive: true, mode: OWNER_ONLY_DIR_MODE });
                if (!fs.lstatSync(dir).isDirectory())
                    throw new Error('Invalid index marker directory');
                fs.renameSync(legacy, path.join(dir, 'legacy'));
            }
            // No publisher for this file is live under this claim. A temporary file
            // left by a killed writer must not hide its token from every later retry.
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (!entry.isFile() || !/^(?:legacy|\.mb-stage-[a-zA-Z0-9]{6})$/.test(entry.name))
                    throw new Error('Invalid index marker');
                generations.push(entry.name);
            }
        });
    const copied = copyArchiveIfNewer(src, file, temporary => {
        fs.mkdirSync(dir, { recursive: true, mode: OWNER_ONLY_DIR_MODE });
        if (!fs.lstatSync(dir).isDirectory())
            throw new Error('Invalid index marker directory');
        const token = path.basename(path.dirname(temporary));
        fs.writeFileSync(path.join(dir, token), '', { flag: 'wx', mode: OWNER_ONLY_FILE_MODE });
        generations.push(token);
    }, cache, copyFile);
    return { file, copied, generations };
}
export function finishArchiveIndex(work) {
    if (!work.generations.length)
        return;
    const dir = work.file + '.index-pending.d';
    const marker = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!marker)
        return; // a concurrent indexer already acknowledged the same generation
    if (!marker.isDirectory())
        throw new Error('Invalid index marker directory');
    for (const token of work.generations) {
        try {
            fs.unlinkSync(path.join(dir, token));
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
    }
    try {
        fs.rmdirSync(dir);
    }
    catch (error) {
        if (error.code === 'ENOTEMPTY')
            throw new Error('Archive changed while indexing; retry required');
        if (error.code !== 'ENOENT')
            throw error;
    }
}
/**
 * Resolve the on-disk file for an archive path, trying both the plain and
 * `.zst`-compressed variants. When both exist the NEWER one wins (an active
 * session may have re-synced a plain copy after compression, or the
 * compressor may have refreshed the `.zst` after a stale plain copy).
 * Returns null when neither exists.
 */
export function resolveArchiveFile(filePath) {
    const variant = filePath.endsWith(ZST_SUFFIX)
        ? filePath.slice(0, -ZST_SUFFIX.length)
        : filePath + ZST_SUFFIX;
    const statOrNull = (p) => {
        try {
            return fs.statSync(p);
        }
        catch {
            return null;
        }
    };
    const primary = statOrNull(filePath);
    const secondary = statOrNull(variant);
    if (primary && secondary) {
        // Never pick a compressed variant this runtime cannot decompress —
        // a readable (possibly staler) plain copy beats an unreadable newer one.
        const winner = secondary.mtimeMs > primary.mtimeMs ? variant : filePath;
        if (winner.endsWith(ZST_SUFFIX) && !zstd.zstdDecompressSync) {
            return winner === filePath ? variant : filePath;
        }
        return winner;
    }
    if (primary)
        return filePath;
    if (secondary)
        return variant;
    return null;
}
/** Whether a file name is a conversation summary, plain or compressed. */
export function isSummaryFileName(fileName) {
    return canonicalArchiveName(fileName).endsWith('-summary.txt');
}
/**
 * Delete every summary, plain or compressed, under the archive's project dirs
 * (rebuild). Returns how many were removed.
 */
export function removeAllSummaries(archiveDir) {
    let removed = 0;
    if (!fs.existsSync(archiveDir))
        return removed;
    for (const project of fs.readdirSync(archiveDir)) {
        const projectPath = path.join(archiveDir, project);
        if (!fs.statSync(projectPath).isDirectory())
            continue;
        // A compressed summary left behind still counts as "has a summary", and
        // the conversation would never be summarized again.
        for (const name of fs.readdirSync(projectPath).filter(isSummaryFileName)) {
            fs.unlinkSync(path.join(projectPath, name));
            removed++;
        }
    }
    return removed;
}
/** Remove an archive file in both its plain and compressed forms (either may be absent). */
export function removeArchiveFile(filePath) {
    fs.rmSync(filePath, { force: true });
    fs.rmSync(filePath + ZST_SUFFIX, { force: true });
}
/** Whether an archive file exists in either plain or compressed form. */
export function archiveFileExists(filePath) {
    return resolveArchiveFile(filePath) !== null;
}
/** Pass-through Transform that aborts once total bytes exceed the cap. */
function createByteLimit(maxBytes) {
    let total = 0;
    return new Transform({
        transform(chunk, _enc, callback) {
            total += chunk.length;
            if (total > maxBytes) {
                callback(new Error(`Decompressed archive exceeds ${maxBytes} byte limit`));
                return;
            }
            callback(null, chunk);
        },
    });
}
const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50; // 0x184D2A50..5F: a frame a decoder skips
/** The two magics as they lie in the file (little-endian); a skippable frame's first byte is 0x50..0x5F. */
const ZSTD_MAGIC_BYTES = [0x28, 0xb5, 0x2f, 0xfd];
const ZSTD_SKIPPABLE_MAGIC_BYTES = [0x50, 0x2a, 0x4d, 0x18];
/**
 * Whether these bytes (the first 1-4 after a frame) are a frame magic or the
 * first bytes of one — i.e. whether what follows could be a frame that was
 * being written when the file ended.
 */
function beginsLikeFrame(head) {
    if (head.length === 0)
        return false;
    const isPrefixOf = (magic, firstByteMask) => {
        for (let i = 0; i < head.length && i < 4; i++) {
            if ((i === 0 ? head[i] & firstByteMask : head[i]) !== magic[i])
                return false;
        }
        return true;
    };
    return isPrefixOf(ZSTD_MAGIC_BYTES, 0xff) || isPrefixOf(ZSTD_SKIPPABLE_MAGIC_BYTES, 0xf0);
}
function zstdLayout(size, read) {
    const layout = { frames: [], cutFrameAt: null, problem: null, trailingBytes: 0 };
    // Exactly `length` bytes at `position`, or null when the file ends before that.
    const take = (position, length) => {
        if (position + length > size)
            return null;
        const bytes = read(position, length);
        return bytes.length === length ? bytes : null;
    };
    if (size === 0) {
        layout.problem = 'the file is empty';
        return layout;
    }
    let pos = 0;
    while (pos < size) {
        const start = pos;
        const cut = (where) => {
            layout.cutFrameAt = start;
            layout.problem = `it ends inside ${where} (frame ${layout.frames.length + 1} starts at byte ${start} of ${size})`;
            return layout;
        };
        if (layout.frames.length > 0) {
            // After a complete frame: another frame (whole or cut — walked below), or bytes that are none.
            const wanted = Math.min(4, size - pos);
            const head = read(pos, wanted);
            if (head.length === wanted && !beginsLikeFrame(head)) {
                layout.trailingBytes = size - start;
                return layout;
            }
        }
        const magic = take(pos, 4);
        if (!magic)
            return cut('a frame header');
        const magicNumber = magic.readUInt32LE(0);
        if ((magicNumber & 0xfffffff0) === ZSTD_SKIPPABLE_MAGIC) {
            const length = take(pos + 4, 4);
            if (!length)
                return cut('a skippable frame');
            pos += 8 + length.readUInt32LE(0);
            if (pos > size)
                return cut('a skippable frame');
            continue; // holds no conversation bytes
        }
        if (magicNumber !== ZSTD_MAGIC) {
            // Reached only with no complete zstd frame so far (after one, such bytes are `trailingBytes`):
            // the file holds no conversation frame at all, at most skippable ones.
            layout.problem = start === 0
                ? 'it does not start with a zstd frame'
                : `${size - start} byte(s) after its last complete frame are not a zstd frame`;
            // Not a frame at all: the decoder gets the bytes and reports them its own way.
            if (start === 0)
                layout.cutFrameAt = 0;
            return layout;
        }
        const descriptor = take(pos + 4, 1);
        if (!descriptor)
            return cut('a frame header');
        const contentSizeFlag = descriptor[0] >> 6;
        const singleSegment = (descriptor[0] >> 5) & 1;
        const hasChecksum = (descriptor[0] >> 2) & 1;
        const dictionaryIdFlag = descriptor[0] & 3;
        pos += 5
            + (singleSegment ? 0 : 1) // Window_Descriptor
            + [0, 1, 2, 4][dictionaryIdFlag] // Dictionary_ID
            + (contentSizeFlag === 0 ? singleSegment : [0, 2, 4, 8][contentSizeFlag]); // Frame_Content_Size
        if (pos > size)
            return cut('a frame header');
        for (;;) {
            const blockHeader = take(pos, 3);
            if (!blockHeader)
                return cut('a frame, before its last block');
            const header = blockHeader[0] | (blockHeader[1] << 8) | (blockHeader[2] << 16);
            const blockType = (header >> 1) & 3;
            // Raw and compressed blocks carry Block_Size bytes; an RLE block carries one. Type 3 is reserved —
            // the decoder rejects it; here it is walked like a compressed block so the frame's end is still found.
            pos += 3 + (blockType === 1 ? 1 : header >> 3);
            if (pos > size)
                return cut('a block');
            if (header & 1)
                break; // Last_Block
        }
        if (hasChecksum) {
            pos += 4;
            if (pos > size)
                return cut('a frame checksum');
        }
        layout.frames.push({ start, end: pos });
    }
    return layout;
}
function incompleteZstdError(filePath, problem) {
    return new Error(`zstd archive is incomplete — ${problem}: ${filePath}`);
}
function requireZstdSync() {
    const decompress = zstd.zstdDecompressSync;
    if (!decompress) {
        throw new Error('Archive file is zstd-compressed but this Node runtime has no zstd support (need Node >= 22.15)');
    }
    return (buf, filePath) => {
        const layout = zstdLayout(buf.length, (position, length) => buf.subarray(position, position + length));
        // Bytes that are no frame at all go to the decoder, which names what it found.
        if (layout.problem && layout.cutFrameAt === 0 && layout.frames.length === 0 && buf.length >= 4
            && buf.readUInt32LE(0) !== ZSTD_MAGIC) {
            decompress(buf, { maxOutputLength: maxDecompressedBytes() });
        }
        if (layout.problem)
            throw incompleteZstdError(filePath, layout.problem);
        const cap = maxDecompressedBytes();
        const parts = [];
        let total = 0;
        for (const frame of layout.frames) {
            if (total >= cap)
                throw new Error(`Decompressed archive exceeds ${cap} byte limit`);
            const part = decompress(buf.subarray(frame.start, frame.end), { maxOutputLength: cap - total });
            parts.push(part);
            total += part.length;
        }
        return parts.length === 1 ? parts[0] : Buffer.concat(parts);
    };
}
/** zstdLayout of a file on disk (reads the frame and block headers only). */
function zstdLayoutOfFile(filePath) {
    const fd = fs.openSync(filePath, 'r');
    try {
        const size = fs.fstatSync(fd).size;
        return zstdLayout(size, (position, length) => {
            const bytes = Buffer.alloc(length);
            return bytes.subarray(0, fs.readSync(fd, bytes, 0, length, position));
        });
    }
    finally {
        fs.closeSync(fd);
    }
}
/**
 * How many bytes follow the last complete zstd frame of an archive file
 * without being a frame or the beginning of one — bytes no reader returns
 * (see ZstdLayout). 0 for a `.zst` that is exactly its frames, for a plain
 * file, for a missing file, and for a `.zst` that is a read error (that one
 * is reported by the read itself). Reads the frame and block headers only.
 */
export function archiveTrailingBytes(filePath) {
    const resolved = resolveArchiveFile(filePath);
    if (!resolved || !resolved.endsWith(ZST_SUFFIX))
        return 0;
    return zstdLayoutOfFile(resolved).trailingBytes;
}
/**
 * The decompressed bytes of a `.zst` file, frame after frame. What a damaged
 * file still holds is yielded first — a caller reading a line range inside it
 * gets its lines — and then the read fails: a consumer that reads to the end
 * never takes the head for the whole file.
 */
async function* decompressedZstdChunks(resolved) {
    const layout = zstdLayoutOfFile(resolved);
    const size = fs.statSync(resolved).size;
    const ranges = layout.cutFrameAt === null ? layout.frames : [...layout.frames, { start: layout.cutFrameAt, end: size }];
    for (const range of ranges) {
        if (range.end <= range.start)
            continue;
        // pipeline() carries a source error (the file swapped by the external
        // compressor between resolve and open) and a decoder error to the iterator.
        const decoded = pipeline(fs.createReadStream(resolved, { start: range.start, end: range.end - 1 }), zstd.createZstdDecompress(), () => { });
        const isCutTail = layout.cutFrameAt !== null
            && range.start === layout.cutFrameAt
            && layout.problem !== null
            && layout.problem !== 'it does not start with a zstd frame';
        try {
            for await (const chunk of decoded)
                yield chunk;
        }
        catch (err) {
            if (!isCutTail || err?.syscall !== undefined)
                throw err;
        }
    }
    if (layout.problem)
        throw incompleteZstdError(resolved, layout.problem);
}
/** Read an archive file as UTF-8, transparently decompressing `.zst`. */
export function readArchiveFile(filePath) {
    const resolved = resolveArchiveFile(filePath);
    if (!resolved) {
        throw Object.assign(new Error(`ENOENT: no such file, open '${filePath}'`), { code: 'ENOENT' });
    }
    const buf = fs.readFileSync(resolved);
    if (resolved.endsWith(ZST_SUFFIX)) {
        return requireZstdSync()(buf, resolved).toString('utf-8');
    }
    return buf.toString('utf-8');
}
/**
 * Create a readable stream over an archive file, transparently decompressing
 * `.zst`. Suitable as input for readline.createInterface. A `.zst` that ends
 * inside a frame (or holds no frame) ends in an 'error', after the bytes it
 * does hold; bytes after its last complete frame that begin no frame are not
 * read and are no error (archiveTrailingBytes counts them).
 * `start`: skip that many bytes - of a plain file only (a compressed one has to
 * be decompressed from its beginning).
 */
export function createArchiveReadStream(filePath, start = 0) {
    const resolved = resolveArchiveFile(filePath);
    if (!resolved) {
        // Match fs.createReadStream semantics: surface ENOENT to stream consumers.
        return fs.createReadStream(filePath);
    }
    if (resolved.endsWith(ZST_SUFFIX)) {
        if (start > 0)
            throw new Error(`A compressed archive can only be read from its start: ${resolved}`);
        if (zstd.createZstdDecompress) {
            // pipeline() propagates errors to the returned stream — bare .pipe()
            // would leave them unhandled and crash. The byte limiter enforces the
            // same decompression-bomb cap as the sync path, over all frames together
            // (stream constructors ignore maxOutputLength).
            const limiter = createByteLimit(maxDecompressedBytes());
            pipeline(Readable.from(decompressedZstdChunks(resolved), { objectMode: false }), limiter, () => { });
            return limiter;
        }
        // Fallback: decompress in memory (capped via maxOutputLength)
        const content = requireZstdSync()(fs.readFileSync(resolved), resolved);
        return Readable.from([content]);
    }
    return fs.createReadStream(resolved, { start, highWaterMark: READ_CHUNK_BYTES });
}
/**
 * Line beginnings passed in plain files read before, one per block read, by file identity: the next page of a
 * long conversation, or another range of it, begins near itself instead of at the first line of the file.
 */
const passedLines = new Map();
const PASSED_FILES_MAX = 32; // configurable-ok
function passedLinesOf(file, { dev, ino, size, mtimeMs }) {
    const key = `${file}:${dev}:${ino}:${size}:${mtimeMs}`;
    const passed = passedLines.get(key) ?? [FILE_START];
    passedLines.delete(key);
    passedLines.set(key, passed);
    if (passedLines.size > PASSED_FILES_MAX)
        passedLines.delete(passedLines.keys().next().value);
    return passed;
}
/** The lines of an archive file from `startLine` on; a group before it may come first. */
function linesFrom(filePath, startLine) {
    const resolved = resolveArchiveFile(filePath);
    if (!resolved || resolved.endsWith(ZST_SUFFIX))
        return archiveLines(createArchiveReadStream(filePath));
    // One descriptor for the identity and the bytes: the file may be replaced by a longer copy at any time.
    const fd = fs.openSync(resolved, 'r');
    const passed = passedLinesOf(resolved, fs.fstatSync(fd));
    let nearest = passed.length - 1;
    while (nearest > 0 && passed[nearest].line > startLine)
        nearest--;
    const from = passed[nearest];
    const lines = archiveLines(fs.createReadStream(resolved, { fd, start: from.offset, highWaterMark: READ_CHUNK_BYTES }), from);
    return (async function* () {
        for await (const group of lines) {
            if (group[0].offset > passed[passed.length - 1].offset)
                passed.push({ line: group[0].line, offset: group[0].offset });
            yield group;
        }
    })();
}
/**
 * Read lines `startLine`..`endLine` (1-indexed, inclusive, plus `lookahead` more) of an archive file as a
 * stream, plain or `.zst`. Only the requested lines are kept and the stream is closed as soon as the last one
 * is seen, so the cost follows the range and not the file: a file larger than a JS string can hold
 * (readArchiveFile fails on those) is readable, and so is the head of a `.zst` whose full size is over the
 * decompression cap. `maxChars` bounds what is collected (at least one line is always returned).
 * A stream error — missing file, decompression cap, bad or incomplete zstd frame — rejects; it never yields a
 * short result. (A range that ends before the damaged part of a `.zst` is still read: the stream is closed there.)
 */
export async function readArchiveLineRange(filePath, opts = {}) {
    const startLine = opts.startLine ?? 1;
    const lastWanted = opts.endLine === undefined ? Infinity : opts.endLine + (opts.lookahead ?? 0);
    const maxChars = opts.maxChars ?? Infinity;
    const lines = [];
    let last = 0;
    let chars = 0;
    // Leaving the loop closes the stream; what it had already buffered behind the range is dropped unread.
    for await (const group of linesFrom(filePath, startLine)) {
        // The lines before the range are only counted: their bytes are not even turned into text.
        if (group[group.length - 1].lastLine < startLine) {
            last = group[group.length - 1].lastLine;
            continue;
        }
        for (const at of group) {
            last = at.lastLine;
            if (last < startLine)
                continue;
            const text = lineText(at);
            lines.push({ line: at.line, text });
            chars += text.length;
            if (last >= lastWanted)
                return { lines, totalLines: null, stoppedEarly: false };
            if (chars >= maxChars)
                return { lines, totalLines: null, stoppedEarly: true };
        }
    }
    return { lines, totalLines: last, stoppedEarly: false };
}
/** stat() the resolved archive file (plain or compressed), null if missing. */
export function statArchiveFile(filePath) {
    const resolved = resolveArchiveFile(filePath);
    if (!resolved)
        return null;
    try {
        return fs.statSync(resolved);
    }
    catch {
        return null;
    }
}
/**
 * Read exactly this file as UTF-8 (decompressing a `.zst`), without choosing
 * between the plain and compressed variants again. For a caller that has
 * already resolved and checked the path (read-guard.ts): readArchiveFile()
 * would pick the newer variant by itself, which may be a file the caller never
 * checked.
 */
export function readResolvedArchiveFile(exactPath) {
    const buf = fs.readFileSync(exactPath);
    if (exactPath.endsWith(ZST_SUFFIX)) {
        return requireZstdSync()(buf, exactPath).toString('utf-8');
    }
    return buf.toString('utf-8');
}
