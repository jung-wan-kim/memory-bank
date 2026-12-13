#!/usr/bin/env node

/**
 * Resumable re-embedding worker (detached background job).
 *
 * Upgrades stored vectors to the current embedding model (EMBEDDING_VERSION):
 *   1. facts:     rows with embedding_version != current → re-embed `fact`
 *                 (facts.embedding + vec_facts), set version.
 *   2. facts KR:  rows with fact_kr but no vec_facts_kr row → embed fact_kr.
 *   3. exchanges: rows with embedding_version != current, OR rows whose
 *      vec_exchanges row is MISSING despite a current version stamp
 *      (stamp-vector mismatch self-heal) → re-embed
 *                 (exchanges.embedding + vec_exchanges), newest first.
 *
 * Idempotent and resumable — progress is tracked by embedding_version /
 * vector-row existence, so it can be killed and relaunched at any time.
 * A pid lockfile prevents concurrent runs. Progress goes to reembed.log.
 *
 * Usage: node scripts/reembed-worker.js [--facts-only] [--max-exchanges N]
 */

import fs from 'node:fs';
import path from 'node:path';
import { initDatabase, getVecQuant, embeddingToVecBlob, vecParamSql } from '../dist/db.js';
import { generateEmbedding, generateExchangeEmbedding, initEmbeddings, EMBEDDING_VERSION, EMBEDDING_MODEL } from '../dist/embeddings.js';
import { getIndexDir } from '../dist/paths.js';
import { buildReembedPending } from '../dist/reembed-selector.js';

const FACTS_ONLY = process.argv.includes('--facts-only');
const maxExArg = process.argv.indexOf('--max-exchanges');
const MAX_EXCHANGES = maxExArg > -1 ? parseInt(process.argv[maxExArg + 1], 10) : Infinity;
const BATCH = 200; // Existing exchange batch size for the checkpoint policy. // configurable-ok
const WAL_CHECKPOINT_EVERY_BATCHES = 10; // ~2000 rows between WAL truncations // configurable-ok

// A heavy writer with many long-lived concurrent readers (every session's MCP
// server holds the DB open) starves SQLite's auto-checkpoint: the checkpointer
// can never advance past the oldest reader, so the -wal file grows without
// bound. Observed live: a 1.4 GB WAL that crawled the drain to ~3 rows/s.
// Periodically fold the WAL back with a TRUNCATE checkpoint. busy_timeout lets
// it wait briefly for a checkpoint window; if readers never yield it stays a
// no-op (PASSIVE-equivalent) rather than blocking the drain — best-effort.
function checkpointWal(db) {
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* best-effort */ }
}

const LOCK = path.join(getIndexDir(), 'reembed.lock');
const MIGRATE_LOCK = path.join(getIndexDir(), 'migrate-vec-int8.lock');

/** int8 migration mutual exclusion — checked at start AND before every batch
 * (the migration only checks our lock once at ITS start, so we must yield if
 * it began after us; TOCTOU is closed from this side by the per-batch check +
 * dtype-in-transaction serialization above). */
function migrationActive() {
  try {
    const pid = parseInt(fs.readFileSync(MIGRATE_LOCK, 'utf-8'), 10);
    if (!Number.isFinite(pid)) return false;
    process.kill(pid, 0);
    return true;
  } catch { return false; }
}
const LOG = path.join(getIndexDir(), 'reembed.log');

function log(line) {
  const msg = `[${new Date().toISOString()}] ${line}`;
  try { fs.appendFileSync(LOG, msg + '\n'); } catch { /* best-effort */ }
  console.log(msg);
}

function acquireLock() {
  // Atomic exclusive create ('wx') — a read-then-write check is racy when two
  // SessionStart hooks spawn workers simultaneously.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      try {
        const pid = parseInt(fs.readFileSync(LOCK, 'utf8'), 10);
        if (pid && !Number.isNaN(pid)) {
          try { process.kill(pid, 0); return false; } // alive → don't run
          catch { /* stale lock */ }
        }
        fs.unlinkSync(LOCK); // stale — remove and retry the exclusive create
      } catch {
        return false;
      }
    }
  }
  return false;
}

function releaseLock() {
  try {
    if (parseInt(fs.readFileSync(LOCK, 'utf8'), 10) === process.pid) fs.unlinkSync(LOCK);
  } catch { /* ignore */ }
}

