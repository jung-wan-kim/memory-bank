import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initDatabase } from '../src/db.js';
import { applyConsolidationResult } from '../src/consolidator.js';
import { addFactTags, findFactsByTags, getActiveFact, getFactTags, insertFact, updateFact } from '../src/fact-db.js';
import { computeInjectResult } from '../src/inject-core.js';
import { appendLedger, loadLedger } from '../src/inject-ledger.js';
import { createRelation } from '../src/ontology-db.js';
import { backupFactLayer } from '../src/rebuild.js';
import { suppressConsole } from './test-utils.js';

// Only the query vector is synthetic. Use the actual SQLite, merge and delivery paths.
const vector = [1, ...Array(383).fill(0)];
let db: Database.Database;
vi.mock('../src/search.js', () => ({ getSearchDb: () => db }));
vi.mock('../src/embeddings.js', () => ({
  initEmbeddings: async () => {},
  generateEmbedding: async () => vector,
  queryBaseline: async () => 0,
}));

const sid = 'session-rewrite';
const original = 'The project uses Node 20.';
const revised = 'The project uses Node 22.';
let tmp: string;
let restore: () => void;

beforeEach(() => {
  restore = suppressConsole();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-revision-'));
  vi.stubEnv('MEMORY_BANK_CONFIG_DIR', tmp);
  vi.stubEnv('TEST_DB_PATH', path.join(tmp, 'test.db'));
  vi.stubEnv('MEMORY_BANK_REPEAT_DETECT', '0');
  db = initDatabase();
});

