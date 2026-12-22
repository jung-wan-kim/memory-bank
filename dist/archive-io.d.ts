import fs from 'node:fs';
export declare const canonicalArchiveName: (fileName: string) => string;
/** Next to the conversation. Only the end of the path is changed: a folder may have ".jsonl" in its name. */
export declare function summaryPathFor(archivePath: string): string;
export declare const writeSummary: (file: string, summary: string) => void;
/** Undefined when there is none. In whole numbers: `fs.Stats` rounds a large inode, to that of another file maybe. */
export declare const statOf: (file: string) => fs.BigIntStats | undefined;
/** What tells a file from every other one, and from itself before it was changed. Empty when there is none. */
export declare const identityOf: (stat: fs.BigIntStats | undefined) => string;
export declare const resolveArchiveFile: (filePath: string) => string | null;
export declare const archivedIdentity: (filePath: string) => string;
export declare const statArchiveFile: (filePath: string) => fs.Stats | null;
export declare const archiveFileExists: (filePath: string) => boolean;
/** Both forms: the one that is left would be taken for the file. */
export declare function removeArchiveFile(filePath: string): void;
/** Delete the summaries of the conversations of every project, in either form. Returns how many there were. */
export declare function removeAllSummaries(archiveDir: string): number;
/**
 * How much a compressed file may unpack to. A small one that fills the memory is an attack; a large one is a long
 * session - transcripts shrink to a tenth or so - and who can plant that could plant what it unpacks to as well.
 */
export declare function unpackedLimit(packedSize?: number): number;
type ReadAt = (position: number, length: number) => Buffer;
/** What `use` makes of some places in a file. */
export declare function readAt<T>(file: string, use: (read: ReadAt, size: number) => T): T;
/** Bytes behind the last frame of a compressed archive that no reader returns; 0 for a plain, a missing and a broken one. */
export declare function archiveTrailingBytes(filePath: string): number;
/** Exactly this file as text: for a path that was checked, which the other form of the file was not (read-guard.ts). */
export declare function readResolvedArchiveFile(file: string): string;
/** An archive file as text, all of it in memory: for summaries. */
export declare const readArchiveFile: (filePath: string) => string;
/** The bytes of an archive file, unpacked. `start`: leave out that many - of a plain one only. */
export declare const archiveChunks: (filePath: string, start?: number) => AsyncGenerator<Buffer>;
interface LinesWanted {
    startLine?: number;
    endLine?: number;
    lookahead?: number;
    maxChars?: number;
}
export interface ArchiveLineRange {
    /** The lines asked for, by the numbers the index has (archive-lines.ts). */
    lines: Array<{
        line: number;
        text: string;
    }>;
    /** Lines in the file - known only when it was read to its end. */
    totalLines: number | null;
    /** It ended at `maxChars`, before the last line asked for. */
    stoppedEarly: boolean;
}
/**
 * The lines `startLine` to `endLine` and `lookahead` more. The file is left as soon as the last one is seen, so it costs
 * what the range is long, and works for files that do not fit into the memory and for the undamaged beginning of a
 * broken one. Any other read error rejects: a short answer is never given for a whole one. At least one line is
 * returned, however small `maxChars` is.
 */
export declare function readArchiveLineRange(filePath: string, { startLine, endLine, lookahead, maxChars }?: LinesWanted): Promise<ArchiveLineRange>;
export {};
