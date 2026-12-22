import fs from 'node:fs';
import path from 'node:path';
import { getIndexDir } from './paths.js';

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
