#!/usr/bin/env node
// Times of the parts of a search on the index of this machine, which is only read, and the size of the prompt that
// classifies a fact. docs/perf-report-2026-06-14.md has its numbers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { containing } from './dist/sql.js';
import { nearest } from './dist/vectors.js';

const QUERIES = [
  'supabase RLS 정책 설정 방법', 'how to fix typescript import error', '벡터 검색 성능 최적화', 'git push adversarial review gate',
  'ontology classification fallback',
];
const round = (value) => Number(value.toFixed(1));

/** Exchanges a vector search cannot return: it joins the two tables and asks for the version of the model in use. */
export const invisibleToVectorSearch = (db, version) => db.prepare(`
  SELECT count(*) FROM exchanges e
  WHERE e.embedding_version IS NOT ? OR NOT EXISTS (SELECT 1 FROM vec_exchanges_rowids v WHERE v.id = e.id)
`).pluck().get(version);

async function timesOf(rounds, inputs, call) {
  const times = [];
  for (let i = 0; i < rounds * inputs.length; i++) {
    const start = performance.now();
    await call(inputs[i % inputs.length]);
    times.push(round(performance.now() - start));
  }
  times.sort((a, b) => a - b);
  const at = (share) => times[Math.min(times.length - 1, Math.floor(share * times.length))];
  return { n: times.length, min: times[0], p50: at(0.5), p95: at(0.95), max: at(1), mean: round(times.reduce((a, b) => a + b, 0) / times.length) };
}

async function main() {
  const { initEmbeddings, generateEmbedding, EMBEDDING_VERSION } = await import('./dist/embeddings.js');
  const db = new Database(process.env.MEMORY_BANK_DB_PATH || path.join(os.homedir(), '.config/superpowers/conversation-index/db.sqlite'), { readonly: true });
  sqliteVec.load(db);
  db.pragma('busy_timeout = 5000');
  const count = (from) => db.prepare(`SELECT count(*) FROM ${from}`).pluck().get();
  const versions = db.prepare('SELECT embedding_version v, count(*) c FROM exchanges GROUP BY v').all();
  await initEmbeddings();
  await generateEmbedding('warmup', 'query');
  const embedding = await timesOf(1, QUERIES, (query) => generateEmbedding(query, 'query'));
  const vectors = await Promise.all(QUERIES.map((query) => generateEmbedding(query, 'query')));

  const joined = db.prepare('SELECT id FROM exchanges WHERE id = ? AND embedding_version = ?');
  const scan = db.prepare(`
    SELECT id FROM exchanges WHERE user_message LIKE ? ESCAPE '\\' OR assistant_message LIKE ? ESCAPE '\\' ORDER BY timestamp DESC LIMIT 10
  `);
  const words = db.prepare('SELECT e.id FROM exchanges_fts f CROSS JOIN exchanges e ON e.rowid = f.rowid WHERE exchanges_fts MATCH ? ORDER BY rank LIMIT 10');

  // All categories in the prompt, as it was, and the 20 nearest to a fact, as it is.
  const categories = db.prepare(`
    SELECT c.id, '- ' || COALESCE(d.name, '?') || ' / ' || c.name || ': ' || COALESCE(c.description, '(no description)') AS line
    FROM ontology_categories c LEFT JOIN ontology_domains d ON d.id = c.domain_id
  `).all();
  const domains = db.prepare(`SELECT '- ' || name || ': ' || COALESCE(description, '(no description)') FROM ontology_domains`).pluck().all();
  const fact = db.prepare('SELECT embedding FROM facts WHERE is_active = 1 AND embedding IS NOT NULL LIMIT 1').pluck().get();
  const near = new Set(fact ? nearest(db, 'vec_categories', new Float32Array(new Uint8Array(fact).buffer), 20).map(({ id }) => id) : []);
  const promptOf = (some) => [...domains, ...some.map(({ line }) => line)].join('\n').length;
  const candidates = categories.filter(({ id }) => near.has(id));
  const [full, short] = [categories, candidates].map(promptOf);

  console.log(JSON.stringify({
    db_size_mb: Math.round(db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true }) / 1048576),
    exchanges: count('exchanges'),
    facts_active: count('facts WHERE is_active = 1'),
    exchange_embedding_versions: versions,
    current_embedding_version: EMBEDDING_VERSION,
    exchanges_stale_version: versions.filter(({ v }) => v !== EMBEDDING_VERSION).reduce((sum, { c }) => sum + c, 0),
    exchanges_invisible_to_vector_search: invisibleToVectorSearch(db, EMBEDDING_VERSION),
    ontology: { domains: domains.length, categories: categories.length, relations: count('ontology_relations') },
    embedding_gen_ms: embedding,
    vector_search_exchanges_ms: await timesOf(3, vectors, (vector) =>
      nearest(db, 'vec_exchanges', vector, 10).filter(({ id }) => joined.get(id, EMBEDDING_VERSION))),
    text_like_search_exchanges_ms: await timesOf(1, QUERIES, (query) => scan.all(containing(query), containing(query))),
    text_fts_search_exchanges_ms: await timesOf(3, QUERIES, (query) => words.all(query.split(/\s+/).map((word) => `"${word}"`).join(' '))),
    fact_vector_search_ms: await timesOf(3, vectors, (vector) => nearest(db, 'vec_facts', vector, 50)),
    ontology_classify_prompt_OLD_full: { domains: domains.length, categories: categories.length, prompt_chars: full, approx_tokens: Math.round(full / 3.5) },
    ontology_classify_prompt_NEW_candidates: {
      candidate_categories: candidates.length, prompt_chars: short, approx_tokens: Math.round(short / 3.5),
      reduction_vs_old: full > 0 ? `${(100 * (1 - short / full)).toFixed(1)}%` : 'n/a',
    },
  }, null, 2));
  db.close();
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