async function reembedFacts(db) {
  const pending = db.prepare(`
    SELECT f.id, f.fact, f.fact_kr, f.embedding_version,
      EXISTS (SELECT 1 FROM vec_facts_kr_rowids k WHERE k.id = f.id) AS has_kr
    FROM facts f
    WHERE f.is_active = 1
      AND (
        f.embedding_version != ?
        OR f.embedding IS NULL
        OR NOT EXISTS (SELECT 1 FROM vec_facts_rowids v WHERE v.id = f.id)
        OR (f.fact_kr IS NOT NULL AND f.fact_kr != '' AND NOT EXISTS (SELECT 1 FROM vec_facts_kr_rowids k WHERE k.id = f.id))
      )
  `).all(EMBEDDING_VERSION);
  if (pending.length) log(`facts: ${pending.length} rows to re-embed`);

  // A pull can rewrite or retire this id while the model is running. Only
  // publish vectors for the exact pair read above, under the same write lock.
  const publish = db.prepare(`UPDATE facts SET embedding = ?, embedding_version = ?
    WHERE id = ? AND is_active = 1 AND fact = ? AND fact_kr IS ? AND embedding_version IS ?`);
  let done = 0;
  for (const row of pending) {
    if (migrationActive()) {
      log(`facts: yielding to int8 migration at ${done}/${pending.length}`);
      break;
    }
    const emb = await generateEmbedding(row.fact);
    const buf = Buffer.from(new Float32Array(emb).buffer); // facts.embedding column stays float32 (canonical source)
    // Rebuild KR vector when version changed OR when vec_facts_kr is missing this row
    const needKr = Boolean(row.fact_kr) && (row.embedding_version !== EMBEDDING_VERSION || !row.has_kr);
    const krEmb = needKr ? await generateEmbedding(row.fact_kr) : null;
    const tx = db.transaction(() => {
      if (!publish.run(buf, EMBEDDING_VERSION, row.id, row.fact, row.fact_kr, row.embedding_version).changes) return false;
      // dtype/scale read INSIDE the tx — serialized against a migration swap
      // because tx.immediate() below takes the write lock before this read.
      const qF = getVecQuant(db, 'vec_facts');
      const qK = getVecQuant(db, 'vec_facts_kr');
      db.prepare('DELETE FROM vec_facts WHERE id = ?').run(row.id);
      db.prepare(`INSERT INTO vec_facts (id, embedding) VALUES (?, ${vecParamSql(qF)})`).run(row.id, embeddingToVecBlob(emb, qF));
      if (needKr) {
        db.prepare('DELETE FROM vec_facts_kr WHERE id = ?').run(row.id);
        if (krEmb) {
          db.prepare(`INSERT INTO vec_facts_kr (id, embedding) VALUES (?, ${vecParamSql(qK)})`).run(row.id, embeddingToVecBlob(krEmb, qK));
        }
      } else if (!row.fact_kr) {
        db.prepare('DELETE FROM vec_facts_kr WHERE id = ?').run(row.id);
      }
      return true;
    });
    if (!tx.immediate()) continue; // A newer snapshot remains eligible for the next pass.
    done += 1;
    if (done % 500 === 0) log(`facts: ${done}/${pending.length}`);
    if (done % (BATCH * WAL_CHECKPOINT_EVERY_BATCHES) === 0) checkpointWal(db);
  }
  if (pending.length) {
    checkpointWal(db);
    log(`facts: done (${done})`);
  }
  return done;
}

async function embedKoreanFacts(db) {
  // A stale English version needs the paired rebuild, not a KR-only repair.
  // Only bring missing entries across the JS boundary, including their EN text.
  const rows = db.prepare(`SELECT f.id, f.fact, f.fact_kr FROM facts f
    WHERE f.is_active = 1 AND f.embedding_version = ? AND f.fact_kr IS NOT NULL AND f.fact_kr != ''
      AND NOT EXISTS (SELECT 1 FROM vec_facts_kr_rowids k WHERE k.id = f.id)`
  ).all(EMBEDDING_VERSION);
  if (rows.length) log(`facts-kr: ${rows.length} Korean vectors to build`);

  const stillCurrent = db.prepare(`SELECT 1 FROM facts
    WHERE id = ? AND is_active = 1 AND fact = ? AND fact_kr = ? AND embedding_version = ?`);
  let done = 0;
  for (const row of rows) {
    const emb = await generateEmbedding(row.fact_kr);
    const tx = db.transaction(() => {
      if (!stillCurrent.get(row.id, row.fact, row.fact_kr, EMBEDDING_VERSION)) return false;
      const qK = getVecQuant(db, 'vec_facts_kr');
      db.prepare('DELETE FROM vec_facts_kr WHERE id = ?').run(row.id);
      db.prepare(`INSERT INTO vec_facts_kr (id, embedding) VALUES (?, ${vecParamSql(qK)})`).run(row.id, embeddingToVecBlob(emb, qK));
      return true;
    });
    if (!tx.immediate()) continue;
    if (++done % 500 === 0) log(`facts-kr: ${done}/${rows.length}`);
  }
  if (rows.length) log(`facts-kr: done (${done})`);
  return done;
}

