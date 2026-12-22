#!/usr/bin/env node
/**
 * Extract facts from the sessions that still have something to extract: `node scripts/backfill-extract-worker.js [--max N]`.
 * A run ends after N of them (BACKFILL_EXTRACT_MAX, 40), and the next session start begins another.
 */
import { boundedCount } from '../dist/cli-args.js';
import { backfillSessions } from '../dist/extract-workers.js';
import { runWorker } from '../dist/worker.js';

const at = process.argv.indexOf('--max');
const max = boundedCount(at > -1 ? process.argv[at + 1] : process.env.BACKFILL_EXTRACT_MAX, 40, 200);
const concurrency = Math.max(1, boundedCount(process.env.BACKFILL_CONCURRENCY, 4, 8));
await runWorker('backfill-extract', (db, log) => backfillSessions(db, log, { max, concurrency }));
