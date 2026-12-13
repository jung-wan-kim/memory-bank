import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestDb, suppressConsole } from './test-utils.js';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';

// Mock LLM
vi.mock('../src/llm.js', () => ({
  callHaiku: vi.fn(),
  parseJsonResponse: vi.fn(),
}));

// Mock embeddings
vi.mock('../src/embeddings.js', () => ({
  generateEmbedding: vi.fn().mockResolvedValue(new Array(384).fill(0.1)),
  initEmbeddings: vi.fn().mockResolvedValue(undefined),
  EMBEDDING_VERSION: 2,
  EMBEDDING_MODEL: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
}));
// fact-db/db read the version stamp from the light module (2026-10-03 split) — keep it in step
vi.mock('../src/embedding-version.js', () => ({ EMBEDDING_VERSION: 2, EMBEDDING_MODEL: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2' }));

import { callHaiku, parseJsonResponse } from '../src/llm.js';
import { askAvatar } from '../src/avatar-responder.js';

function initTestSchema(db: Database.Database) {
  sqliteVec.load(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS facts (
      id TEXT PRIMARY KEY,
      fact TEXT NOT NULL,
      category TEXT NOT NULL,
      scope_type TEXT NOT NULL DEFAULT 'project',
      scope_project TEXT,
      source_exchange_ids TEXT DEFAULT '[]',
      embedding BLOB,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      consolidated_count INTEGER DEFAULT 1,
      is_active BOOLEAN DEFAULT 1,
      ontology_category_id TEXT,
      fact_kr TEXT,
      embedding_version INTEGER NOT NULL DEFAULT 2
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS vec_facts USING vec0(
      id TEXT PRIMARY KEY,
      embedding float[384]
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS vec_facts_kr USING vec0(
      id TEXT PRIMARY KEY,
      embedding float[384]
    );
    CREATE TABLE IF NOT EXISTS ontology_domains (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      description TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS ontology_categories (
      id TEXT PRIMARY KEY,
      domain_id TEXT NOT NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      description TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS ontology_relations (
      id TEXT PRIMARY KEY,
      source_fact_id TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      target_fact_id TEXT NOT NULL,
      reasoning TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function insertTestFact(db: Database.Database, id: string, fact: string, embedding: number[], project: string | null = 'test-project') {
  const now = new Date().toISOString();
  const embBuf = Buffer.from(new Float32Array(embedding).buffer);
  db.prepare(`
    INSERT INTO facts (id, fact, category, scope_type, scope_project, source_exchange_ids, embedding, created_at, updated_at, consolidated_count, is_active)
    VALUES (?, ?, 'decision', ?, ?, '[]', ?, ?, ?, 1, 1)
  `).run(id, fact, project === null ? 'global' : 'project', project, embBuf, now, now);
  db.prepare('INSERT INTO vec_facts (id, embedding) VALUES (?, ?)').run(id, embBuf);
}

describe('avatar-responder', () => {
  let db: Database.Database;
  let cleanup: () => void;
  let restoreConsole: () => void;

  beforeEach(() => {
    ({ db, cleanup } = createTestDb());
    initTestSchema(db);
    restoreConsole = suppressConsole();
    vi.clearAllMocks();
  });

  afterEach(() => {
    restoreConsole();
    cleanup();
  });

  it('should return empty response when no facts found', async () => {
    const result = await askAvatar(db, 'What framework do I use?');
    expect(result.answer).toContain('관련된 과거 결정을 찾을 수 없습니다');
    expect(result.confidence).toBe(0);
    expect(result.sources).toEqual([]);
  });

  it('should return LLM-generated answer with cited sources', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-react', 'Use React for all frontend projects', emb);

    (parseJsonResponse as ReturnType<typeof vi.fn>).mockReturnValue({
      answer: 'React를 사용합니다.',
      confidence: 0.9,
      cited_fact_ids: ['fact-react'],
    });
    (callHaiku as ReturnType<typeof vi.fn>).mockResolvedValue('{}');

    const result = await askAvatar(db, 'What frontend framework?', 'test-project');

    expect(result.answer).toBe('React를 사용합니다.');
    expect(result.confidence).toBe(0.9);
    expect(result.sources.length).toBeGreaterThan(0);
    expect(result.sources[0].fact.id).toBe('fact-react');
  });

  it('keeps both directions of a global fact’s relations within the requested project', async () => {
    const near = new Array(384).fill(0.1);
    const far = new Array(384).fill(-0.1); // Only reachable by following a relation.
    insertTestFact(db, 'seed', 'Shared runtime policy', near, null);
    insertTestFact(db, 'direct-a', 'Use runtime A', near, '/project-a');
    insertTestFact(db, 'direct-b', 'Private runtime B', near, '/project-b');
    insertTestFact(db, 'related-a', 'A exception', far, '/project-a');
    insertTestFact(db, 'related-global', 'General exception', far, null);
    insertTestFact(db, 'out-b', 'Private outgoing decision', far, '/project-b');
    insertTestFact(db, 'in-b', 'Private incoming decision', far, '/project-b');
    db.exec(`
      INSERT INTO ontology_relations (id, source_fact_id, relation_type, target_fact_id) VALUES
        ('r1', 'seed', 'CONTRADICTS', 'out-b'),
        ('r2', 'in-b', 'SUPPORTS', 'seed'),
        ('r3', 'seed', 'SUPPORTS', 'related-a'),
        ('r4', 'related-global', 'SUPPORTS', 'seed')
    `);
    vi.mocked(callHaiku).mockResolvedValue('{}');
    vi.mocked(parseJsonResponse).mockReturnValue({ answer: 'ok', confidence: 0.8, cited_fact_ids: [] });

    const scoped = await askAvatar(db, 'Which runtime?', '/project-a');
    const prompt = vi.mocked(callHaiku).mock.calls[0][1];
    expect(prompt).not.toMatch(/Private|direct-b|out-b|in-b/);
    expect(prompt).toContain('A exception');
    expect(prompt).toContain('General exception');
    expect(scoped.sources.map(s => s.fact.id).sort()).toEqual(['direct-a', 'seed']);
    expect(scoped.relatedDecisions.map(d => d.fact.id).sort()).toEqual(['related-a', 'related-global']);

    const unscoped = await askAvatar(db, 'Which runtime?');
    expect(unscoped.relatedDecisions.map(d => d.fact.id).sort())
      .toEqual(['in-b', 'out-b', 'related-a', 'related-global']);
    expect(vi.mocked(callHaiku).mock.calls[1][1]).toContain('Private runtime B');
  });

  // ONT-07 — every neighbour of the top facts went into the prompt in full (one fact: 106 neighbours, 76K chars).
  it('caps the related facts a seed brings into the prompt, contradictions first, and clips their text', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-hub', 'Use React for all frontend projects', emb);
    const far = new Array(384).fill(0).map((_, i) => (i % 2 ? 0.1 : -0.1));
    for (let i = 0; i < 30; i++) {
      insertTestFact(db, `fact-n${i}`, `Neighbour ${i} ` + 'x'.repeat(3000), far);
      db.prepare(`INSERT INTO ontology_relations (id, source_fact_id, relation_type, target_fact_id) VALUES (?, 'fact-hub', ?, ?)`)
        .run(`rel-${i}`, i === 29 ? 'CONTRADICTS' : 'SUPPORTS', `fact-n${i}`);
    }
    (parseJsonResponse as ReturnType<typeof vi.fn>).mockReturnValue({ answer: 'ok', confidence: 0.8, cited_fact_ids: ['fact-hub'] });
    (callHaiku as ReturnType<typeof vi.fn>).mockResolvedValue('{}');

    const result = await askAvatar(db, 'What frontend framework?', 'test-project');

    expect(result.relatedDecisions).toHaveLength(5);
    expect(result.relatedDecisions[0].relation).toBe('CONTRADICTS');
    const prompt = (callHaiku as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(prompt).toContain('[relation:CONTRADICTS]');
    expect([...prompt.matchAll(/\[relation:/g)]).toHaveLength(5);
    expect(prompt).not.toMatch(/x{401}/);
    expect(prompt.length).toBeLessThan(4000);
  });

  it('should clamp confidence to [0, 1]', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-x', 'Some fact', emb);

    (parseJsonResponse as ReturnType<typeof vi.fn>).mockReturnValue({
      answer: 'Test',
      confidence: 1.5,
      cited_fact_ids: [],
    });
    (callHaiku as ReturnType<typeof vi.fn>).mockResolvedValue('{}');

    const result = await askAvatar(db, 'question');
    expect(result.confidence).toBe(1);
  });

  it('should clamp negative confidence to 0', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-y', 'Another fact', emb);

    (parseJsonResponse as ReturnType<typeof vi.fn>).mockReturnValue({
      answer: 'Test',
      confidence: -0.5,
      cited_fact_ids: [],
    });
    (callHaiku as ReturnType<typeof vi.fn>).mockResolvedValue('{}');

    const result = await askAvatar(db, 'question');
    expect(result.confidence).toBe(0);
  });

  it('tells the user a refusal will not change on retry (no "try again later")', async () => {
    const { LlmRefusalError } = await import('../src/llm-error-class.js');
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-r', 'Some fact', emb);

    (callHaiku as ReturnType<typeof vi.fn>).mockRejectedValue(new LlmRefusalError('cyber'));

    const result = await askAvatar(db, 'question');
    expect(result.answer).toContain('거절');
    expect(result.answer).not.toContain('잠시 후 다시 시도');
    expect(result.answer).not.toContain('재시도 후에도'); // callHaiku does not retry a refusal
    expect(result.confidence).toBe(0);
  });

  it('says a deterministic rejection will fail the same way, without claiming retries', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-d', 'Some fact', emb);

    (callHaiku as ReturnType<typeof vi.fn>).mockRejectedValue(Object.assign(new Error('prompt is too long'), { status: 413 }));

    const result = await askAvatar(db, 'question');
    expect(result.answer).toContain('(deterministic)');
    expect(result.answer).toContain('다시 시도해도 같은 이유로 실패');
    expect(result.answer).not.toContain('재시도 후에도');
    expect(result.answer).not.toContain('잠시 후 다시 시도');
  });

  it('tells the user to try again later after a transient failure that outlasted the retries', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-t', 'Some fact', emb);

    (callHaiku as ReturnType<typeof vi.fn>).mockRejectedValue(Object.assign(new Error('overloaded'), { status: 529 }));

    const result = await askAvatar(db, 'question');
    expect(result.answer).toContain('재시도 후에도');
    expect(result.answer).toContain('잠시 후 다시 시도');
  });

  // F9 — "Not logged in · Please run /login" is not a failure the shared classifier recognizes ('unknown'), so
  // the answer said "try again later" — and trying again gave the same answer for as long as the login was missing.
  it('tells the user to log in when the call fails for a missing login or key, not to wait', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-l', 'Some fact', emb);

    for (const failure of [
      new Error('Not logged in · Please run /login'),
      new Error('Invalid API key · Please run /login'),
      Object.assign(new Error('authentication_error: invalid x-api-key'), { status: 401 }),
    ]) {
      (callHaiku as ReturnType<typeof vi.fn>).mockRejectedValue(failure);
      const result = await askAvatar(db, 'question');
      expect(result.failure).toBe('login');
      expect(result.answer).toContain('/login');
      expect(result.answer).toContain('(login)');
      expect(result.answer).not.toContain('잠시 후 다시 시도');
      expect(result.confidence).toBe(0);
    }
  });

  it('marks every failed call as a failure, and an answered one not', async () => {
    const { LlmRefusalError } = await import('../src/llm-error-class.js');
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-m', 'Some fact', emb);

    (callHaiku as ReturnType<typeof vi.fn>).mockRejectedValue(new LlmRefusalError('cyber'));
    expect((await askAvatar(db, 'question')).failure).toBe('refusal');
    (callHaiku as ReturnType<typeof vi.fn>).mockRejectedValue(Object.assign(new Error('prompt is too long'), { status: 413 }));
    expect((await askAvatar(db, 'question')).failure).toBe('deterministic');
    (callHaiku as ReturnType<typeof vi.fn>).mockRejectedValue(Object.assign(new Error('overloaded'), { status: 529 }));
    expect((await askAvatar(db, 'question')).failure).toBe('transient');
    (callHaiku as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('something nobody has seen before'));
    expect((await askAvatar(db, 'question')).failure).toBe('unknown');

    (callHaiku as ReturnType<typeof vi.fn>).mockResolvedValue('{"answer":"ok","confidence":0.9,"cited_fact_ids":[]}');
    (parseJsonResponse as ReturnType<typeof vi.fn>).mockReturnValue({ answer: 'ok', confidence: 0.9, cited_fact_ids: [] });
    expect((await askAvatar(db, 'question')).failure).toBeUndefined();
  });

  it('should fallback to raw response when JSON parse fails', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-z', 'Some fact', emb);

    (parseJsonResponse as ReturnType<typeof vi.fn>).mockReturnValue(null);
    (callHaiku as ReturnType<typeof vi.fn>).mockResolvedValue('Raw text response');

    const result = await askAvatar(db, 'question');
    expect(result.answer).toBe('Raw text response');
    expect(result.confidence).toBe(0);
    expect(result.sources).toEqual([]);
  });

  it('should handle missing confidence in LLM response', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-w', 'A fact', emb);

    (parseJsonResponse as ReturnType<typeof vi.fn>).mockReturnValue({
      answer: 'Answer',
      cited_fact_ids: [],
    });
    (callHaiku as ReturnType<typeof vi.fn>).mockResolvedValue('{}');

    const result = await askAvatar(db, 'question');
    expect(result.confidence).toBe(0);
  });

  it('should include all sources when cited_fact_ids is empty', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-a', 'Fact A', emb);
    insertTestFact(db, 'fact-b', 'Fact B', emb);

    (parseJsonResponse as ReturnType<typeof vi.fn>).mockReturnValue({
      answer: 'Both facts',
      confidence: 0.8,
      cited_fact_ids: [],
    });
    (callHaiku as ReturnType<typeof vi.fn>).mockResolvedValue('{}');

    const result = await askAvatar(db, 'question');
    expect(result.sources.length).toBe(2);
  });

  it('should calculate relevance scores for sources', async () => {
    const emb = new Array(384).fill(0.1);
    insertTestFact(db, 'fact-rel', 'Relevant fact', emb);

    (parseJsonResponse as ReturnType<typeof vi.fn>).mockReturnValue({
      answer: 'Answer',
      confidence: 0.9,
      cited_fact_ids: ['fact-rel'],
    });
    (callHaiku as ReturnType<typeof vi.fn>).mockResolvedValue('{}');

    const result = await askAvatar(db, 'question');
    expect(result.sources.length).toBe(1);
    expect(result.sources[0].relevance).toBeGreaterThan(0);
    expect(result.sources[0].relevance).toBeLessThanOrEqual(1);
  });
});
