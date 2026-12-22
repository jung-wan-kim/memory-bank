#!/usr/bin/env node
// Cuts the turns that are not in the passage index and looks up the lines of their passages (src/passage-backfill.ts).
// Started by the maintenance at a session start; what is done is in the database, so it can end and begin at any time.
// Usage: node scripts/passage-backfill-worker.js
import os from 'node:os';
import { cutPendingTurns, dropUnusedPassageTexts, recordPassageLines } from '../dist/passage-backfill.js';
import { runWorker } from '../dist/worker.js';

const PRIORITY = 10; // below everything interactive
const seconds = (since) => ((Date.now() - since) / 1000).toFixed(1);

runWorker('passage-backfill', async (db, log) => {
  try { os.setPriority(PRIORITY); } catch { /* not permitted here — run at the normal priority */ }

  let started = Date.now();
  const cut = cutPendingTurns(db);
  if (cut) log(`cut ${cut} turns in ${seconds(started)}s`);

  started = Date.now();
  const { files, recorded, unavailable, errors } = await recordPassageLines(db);
  if (files) log(`lines of ${recorded} turns from ${files} transcripts in ${seconds(started)}s (${unavailable} turns not found in theirs)`);
  for (const error of errors) log(`unreadable transcript — ${error}`);
  const dropped = dropUnusedPassageTexts(db);
  if (dropped) log(`dropped ${dropped} passage texts no turn holds any more`);
});
