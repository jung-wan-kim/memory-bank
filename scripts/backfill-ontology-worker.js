#!/usr/bin/env node

/**
 * Give every fact without a category one (src/ontology-backfill.ts). Started detached by session-start-maintenance.js;
 * a run is bounded, and the next one goes on where it ended.
 *
 * Usage: node scripts/backfill-ontology-worker.js [--max <facts>]
 * Environment: BACKFILL_ONTOLOGY_MAX (facts per run, 200), BACKFILL_BATCH_SIZE (facts per call, 20),
 * BACKFILL_CONCURRENCY (calls at a time, 4), BACKFILL_RELATIONS=1 (judge how the facts are related, one call each)
 */
import { boundedCount } from '../dist/cli-args.js';
import { backfillOntology } from '../dist/ontology-backfill.js';
import { runWorker } from '../dist/worker.js';

const { env, argv } = process;
await runWorker('backfill-ontology', (db, log) => backfillOntology(db, log, {
  max: boundedCount(argv.includes('--max') ? argv[argv.indexOf('--max') + 1] : env.BACKFILL_ONTOLOGY_MAX, 200, 1000),
  batchSize: Math.max(1, boundedCount(env.BACKFILL_BATCH_SIZE, 20, 50)),
  concurrency: Math.max(1, boundedCount(env.BACKFILL_CONCURRENCY, 4, 8)),
  relations: env.BACKFILL_RELATIONS === '1',
}));
