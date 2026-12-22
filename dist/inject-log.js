import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { appendJsonLog } from './files.js';
import { getIndexDir } from './paths.js';
import { takeLock } from './pid-lock.js';
import { ownVersion } from './proc.js';
export const shortId = (id) => id.slice(0, 12);
/** Tells the lines of one session from another's without naming it. */
export const sessionKey = (sessionId) => typeof sessionId === 'string' && sessionId ? createHash('sha256').update(sessionId).digest('hex').slice(0, 12) : undefined;
export const pluginVersion = () => ownVersion() ?? undefined;
export const getInjectLogPath = () => path.join(getIndexDir(), 'logs', 'inject-context.jsonl');
const MAX_LOG_BYTES = 5 * 1024 * 1024; // configurable-ok: the established size of this log
/** Add a line; a full log becomes `.old` first. Never throws: the log must not cost a prompt its block. */
export function appendInjectLog(entry) {
    try {
        const file = getInjectLogPath();
        const isFull = () => (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES;
        if (isFull()) {
            // Of two runs that find it full one moves it: the other would put a log of one line over the old one.
            const lock = takeLock(`${file}.lock`);
            try {
                if (lock.acquired && isFull())
                    fs.renameSync(file, `${file}.old`);
            }
            finally {
                if (lock.acquired)
                    lock.release();
            }
        }
        appendJsonLog('inject-context', entry, { maxBytes: Infinity });
    }
    catch { /* see above */ }
}
