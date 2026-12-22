import fs from 'node:fs';
import { messageOf } from './text.js';

/** What a run changed, for taking it back by hand or with --undo: a header and a line per row. */
type Row = Record<string, unknown>;

/**
 * Make a change that writes its undo file before it touches a row, never over another file and for the owner only.
 * When the change fails the file goes: it would tell of something that has not happened.
 */
export function withUndoFile<T>(file: string, change: (write: (header: Row, rows: Row[]) => void) => T): T {
  let written = false;
  try {
    return change((header, rows) => {
      fs.writeFileSync(file, [header, ...rows].map((row) => `${JSON.stringify(row)}\n`).join(''), { flag: 'wx', mode: 0o600, flush: true });
      written = true;
    });
  } catch (error) {
    if (written) fs.rmSync(file, { force: true });
    throw error;
  }
}

/** Read an undo file that `kind` runs of these versions have written. Throws when it is another file or not whole. */
export function readUndoFile<T extends Row>(file: string, kind: string, versions: number[], isRow: (row: T) => boolean) {
  let header: Row & { applied_at: string };
  let rows: T[];
  try {
    [header, ...rows] = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  } catch (error) {
    throw new Error(`cannot read undo file ${file}: ${messageOf(error)}`);
  }
  if (header?.kind !== kind || !versions.includes(header.version as number) || typeof header.applied_at !== 'string') {
    throw new Error(`${file} is not an undo file of this script`);
  }
  if (rows.length !== header.count || !rows.every((row) => row && isRow(row))) {
    throw new Error(`${file} is incomplete or malformed (${rows.length} row(s), header says ${header.count})`);
  }
  return { header, rows };
}
