#!/usr/bin/env node

/**
 * Detached worker of fact-consolidate-hook.js: compares the facts stored since the last run with their neighbours.
 * What it does and why is in src/consolidate-worker.ts; its log is `<index dir>/fact-consolidate.log`:
 *   worker: processed=<facts> haiku=<calls> merged=… contradictions=… evolutions=… rewritten=<sentences changed>
 *           kr_missing=<of those, without a Korean sentence> changed_pairs=<verdicts not applied> cursor=<fact id>
 *   worker: ERROR fact=<id> kind=<internal|transient|deterministic|unknown> msg=<message>
 *   worker: held consecutive_failures=… since=… next_attempt=…   (state/fact-consolidate-health.json)
 * LAST_CONSOLIDATED_AT=<time>: where the first run on a database begins (default: at its first fact).
 */
import { consolidateLockPath } from '../dist/consolidate-health.js';
import { runConsolidation } from '../dist/consolidate-worker.js';
import { oneLine } from '../dist/text.js';
import { lockUntilExit, workerLog } from '../dist/worker.js';

const log = workerLog('fact-consolidate');
const lock = lockUntilExit(consolidateLockPath());
// Whoever holds it compares the facts of every project, so nothing is lost.
if (lock.taken) await runConsolidation(log);
else if (lock.problem) log(`worker: lock unavailable (${oneLine(lock.problem)}) — not started`);
