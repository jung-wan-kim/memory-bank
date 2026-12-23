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

export const FILE_START: LinePosition = { line: 1, offset: 0 };

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const SEPARATORS = Number.parseInt(process.versions.node) < 24 ? [] : [Buffer.from('\u2028'), Buffer.from('\u2029')];

/** Whether a line in these bytes may take up more than one number: one look at a whole chunk instead of one per line. */
const mayHoldBreaks = (bytes: Buffer): boolean =>
  bytes.includes(CARRIAGE_RETURN) || SEPARATORS.some((separator) => bytes.includes(separator));

/** The line ends readline saw inside a line. */
function breaksIn(bytes: Buffer): number {
  let breaks = 0;
  for (const separator of SEPARATORS) {
    for (let at = bytes.indexOf(separator); at >= 0; at = bytes.indexOf(separator, at + separator.length)) breaks++;
  }
  // The carriage return of a CRLF belongs to the line end that follows it.
  for (let at = bytes.indexOf(CARRIAGE_RETURN); at >= 0 && at < bytes.length - 1; at = bytes.indexOf(CARRIAGE_RETURN, at + 1)) breaks++;
  return breaks;
}

/**
 * The lines of a byte stream, in groups (one per chunk that ends any). `from`: where in the file the stream
 * begins, when it is not read from its start.
 */
export async function* archiveLines(
  chunks: AsyncIterable<Buffer | string>,
  from: LinePosition = FILE_START,
): AsyncGenerator<ArchiveLine[]> {
  let { line, offset } = from;
  /** The beginning of a line that goes on in the next chunk. */
  let pending: Buffer[] = [];
  const take = (bytes: Buffer, look: boolean): ArchiveLine => {
    const taken = { line, offset, bytes, lastLine: line + (look ? breaksIn(bytes) : 0) };
    line = taken.lastLine + 1;
    offset += bytes.length + 1;
    return taken;
  };
  for await (const data of chunks) {
    const chunk = typeof data === 'string' ? Buffer.from(data) : data;
    const look = mayHoldBreaks(chunk);
    const lines: ArchiveLine[] = [];
    let start = 0;
    for (let end = chunk.indexOf(LINE_FEED); end >= 0; end = chunk.indexOf(LINE_FEED, start)) {
      const rest = chunk.subarray(start, end);
      // A line of several chunks is looked at whole: a separator may lie across two of them.
      lines.push(pending.length > 0 ? take(Buffer.concat([...pending, rest]), true) : take(rest, look));
      pending = [];
      start = end + 1;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
    if (lines.length > 0) yield lines;
  }
  if (pending.length > 0) yield [take(Buffer.concat(pending), true)];
}

/** A line as text, without the carriage return of a CRLF. */
export function lineText({ bytes }: ArchiveLine): string {
  const end = bytes[bytes.length - 1] === CARRIAGE_RETURN ? bytes.length - 1 : bytes.length;
  return bytes.toString('utf8', 0, end);
}
