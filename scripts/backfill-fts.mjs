#!/usr/bin/env node
// Builds the text index of the turns (exchanges_fts) from their text: for a database that had turns before it had the
// index. Turns that come later are indexed as they are written. Usage: node scripts/backfill-fts.mjs
import { rebuildTextIndex } from '../dist/schema.js';
import { withRepairDb } from './lib/repair.mjs';

await withRepairDb('backfill-fts', null, { write: true, migrate: true, prefix: 'FTS backfill failed: ' }, (db) => {
  const started = Date.now();
  const turns = rebuildTextIndex(db);
  const hits = db.prepare('SELECT count(*) FROM exchanges_fts WHERE exchanges_fts MATCH ?').pluck().get('"the"');
  console.log(`FTS rebuild done: indexed ${turns} exchanges in ${((Date.now() - started) / 1000).toFixed(1)}s (probe "the" → ${hits} hits)`);
});
