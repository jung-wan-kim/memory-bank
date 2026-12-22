#!/usr/bin/env node
// Makes the vectors that facts and turns lack or have from another model, newest turns first.
// Started by the maintenance at a session start; what is done is in the database, so it can end and begin at any time.
// Usage: node scripts/reembed-worker.js [--facts-only] [--max-exchanges N]
import { boundedCount, parseCliArgs } from '../dist/cli-args.js';
import { EMBEDDING_MODEL, EMBEDDING_VERSION, initEmbeddings } from '../dist/embeddings.js';
import { fillFactVectors } from '../dist/fact-vectors.js';
import { fillVectors } from '../dist/index-exchanges.js';
import { buildReembedPending } from '../dist/reembed-selector.js';
import { runWorker } from '../dist/worker.js';

const LOG_EVERY = 200; // configurable-ok
const args = parseCliArgs(process.argv.slice(2), { values: ['--max-exchanges'], flags: ['--facts-only'] });
const most = args.flags.has('--facts-only') ? 0 : boundedCount(args.values['--max-exchanges'], Infinity, Infinity);
/** Sessions read all the time, so the log is hardly ever emptied by itself and slows down a run of hours. */
function emptyWal(db) {
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* the next time */ }
}

runWorker('reembed', async (db, log) => {
  log(`reembed: start (model=${EMBEDDING_MODEL}, version=${EMBEDDING_VERSION})`);
  await initEmbeddings();
  const facts = await fillFactVectors(db, (done, of) => { if (done % LOG_EVERY === 0) log(`facts: ${done}/${of}`); });
  if (facts) log(`facts: done (${facts})`);
  emptyWal(db);

  const { clause, params } = buildReembedPending(EMBEDDING_VERSION);
  const pending = db.prepare(`SELECT count(*) FROM exchanges e WHERE ${clause}`).pluck().get(...params);
  let done = 0;
  for (let filled = 1; filled > 0 && done < most; done += filled) {
    filled = await fillVectors(db, { limit: Math.min(LOG_EVERY, most - done) });
    emptyWal(db);
    if (filled) log(`exchanges: ${done + filled}/${Math.min(pending, most)}`);
  }
  if (done) log(`exchanges: done this run (${done}, remaining ${Math.max(0, pending - done)})`);
  log('reembed: complete');
});
