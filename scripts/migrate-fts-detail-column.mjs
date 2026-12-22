#!/usr/bin/env node
// Gives a text index from before 1.2 (exchanges_fts, detail=full) today's format, which takes a sixth of the room and
// finds the same. One transaction: whatever ends it, there is a whole index, the old one or the new one.
// Usage: node scripts/migrate-fts-detail-column.mjs [--db PATH] [--dry-run]
import { rebuildTextIndex } from '../dist/schema.js';
import { fail, repairArgs, withRepairDb } from './lib/repair.mjs';

const args = repairArgs({ values: ['--db'], flags: ['--dry-run'] }, [{ label: 'a migration', allow: ['--dry-run'] }]);
const dryRun = args.flags.has('--dry-run');

await withRepairDb('migrate-fts-detail-column', args, { write: !dryRun }, (db) => {
  const made = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'exchanges_fts'`).pluck().get();
  if (!made) fail('exchanges_fts missing — run initDatabase first');
  if (/detail\s*=\s*column/i.test(made)) return console.log('already detail=column — nothing to do');
  console.log(`exchanges: ${db.prepare('SELECT count(*) FROM exchanges').pluck().get()} rows, FTS detail=full → column`);
  if (dryRun) return console.log('dry-run — no changes');
  const started = Date.now();
  rebuildTextIndex(db);
  const hits = db.prepare('SELECT count(*) FROM exchanges_fts WHERE exchanges_fts MATCH ?').pluck().get('"the"');
  return console.log(`✅ detail=column rebuild: ${((Date.now() - started) / 1000).toFixed(1)}s (probe "the" → ${hits} hits). Run VACUUM to reclaim disk.`);
});
