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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../dist/db.js';
import { getIndexDir } from '../dist/paths.js';
import { acquirePidLock, releasePidLock } from '../dist/pid-lock.js';
import { cutPendingTurns, dropUnusedPassageTexts, recordPassageLines } from '../dist/passage-backfill.js';

const LOCK = path.join(getIndexDir(), 'passage-backfill.lock');
const LOG = path.join(getIndexDir(), 'passage-backfill.log');
const PRIORITY = 10; // below everything interactive

function log(line) {
  const msg = `[${new Date().toISOString()}] ${line}`;
  try { fs.appendFileSync(LOG, msg + '\n'); } catch { /* best-effort */ }
  console.log(msg);
}

async function main() {
  const lock = acquirePidLock(LOCK);
  if (!lock.acquired) {
    console.log(`passage-backfill: ${lock.problem ?? 'another run is in progress'}, exiting`);
    return;
  }
  try { os.setPriority(PRIORITY); } catch { /* not permitted here — run at the normal priority */ }
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopping = true; });
  const stop = () => stopping;
  const seconds = (since) => ((Date.now() - since) / 1000).toFixed(1);

  let db;
  try {
    db = initDatabase();
    let started = Date.now();
    const cut = cutPendingTurns(db, { stop });
    if (cut) log(`cut ${cut} turns in ${seconds(started)}s`);

    started = Date.now();
    const lines = await recordPassageLines(db, { stop });
    if (lines.files) log(`lines of ${lines.recorded} turns from ${lines.files} transcripts in ${seconds(started)}s (${lines.unavailable} turns not found in theirs)`);
    for (const error of lines.errors) log(`unreadable transcript — ${error}`);

    const dropped = dropUnusedPassageTexts(db, { stop });
    if (dropped) log(`dropped ${dropped} passage texts no turn holds any more`);
    if (stopping) log('stopped by a signal — the rest is done by the next run');
  } catch (error) {
    log(`ERROR ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    releasePidLock(LOCK);
  }
}

main();