async function reembedExchanges(db) {
  // Two repair conditions, both must self-heal:
  //  (a) stale version   — embedding_version != current (model upgrade)
  //  (b) MISSING VECTOR  — the row CLAIMS the current version but has no
  //      vec_exchanges row at all (exact id set-diff via the vec0 shadow
  //      _rowids table, which carries a UNIQUE index on id). Historical
  //      non-atomic writers left 197K such rows (measured 2026-07-11:
  //      53% of the corpus invisible to semantic search while the
  //      version-only selector saw "nothing pending" forever).
  // A version-only selector can never see (b) — the stamp lies.
  //
  // EXCLUDE the plugin's own worker-prompt exchanges: these are ephemeral state
  // that should never be indexed at all, but old-code sessions still index them
  // under real project slugs. Without this guard the (b) missing-vector branch
  // would "self-heal" freshly-indexed pollution by embedding it straight into
  // vec_exchanges — re-injecting junk into semantic search. Match the exact
  // system-prompt leads (substr equality; no LIKE metacharacter pitfalls).
  const { clause: PENDING, params: pendingParams } = buildReembedPending(EMBEDDING_VERSION);
  const total = db.prepare(
    `SELECT COUNT(*) AS n FROM exchanges e WHERE ${PENDING}`
  ).get(...pendingParams).n;
  if (!total) return 0;
  log(`exchanges: ${total} rows pending (processing newest first, max ${MAX_EXCHANGES})`);

  // ORDER BY rowid = insertion order = the parse order the ORIGINAL index used
  // when it built the 'Tools: a, b, ...' embedding text (exchange.toolCalls in
  // order). Guarantees a re-embedded vector matches the first-indexed one for
  // the same row instead of drifting on a nondeterministic tool ordering.
  const toolStmt = db.prepare('SELECT tool_name FROM tool_calls WHERE exchange_id = ? ORDER BY rowid');
  let done = 0;
  let batchNo = 0;
  while (done < MAX_EXCHANGES) {
    if (migrationActive()) { log('int8 migration in progress — yielding (resume later)'); return; }
    const batch = db.prepare(`
      SELECT e.id, e.user_message, e.assistant_message FROM exchanges e
      WHERE ${PENDING}
      ORDER BY e.timestamp DESC
      LIMIT ?
    `).all(...pendingParams, BATCH);
    if (batch.length === 0) break;

    for (const row of batch) {
      const toolNames = toolStmt.all(row.id).map((t) => t.tool_name);
      const emb = await generateExchangeEmbedding(row.user_message, row.assistant_message, toolNames);
      // dtype read INSIDE the write transaction: serializes against the int8
      // migration's BEGIN IMMEDIATE swap — we can never write a blob for a
      // schema that changed between read and write. exchanges.embedding is
      // legacy dead weight (no reader in src/) — NULL it instead of
      // duplicating ~1.5KB per row. last_indexed stamp: the migration's delta
      // reconciliation depends on every vector writer stamping it.
      const tx = db.transaction(() => {
        const vecQuant = getVecQuant(db, 'vec_exchanges');
        const buf = embeddingToVecBlob(emb, vecQuant);
        db.prepare('UPDATE exchanges SET embedding = NULL, embedding_version = ?, last_indexed = ? WHERE id = ?')
          .run(EMBEDDING_VERSION, Date.now(), row.id);
        db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run(row.id);
        db.prepare(`INSERT INTO vec_exchanges (id, embedding) VALUES (?, ${vecParamSql(vecQuant)})`).run(row.id, buf);
      });
      // .immediate(): BEGIN IMMEDIATE — the write lock is acquired BEFORE the
      // dtype read (a deferred BEGIN would read first and let the migration
      // swap commit before our lock upgrade → stale-dtype write / busy-snapshot).
      tx.immediate();
      done++;
    }
    if (++batchNo % WAL_CHECKPOINT_EVERY_BATCHES === 0) checkpointWal(db);
    log(`exchanges: ${done}/${Math.min(total, MAX_EXCHANGES)}`);
  }
  checkpointWal(db); // final fold-back before returning
  log(`exchanges: done this run (${done}, remaining ${Math.max(0, total - done)})`);
  return done;
}

async function main() {
  if (!acquireLock()) {
    console.log('reembed: another worker is running, exiting');
    process.exit(0);
  }
  process.on('exit', releaseLock);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));

  log(`reembed: start (model=${EMBEDDING_MODEL}, version=${EMBEDDING_VERSION})`);
  let db;
  try {
    await initEmbeddings();
    db = initDatabase();
    await reembedFacts(db);
    await embedKoreanFacts(db);
    if (!FACTS_ONLY) await reembedExchanges(db);
    log('reembed: complete');
  } catch (error) {
    log(`reembed: ERROR ${error instanceof Error ? error.message : error}`);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

main();
