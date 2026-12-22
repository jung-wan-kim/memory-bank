#!/usr/bin/env node
// Frees the empty slots of the vector tables that are filled below --min-ratio, so that searches stop reading them.
// The vectors stay as they are. The maintenance at a session start does the same.
// Usage: node scripts/compact-vec-tables.mjs [--db PATH] [--min-ratio 0.8] [--dry-run]
import { compactSparseVecTables, vecTableFill } from '../dist/vec-compact.js';
import { VEC_TABLES } from '../dist/vectors.js';
import { fail, repairArgs, withRepairDb } from './lib/repair.mjs';

const args = repairArgs({ values: ['--db', '--min-ratio'], flags: ['--dry-run'] }, [{ label: 'a compaction', allow: ['--min-ratio', '--dry-run'] }]);
const given = args.values['--min-ratio'] ?? '0.8';
const minRatio = Number(given);
if (!(minRatio > 0 && minRatio <= 1)) fail(`--min-ratio must be in (0, 1], got ${given}`);

const percent = ({ ratio }) => `fill ${(ratio * 100).toFixed(1)}%`;
const describe = (fill) => (fill ? `${fill.rows} rows / ${fill.slots} slots in ${fill.chunks} chunks (${percent(fill)})` : 'absent');
const dryRun = args.flags.has('--dry-run');

await withRepairDb('compact-vec-tables', args, { write: !dryRun }, (db) => {
  for (const table of VEC_TABLES) console.log(`${table}: ${describe(vecTableFill(db, table))}`);
  if (dryRun) return;
  for (const { table, action, reason, error, before, after } of compactSparseVecTables(db, { minRatio })) {
    if (action === 'compacted') console.log(`${table}: ✅ compacted ${before.chunks} → ${after.chunks} chunks (${percent(before)} → ${percent(after)})`);
    else if (action === 'skipped') console.log(`${table}: skipped — ${reason}`);
    else {
      console.error(`${table}: ❌ compaction failed — ${error}`);
      process.exitCode = 1;
    }
  }
});
