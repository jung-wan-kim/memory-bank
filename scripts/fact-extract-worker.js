#!/usr/bin/env node
/**
 * Extract facts from the session that has just ended, then write what is new into sync/ for the other devices.
 * Started by fact-extract-hook.js with SESSION_ID, CWD and SESSION_END_REASON.
 */
import { extractEndedSession } from '../dist/extract-workers.js';
import { describeExport, exportForSync } from '../dist/sync-export.js';
import { messageOf } from '../dist/text.js';
import { workerLog } from '../dist/worker.js';

const log = workerLog('fact-extract');
const { SESSION_ID: id, CWD: project = process.cwd(), SESSION_END_REASON: reason } = process.env;
await extractEndedSession({ id, project, reason }, log).catch((error) => log(`worker: FATAL ${messageOf(error)}`));
try {
  log(`sync-export: ${describeExport(exportForSync())}`);
} catch (error) {
  log(`sync-export: ERROR ${messageOf(error)}`);
}
