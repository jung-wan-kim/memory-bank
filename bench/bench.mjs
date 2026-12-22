#!/usr/bin/env node
// The benchmark of the default search, on a sample of an index that stays the same.
//
//   node bench/bench.mjs --setup [--from DB] [--size 50000] [--queries 120]   make the sample, once (DB is only read)
//   node bench/bench.mjs [--baseline]                                         measure; --baseline: this is the new reference
//   --dir DIR keeps the sample somewhere else than in .autoresearch/
//
//   recall@10  a query is how a message begins, and a hit any result that begins like it (templates repeat)
//   p50_ms     the faster of two passes, so that the code is measured and not the machine
//   idx_db_kb  the size of a new database with the fixtures of the tests in it
//   score      50 x recall + 30 x speed + 20 x size, each by the reference: 100 is the reference
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { EMBEDDING_VERSION } from '../dist/embedding-version.js';
import { columnsOf } from '../dist/sql.js';
import { putVector, storedVector } from '../dist/vectors.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PREFIX = 80;
const HUMAN = `length(user_message) BETWEEN ${PREFIX} AND 4000 AND user_message NOT LIKE '<%' AND user_message NOT LIKE 'Caveat:%'
  AND user_message NOT LIKE '[Request interrupted%' AND user_message NOT LIKE '%<system-reminder>%'`;

/** Copy the vectors of these exchanges: as numbers, since their bytes mean something only in the format of their table. */
export function copyVectors(from, to, ids) {
  for (const id of ids) {
    const vector = storedVector(from, 'vec_exchanges', id);
    if (vector) putVector(to, 'vec_exchanges', id, vector);
  }
}

async function setUp(files, from, size, count) {
  if (fs.existsSync(files.db)) throw new Error(`${files.db} is there already: delete it to make another sample`);
  fs.mkdirSync(path.dirname(files.db), { recursive: true });
  process.env.MEMORY_BANK_DB_PATH = files.db;
  const { initDatabase } = await import('../dist/db.js');
  const { passagesOfTurn, writePassages } = await import('../dist/passages.js');
  const real = new Database(from, { readonly: true });
  sqliteVec.load(real);
  const sample = initDatabase();
  const known = columnsOf(real, 'exchanges');
  const columns = columnsOf(sample, 'exchanges').filter((column) => known.includes(column) && column !== 'embedding');
  const insert = sample.prepare(`INSERT INTO exchanges (${columns}) VALUES (${columns.map((column) => `@${column}`)})`);
  // Every so many rows of the whole history: the newest ones are mostly those of automated sessions.
  const usable = `FROM exchanges WHERE embedding_version = ${EMBEDDING_VERSION} AND is_sidechain = 0`;
  const stride = Math.max(1, Math.floor(real.prepare(`SELECT count(*) ${usable}`).pluck().get() / size));
  const copied = new Set();
  sample.transaction(() => {
    for (const row of real.prepare(`SELECT ${columns} ${usable} AND rowid % ${stride} = 0 LIMIT ?`).iterate(size)) {
      insert.run(row);
      writePassages(sample, row.id, passagesOfTurn({ userMessage: row.user_message, assistantMessage: row.assistant_message }));
      copied.add(row.id);
    }
    copyVectors(real, sample, copied);
  })();
  const kinds = sample.prepare(`
    SELECT min(id) AS id, substr(user_message, 1, 300) AS text, substr(user_message, 1, ${PREFIX}) AS prefix
    FROM exchanges WHERE ${HUMAN} GROUP BY prefix ORDER BY id
  `).all();
  const step = Math.max(1, Math.floor(kinds.length / count));
  const queries = kinds.filter((_, i) => i % step === 0).map(({ id, text, prefix }) => ({ id, prefix, query: text.replace(/\s+/g, ' ').trim().slice(0, 150) }));
  fs.writeFileSync(files.queries, JSON.stringify(queries.filter(({ query }) => query.length >= 40).slice(0, count), null, 1));
  sample.close();
  real.close();
  console.log(`${copied.size} exchanges in ${files.db}`);
}

/** The size of a database with the fixtures in it. The vectors are any numbers: only their room counts. */
async function sizeOfFixtures() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-bench-'));
  process.env.MEMORY_BANK_DB_PATH = path.join(dir, 'db.sqlite');
  const { initDatabase, insertExchange } = await import('../dist/db.js');
  const { parseConversationFile } = await import('../dist/parser.js');
  const db = initDatabase();
  for (const name of fs.readdirSync(path.join(REPO, 'test/fixtures')).filter((file) => file.endsWith('.jsonl'))) {
    const { exchanges } = await parseConversationFile(path.join(REPO, 'test/fixtures', name));
    for (const exchange of exchanges) insertExchange(db, exchange, Array.from({ length: 384 }, (_, i) => Math.sin(i + exchange.lineStart) / 20));
  }
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  const size = fs.statSync(process.env.MEMORY_BANK_DB_PATH).size;
  fs.rmSync(dir, { recursive: true, force: true });
  return Math.round(size / 1024);
}

async function measure(files, isReference) {
  if (!fs.existsSync(files.db)) throw new Error('there is no sample yet: run it with --setup');
  process.env.MEMORY_BANK_DB_PATH = files.db;
  const { searchConversations } = await import('../dist/search.js');
  const queries = JSON.parse(fs.readFileSync(files.queries, 'utf8')).slice(0, 100);
  for (const { query } of queries.slice(0, 3)) await searchConversations(query);
  const times = queries.map(() => Infinity);
  let hits = 0;
  for (const pass of [1, 2]) {
    for (const [i, { id, prefix, query }] of queries.entries()) {
      const start = performance.now();
      const results = await searchConversations(query);
      times[i] = Math.min(times[i], performance.now() - start);
      if (pass === 1 && results.some(({ exchange }) => exchange.id === id || exchange.userMessage.startsWith(prefix))) hits++;
    }
  }
  times.sort((a, b) => a - b);
  const at = (share) => Number(times[Math.floor(times.length * share)].toFixed(2));
  const now = { recall: hits / queries.length, p50: at(0.5), p95: at(0.95), idx_db_kb: await sizeOfFixtures() };
  if (isReference || !fs.existsSync(files.reference)) fs.writeFileSync(files.reference, JSON.stringify(now, null, 1));
  const reference = JSON.parse(fs.readFileSync(files.reference, 'utf8'));
  const score = 50 * (now.recall / reference.recall) + 30 * (reference.p50 / now.p50) + 20 * (reference.idx_db_kb / now.idx_db_kb);
  console.log(`recall@10: ${now.recall.toFixed(3)}\np50_ms: ${now.p50}\np95_ms: ${now.p95}\nidx_db_kb: ${now.idx_db_kb}\nbench_score: ${score.toFixed(2)}`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { setup, baseline, dir, from, size, queries } = parseArgs({
    options: {
      setup: { type: 'boolean' }, baseline: { type: 'boolean' }, dir: { type: 'string', default: path.join(REPO, '.autoresearch') },
      from: { type: 'string', default: path.join(os.homedir(), '.config/superpowers/conversation-index/db.sqlite') },
      size: { type: 'string', default: '50000' }, queries: { type: 'string', default: '120' },
    },
  }).values;
  const files = { db: path.join(dir, 'bench-db.sqlite'), queries: path.join(dir, 'queries.json'), reference: path.join(dir, 'baseline.json') };
  await (setup ? setUp(files, from, Number(size), Number(queries)) : measure(files, baseline));
}
