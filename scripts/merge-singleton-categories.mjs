#!/usr/bin/env node
/**
 * Merge ontology categories with few facts into a near one of the same domain (src/merge-categories.ts).
 * Run scripts/backfill-category-embeddings.mjs first: only those with a vector are found.
 *
 *   [MERGE_SIM_THRESHOLD=0.93] [MERGE_MAX_FACTS=1] node scripts/merge-singleton-categories.mjs [--dry-run]
 *       List what would be merged (so does DRY_RUN=1); --apply merges. category_merge_log says which facts moved.
 */
import { generateEmbedding } from '../dist/embeddings.js';
import { mergeSmallCategories } from '../dist/merge-categories.js';
import { numberSetting, repairArgs, withRepairDb } from './lib/repair.mjs';

const NAME = 'merge-singleton-categories';
const { mode } = repairArgs({ flags: ['--apply', '--dry-run'] }, [{ flag: '--apply', allow: ['--dry-run'] }, { allow: ['--dry-run'] }], {
  prefix: `${NAME}: `,
  usage: ['Usage: [MERGE_SIM_THRESHOLD=0.93] [MERGE_MAX_FACTS=1] node scripts/merge-singleton-categories.mjs [--apply]   (no argument: preview only)'],
  check: ({ flags }) => {
    if (flags.has('--apply') && (flags.has('--dry-run') || process.env.DRY_RUN === '1')) throw new Error('--apply cannot be used with --dry-run or DRY_RUN=1');
  },
});
const apply = mode === '--apply';
const minSimilarity = numberSetting('MERGE_SIM_THRESHOLD', process.env.MERGE_SIM_THRESHOLD, { fallback: 0.93, min: 0.5, max: 0.999, whole: false });
const maxFacts = numberSetting('MERGE_MAX_FACTS', process.env.MERGE_MAX_FACTS, { fallback: 1, min: 1, max: 1000 });

await withRepairDb(NAME, null, { write: apply, migrate: true, prefix: `${NAME} failed: ` }, async (db) => {
  const { merged } = await mergeSmallCategories(db, generateEmbedding, { apply, minSimilarity, maxFacts, log: console.log });
  if (!apply && merged > 0) console.log(`dry run: nothing changed. --apply merges the ${merged} categor${merged === 1 ? 'y' : 'ies'} listed above.`);
});
