/**
 * The lines of a transcript, read as bytes.
 *
 * A line ends at a line feed and nowhere else. JSON text may hold U+2028 and U+2029 as they are, and Node's
 * readline ends a line there too: a message that held one was cut into pieces that do not parse, so it was
 * missing from the index and from what `read` shows, without a word.
 *
 * The NUMBER of a line still counts those characters (and a lone carriage return) as line ends. The index
 * identifies a turn by the numbers readline gave, so everything after such a message keeps its number. The
 * message itself takes up one number per piece and is known by the first. Before Node 24 readline ended no line at
 * U+2028 and U+2029, and there they do not count.
 */
/** Where a line begins. */
export interface LinePosition {
    /** Its number, from 1. */
    line: number;
    /** Bytes before it in the file (decompressed). */
    offset: number;
}
export interface ArchiveLine extends LinePosition {
    /** The last number it takes up: `line`, unless it holds separators. */
    lastLine: number;
    /** Its content, without the line end. */
    bytes: Buffer;
}
export declare const FILE_START: LinePosition;
/**
 * The lines of a byte stream, in groups (one per chunk that ends any). `from`: where in the file the stream
 * begins, when it is not read from its start.
 */
export declare function archiveLines(chunks: AsyncIterable<Buffer | string>, from?: LinePosition): AsyncGenerator<ArchiveLine[]>;
/** A line as text, without the carriage return of a CRLF. */
export declare function lineText({ bytes }: ArchiveLine): string;
