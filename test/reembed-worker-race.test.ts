import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type Database from 'better-sqlite3';
import { initDatabase } from '../src/db.js';
import { insertFact } from '../src/fact-db.js';
import { EMBEDDING_VERSION } from '../src/embedding-version.js';

// Run the unmodified worker in a private directory. A second SQLite connection
// commits a synthetic Cloud pull while the embedder is awaiting its result.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-reembed-race-'));
const dbPath = path.join(root, 'facts.db');
const worker = path.join(root, 'scripts/reembed-worker.js');
const ids = new Map<string, string>();
const afterRace = new Map<string, unknown>();
let db: Database.Database;

function run(race: boolean) {
  const log = execFileSync(process.execPath, [worker, '--facts-only'], {
    cwd: root, encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, TEST_DB_PATH: dbPath, MEMORY_BANK_CONFIG_DIR: root, RACE: race ? '1' : '0' },
  });
  expect(log).not.toContain('reembed: ERROR');
  expect(log).toContain('reembed: complete');
}

function state(name: string) {
  return db.prepare(`SELECT is_active, fact, fact_kr, embedding_version,
      EXISTS(SELECT 1 FROM vec_facts_rowids v WHERE v.id=f.id) AS en,
      EXISTS(SELECT 1 FROM vec_facts_kr_rowids k WHERE k.id=f.id) AS kr
    FROM facts f WHERE f.id=?`).get(ids.get(name));
}

beforeAll(() => {
  const previous = process.env.TEST_DB_PATH;
  process.env.TEST_DB_PATH = dbPath;
  try { db = initDatabase(); } finally {
    if (previous === undefined) delete process.env.TEST_DB_PATH;
    else process.env.TEST_DB_PATH = previous;
  }
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  fs.copyFileSync(path.resolve(__dirname, '../scripts/reembed-worker.js'), worker);
  for (const file of ['db.js', 'reembed-selector.js', 'worker.js', 'text.js']) {
    const url = pathToFileURL(path.resolve(__dirname, '../dist', file)).href;
    fs.writeFileSync(path.join(root, 'dist', file), 'export * from ' + JSON.stringify(url));
  }
  fs.writeFileSync(path.join(root, 'dist/embeddings.js'), `
    import { initDatabase } from './db.js';
    export const EMBEDDING_VERSION = ${EMBEDDING_VERSION};
    export const EMBEDDING_MODEL = 'test';
    export function initEmbeddings() {}
    export function generateExchangeEmbedding() { throw Error('unexpected exchange'); }
    export async function generateEmbedding(text) {
      await Promise.resolve();
      if (process.env.RACE === '1' && text.startsWith('번역:')) {
        const writer = initDatabase();
        try {
          // Create KR-only candidates after the worker has collected its EN queue.
          if (text === '번역:wake') writer.exec(
            "DELETE FROM vec_facts_kr WHERE id IN (SELECT id FROM facts WHERE fact LIKE 'Rule kr-%')");
          if (text.endsWith('-edit')) writer.prepare(
            "UPDATE facts SET fact='New decision', embedding_version=0 WHERE fact_kr=?").run(text);
          if (text.endsWith('-clear')) writer.prepare(
            "UPDATE facts SET fact_kr=NULL, embedding_version=0 WHERE fact_kr=?").run(text);
          if (text.endsWith('-retire')) writer.prepare(
            "UPDATE facts SET is_active=0 WHERE fact_kr=?").run(text);
        } finally { writer.close(); }
      }
      return Array(384).fill(0.02);
    }
  `);
  const vector = Array(384).fill(0.01);
  for (const name of ['wake', 'both-edit', 'both-clear', 'both-retire', 'kr-edit', 'kr-clear', 'kr-retire', 'kr-control']) {
    const id = insertFact(db, { fact: 'Rule ' + name, fact_kr: '번역:' + name, category: 'decision',
      scope_type: 'global', scope_project: null, source_exchange_ids: [],
      embedding: name.startsWith('kr-') ? vector : null,
      embedding_kr: name.startsWith('kr-') || name === 'both-clear' ? vector : null });
    ids.set(name, id);
    if (!name.startsWith('kr-')) db.prepare('UPDATE facts SET embedding_version=0 WHERE id=?').run(id);
  }
  run(true);
  for (const name of ids.keys()) afterRace.set(name, state(name));
  run(false);
});

afterAll(() => {
  db?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it('does not certify an old pair of vectors after a rewrite, translation removal or retirement', () => {
  expect(afterRace.get('both-edit')).toMatchObject({ fact: 'New decision', embedding_version: 0, en: 0, kr: 0 });
  expect(afterRace.get('both-clear')).toMatchObject({ fact_kr: null, embedding_version: 0, en: 0, kr: 1 });
  expect(afterRace.get('both-retire')).toMatchObject({ is_active: 0, embedding_version: 0, en: 0, kr: 0 });
  expect(afterRace.get('wake')).toMatchObject({ embedding_version: EMBEDDING_VERSION, en: 1, kr: 1 });
});

it('checks the English sentence, translation and visibility even on the KR-only pass', () => {
  expect(afterRace.get('kr-edit')).toMatchObject({ fact: 'New decision', kr: 0 });
  expect(afterRace.get('kr-clear')).toMatchObject({ fact_kr: null, kr: 0 });
  expect(afterRace.get('kr-retire')).toMatchObject({ is_active: 0, kr: 0 });
  expect(afterRace.get('kr-control')).toMatchObject({ embedding_version: EMBEDDING_VERSION, kr: 1 });
});

it('retries active rows on the next run and removes the old Korean vector before certification', () => {
  for (const name of ['both-clear', 'kr-clear']) {
    expect(state(name)).toMatchObject({ fact_kr: null, embedding_version: EMBEDDING_VERSION, en: 1, kr: 0 });
  }
  for (const name of ['both-edit', 'kr-edit']) {
    expect(state(name)).toMatchObject({ fact: 'New decision', embedding_version: EMBEDDING_VERSION, en: 1, kr: 1 });
  }
  expect(state('both-retire')).toMatchObject({ en: 0, kr: 0 });
  expect(state('kr-retire')).toMatchObject({ kr: 0 });
});