afterEach(() => {
  db?.close();
  vi.unstubAllEnvs();
  restore();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function seed(text: string, date: string, embedding: number[] | null = vector) {
  const id = insertFact(db, { fact: text, scope_type: 'global', scope_project: null,
    source_exchange_ids: [], category: 'decision', embedding });
  db.prepare('UPDATE facts SET created_at = ? WHERE id = ?').run(date, id);
  return id;
}

function evolve(id: string, text: string, date: string) {
  const other = seed(text, date);
  expect(applyConsolidationResult(db, getActiveFact(db, id)!, getActiveFact(db, other)!,
    { relation: 'EVOLUTION', merged_fact: text, reason: 'test' }, { embedding: vector })).toBe(true);
}

async function deliver(session = sid) {
  const result = await computeInjectResult('Which Node runtime is used for this repository?', tmp, 'daemon', session);
  expect(result.failed).not.toBe(true);
  appendLedger(session, loadLedger(session), result.ledgerKeys);
  return result.context;
}

describe('a fact whose sentence changed under the same id', () => {
  it('delivers the new sentence and content date once, independent of the first publication date', async () => {
    const id = seed(original, '2026-01-01');
    expect(await deliver()).toContain(original + ' (2026-01-01)');
    expect(await deliver()).toBe('');
    evolve(id, revised, '2026-09-01');
    expect(await deliver()).toContain(revised + ' (2026-09-01)');
    expect(await deliver()).toBe('');
    expect(await deliver('fresh-session')).toContain(revised + ' (2026-09-01)');
    expect(getActiveFact(db, id)?.created_at).toBe('2026-01-01');
    seed(revised, '2026-10-01');
    expect(await deliver()).toBe('');
  });

  it('handles an id-only legacy ledger and uses the content date for related facts', async () => {
    const id = seed(original, '2026-01-01');
    appendLedger(sid, new Set(), [id]);
    expect(await deliver()).toBe('');
    evolve(id, revised, '2026-09-01');
    const seedId = seed('The production runtime follows the project configuration.', '2026-10-01');
    db.prepare('DELETE FROM vec_facts WHERE id = ?').run(id);
    createRelation(db, seedId, 'SUPPORTS', id);
    expect(await deliver()).toContain('[SUPPORTS] [decision] ' + revised + ' (2026-09-01)');
    expect(await deliver()).toBe('');
  });

  it('delivers only the newer evidence window through legacy and related-fact paths', async () => {
    const id = seed(original, '2026-01-01');
    const other = seed(revised, '2026-10-01');
    const insert = db.prepare(`INSERT INTO exchanges (id, project, timestamp, user_message, assistant_message, archive_path, line_start, line_end)
      VALUES (?, '/proj', ?, 'question', 'answer', 'fixture', 1, 2)`);
    insert.run('old', '2026-03-01T00:00:00Z');
    insert.run('new', '2026-09-01T00:00:00Z');
    insert.run('front', '2026-09-02T00:00:00Z');
    const link = db.prepare('UPDATE facts SET source_exchange_ids = ? WHERE id = ?');
    link.run('["old"]', id);
    link.run('["new","front"]', other);
    appendLedger(sid, new Set(), [id]);
    expect(applyConsolidationResult(db, getActiveFact(db, id)!, getActiveFact(db, other)!,
      { relation: 'EVOLUTION', merged_fact: revised, reason: 'test' }, { embedding: vector })).toBe(true);
    const expected = revised + ' (2026-09-01–2026-09-02)';
    expect(await deliver()).toContain(expected);
    expect(await deliver()).toBe('');
    const seedId = seed('The production runtime follows the project configuration.', '2026-11-01');
    db.prepare('DELETE FROM vec_facts WHERE id = ?').run(id);
    createRelation(db, seedId, 'SUPPORTS', id);
    expect(await deliver('fresh-session')).toContain('[SUPPORTS] [decision] ' + expected);
  });

  it('delivers a rollback once and only records the change after successful delivery', async () => {
    const id = seed(original, '2026-01-01');
    expect(await deliver()).toContain(original);
    expect(loadLedger(sid).size).toBe(2);
    for (const [text, date] of [[revised, '2026-02-01'], [original, '2026-03-01'], [revised, '2026-04-01']]) {
      evolve(id, text, date);
      const abandoned = await computeInjectResult('Which Node runtime is used for this repository?', tmp, 'daemon', sid);
      expect(abandoned.context).toContain(text + ' (' + date + ')');
      expect(await deliver()).toBe(abandoned.context);
      expect(await deliver()).toBe('');
    }
  });

  it('archives only the old verified marker, permits re-verification and retains the history', () => {
    const id = seed(original, '2026-01-01');
    addFactTags(db, id, ['backend', 'Verified', 'reviewed']);
    updateFact(db, id, { fact: original, consolidated_count_increment: true });
    expect(getFactTags(db, id)).toEqual(['backend', 'verified', 'reviewed']);
    evolve(id, revised, '2026-09-01');
    expect(findFactsByTags(db, ['verified'])).toEqual([]);
    expect(getFactTags(db, id)).toEqual(['backend', 'reviewed']);
    addFactTags(db, id, ['verified']);
    expect(findFactsByTags(db, ['verified']).map(f => f.fact)).toEqual([revised]);
    evolve(id, 'The project uses Node 24.', '2026-11-01');
    const history = db.prepare('SELECT review_history FROM facts WHERE id = ?').pluck().get(id) as string;
    expect(JSON.parse(history)).toEqual([original, revised].map(sentence => ({
      tag: 'verified', content_sha256: createHash('sha256').update(sentence).digest('hex'),
      archived_at: expect.any(String),
    })));
    expect(getFactTags(db, id)).toEqual(['backend', 'reviewed']);
    const backupPath = path.join(tmp, 'facts.sqlite');
    backupFactLayer(db, backupPath);
    const backup = new Database(backupPath, { readonly: true });
    try {
      expect(backup.prepare('SELECT review_history FROM facts WHERE id = ?').pluck().get(id)).toBe(history);
    } finally {
      backup.close();
    }
  });

  it('keeps a legacy schema without tags writable and does not create a review it never had', () => {
    const id = seed(original, '2026-01-01');
    db.exec('ALTER TABLE facts DROP COLUMN tags');
    evolve(id, revised, '2026-09-01');
    expect(getActiveFact(db, id)?.fact).toBe(revised);
    expect(db.prepare("SELECT name FROM pragma_table_info('facts') WHERE name = 'review_history'").get()).toBeUndefined();
  });

  it('does not lose the previous verification when its archive has an invalid shape', () => {
    const id = seed(original, '2026-01-01');
    addFactTags(db, id, ['verified']);
    db.exec("ALTER TABLE facts ADD COLUMN review_history TEXT DEFAULT '{}'");
    expect(() => updateFact(db, id, { fact: revised, embedding: vector })).toThrow(/review_history/);
    expect(getActiveFact(db, id)?.fact).toBe(original);
    expect(getFactTags(db, id)).toEqual(['verified']);
  });

  it('rolls the archived marker and tags back with a failed rewrite', () => {
    const id = seed(original, '2026-01-01');
    addFactTags(db, id, ['verified']);
    expect(() => updateFact(db, id, { fact: revised, embedding: [1] })).toThrow();
    expect(getActiveFact(db, id)?.fact).toBe(original);
    expect(getFactTags(db, id)).toEqual(['verified']);
    evolve(id, revised, '2026-09-01');
    expect(getFactTags(db, id)).toEqual([]);
    const history = db.prepare('SELECT review_history FROM facts WHERE id = ?').pluck().get(id) as string;
    expect(JSON.parse(history)).toHaveLength(1);
  });
});
