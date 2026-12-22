import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getIndexDir } from './paths.js';

/** Replace a file whole: whoever reads it sees the text before or this one, and two writers do not mix. */
export function replaceFile(file: string, text: string | Uint8Array): void {
  const own = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(own, text, { mode: 0o600 });
    fs.renameSync(own, file);
  } catch (error) {
    fs.rmSync(own, { force: true });
    throw error;
  }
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
 * past `maxBytes` starts anew, the old one is kept once. Throws when the line cannot be written.
 */
export function appendJsonLog(name: string, entry: object, { maxBytes = MAX_BYTES, old = '.1' } = {}): void {
  const file = path.join(getIndexDir(), 'logs', `${name}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > maxBytes) fs.renameSync(file, file + old);
  fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
}
