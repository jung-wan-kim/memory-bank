import path from 'node:path';
import { archiveFileExists, summaryPathFor, writeSummary } from './archive-io.js';
import { shouldIndexExchange } from './noise.js';
import { getIndexDir } from './paths.js';
import { takeLock } from './pid-lock.js';
import { isSessionExcluded, SESSION_ID } from './session-exclusion.js';
import { ask } from './sync.js';
import { messageOf } from './text.js';
const HOUR_MS = 60 * 60 * 1000;
const RETRY_AT_MOST_MS = 7 * 24 * HOUR_MS; // configurable-ok
/**
 * Write the summaries that are missing, for sessions that have been quiet for a while (what is summarized while it goes
 * on is never brought up to date). At most `limit` conversations have calls made for them, `width` at a time; one with
 * nothing to summarize takes no place. One that failed waits an hour, then twice as long each time, behind the ones
 * that did not: so the same few cannot keep the others from theirs.
 */
export async function summarizeConversations(files, result, { limit = 10, width = 3, quietMs = HOUR_MS } = {}) {
    const missing = files.filter((file) => SESSION_ID.test(path.basename(file, '.jsonl')) && !archiveFileExists(summaryPathFor(file)));
    const due = dueForSummary(missing, quietMs);
    if (due.length === 0)
        return;
    const lock = takeLock(path.join(getIndexDir(), 'sync-summaries.lock'));
    if (!lock.acquired) {
        if (lock.problem)
            result.errors.push({ file: getIndexDir(), error: `cannot take the lock for summaries: ${lock.problem}` });
        console.error('  (another run is writing summaries)');
        return;
    }
    const { initDatabase } = await import('./db.js');
    const { summarizeConversation } = await import('./summarizer.js');
    const db = initDatabase();
    try {
        const turnsOf = db.prepare(`
      SELECT user_message AS userMessage, assistant_message AS assistantMessage, is_sidechain AS isSidechain
      FROM exchanges WHERE archive_path = ? ORDER BY line_start`);
        const postpone = db.prepare('UPDATE archive_progress SET summary_failures = summary_failures + 1, summary_retry_at = ? WHERE archive_path = ?');
        let started = 0;
        let waiting = 0;
        const summarize = async ({ file, failures }) => {
            const sessionId = path.basename(file, '.jsonl');
            try {
                const turns = turnsOf.all(file).filter(shouldIndexExchange);
                if (turns.length === 0 || isSessionExcluded(db, sessionId))
                    return;
                if (started >= limit) {
                    waiting++;
                    return;
                }
                started++;
                console.error(`  Summarizing ${path.basename(file)} (${turns.length} exchanges)...`);
                const summary = await summarizeConversation(turns);
                if (isSessionExcluded(db, sessionId))
                    return; // since the call
                writeSummary(summaryPathFor(file), summary);
                result.summarized++;
            }
            catch (error) {
                result.errors.push({ file, error: `Summary generation failed: ${messageOf(error)}` });
                postpone.run(Date.now() + Math.min(HOUR_MS * 2 ** failures, RETRY_AT_MOST_MS), file);
            }
        };
        const queue = due.values();
        await Promise.all(Array.from({ length: width }, async () => {
            for (const conversation of queue)
                await summarize(conversation);
        }));
        if (waiting > 0)
            console.error(`  (${waiting} more wait for a later run: ${limit} summaries are written in one)`);
    }
    finally {
        db.close();
        lock.release();
    }
}
/** The conversations that can be summarized now, the ones that failed least often first. */
function dueForSummary(files, quietMs) {
    return files.length === 0 ? [] : ask((db) => {
        const failuresOf = db.prepare(`
      SELECT summary_failures FROM archive_progress AS p WHERE archive_path = ? AND summary_retry_at <= ?
        AND (SELECT max(timestamp) FROM exchanges WHERE archive_path = p.archive_path) <= ?`).pluck();
        const now = Date.now();
        const quietSince = new Date(now - quietMs).toISOString();
        return files.flatMap((file) => {
            const failures = failuresOf.get(file, now, quietSince);
            return failures === undefined ? [] : [{ file, failures }];
        }).sort((a, b) => a.failures - b.failures);
    });
}
