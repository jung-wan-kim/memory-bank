#!/usr/bin/env node
// Builds the text index of the turns (exchanges_fts) from their text: for a database that had turns before it had the
// index. Turns that come later are indexed as they are written. Usage: node scripts/backfill-fts.mjs
import { initDatabase } from '../dist/db.js';
import { rebuildTextIndex } from '../dist/schema.js';
import { messageOf } from '../dist/text.js';

try {
  const started = Date.now();
  const db = initDatabase();
  const turns = rebuildTextIndex(db);
  const hits = db.prepare('SELECT count(*) FROM exchanges_fts WHERE exchanges_fts MATCH ?').pluck().get('"the"');
  console.log(`FTS rebuild done: indexed ${turns} exchanges in ${((Date.now() - started) / 1000).toFixed(1)}s (probe "the" → ${hits} hits)`);
  db.close();
} catch (error) {
  console.error('FTS backfill failed:', messageOf(error));
  process.exit(1);
}
