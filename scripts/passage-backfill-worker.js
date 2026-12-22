#!/usr/bin/env node

/**
 * Passage index backfill (detached, resumable) — see src/passage-backfill.ts.
 *
 * Cuts the turns that were indexed before the passage index existed (or by an
 * older version) and records the transcript line of their passages. Started by
 * session-start-maintenance.js when passageBackfillPending() says there is
 * work; what is done is on the rows, so it can be killed and started again at
 * any time. It reads transcripts and writes the local index only — no model,
 * no network. One run at a time (pid lock), at low priority.
 *
 * Usage: node scripts/passage-backfill-worker.js
 */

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
  const lines = await recordPassageLines(db);
  if (lines.files) log(`lines of ${lines.recorded} turns from ${lines.files} transcripts in ${seconds(started)}s (${lines.unavailable} turns not found in theirs)`);
  for (const error of lines.errors) log(`unreadable transcript — ${error}`);

  const dropped = dropUnusedPassageTexts(db);
  if (dropped) log(`dropped ${dropped} passage texts no turn holds any more`);
});
