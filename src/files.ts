import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getIndexDir, privateDir } from './paths.js';
import { messageOf } from './text.js';

/**
 * Replace a file whole: whoever reads it sees the text before or this one, and two writers do not mix. Returns what the
 * new file is known by, as `fileIdentity` has it.
 */
export function replaceFile(file: string, text: string | Uint8Array, mode = 0o600): string {
  const own = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(own, text, { mode });
    const { known } = fileIdentity(own)!;
    fs.renameSync(own, file);
    return known;
  } catch (error) {
    fs.rmSync(own, { force: true });
    throw error;
  }
}

/**
 * Which file has that name now, or null when none has: `known` stays the same when a file gets another name, `whole`
 * changes with everything that is done to it. One that cannot be looked at is an error, not a missing one.
 */
export function fileIdentity(file: string): { known: string; whole: string } | null {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`${file} is not a file`);
  const known = [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
  return { known, whole: `${known}:${stat.ctimeNs}` };
}

/** What a JSON file says, or null when there is none. Throws when it is there and cannot be read. */
export function readJson<T>(file: string): T | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return JSON.parse(text) as T;
}

const MAX_BYTES = 1024 * 1024; // configurable-ok: the established size of these logs

/**
 * Append one line to `<index dir>/logs/<name>.jsonl`, for programs whose output nobody sees. A log that has grown
 * past `maxBytes` starts anew, the old one is kept once. Never throws: the program has done its work.
 */
export function appendJsonLog(name: string, entry: object, { maxBytes = MAX_BYTES, old = '.1' } = {}): void {
  try {
    const file = path.join(privateDir(path.join(getIndexDir(), 'logs')), `${name}.jsonl`);
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > maxBytes) fs.renameSync(file, file + old);
    fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  } catch (error) {
    console.error(`[memory-bank] logs/${name}.jsonl cannot be written: ${messageOf(error)}`);
  }
}
