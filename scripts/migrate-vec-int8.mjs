#!/usr/bin/env node
// Stores the vectors of the turns (vec_exchanges) of a database from before 1.2 as bytes instead of floats: a quarter
// of the room, twice as fast to search, with the same results. Usage: node scripts/migrate-vec-int8.mjs [--db PATH] [--dry-run]
import { ensureSchema } from '../dist/schema.js';
import { convertVecTable, vecTableFill } from '../dist/vec-compact.js';
import { embeddingToVecBlob, floatsOf, getVecTableDtype, VEC_INT8_SCALE } from '../dist/vectors.js';
import { lockVectorTables } from '../dist/worker.js';
import { repairArgs, withRepairDb } from './lib/repair.mjs';

const TARGET = { dtype: 'int8', scale: VEC_INT8_SCALE };
const args = repairArgs({ values: ['--db'], flags: ['--dry-run'] }, [{ label: 'a migration', allow: ['--dry-run'] }]);
const dryRun = args.flags.has('--dry-run');

await withRepairDb('migrate-vec-int8', args, { write: !dryRun }, (db) => {
  if (!dryRun) process.on('exit', lockVectorTables());
  if (getVecTableDtype(db, 'vec_exchanges') === 'int8') return console.log('already int8 — nothing to do');
  console.log(`vec_exchanges rows: ${vecTableFill(db, 'vec_exchanges').rows} (float32)`);
  if (dryRun) return console.log('dry-run — no changes');
  ensureSchema(db);
  const rows = convertVecTable(db, 'vec_exchanges', TARGET, (bytes) => embeddingToVecBlob(floatsOf(bytes), TARGET));
  console.log(`final: ${rows} rows, dtype=int8`);
  return console.log('✅ migration complete. Run VACUUM to reclaim disk space (optional, requires free space).');
});
