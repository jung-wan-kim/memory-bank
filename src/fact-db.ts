import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { EMBEDDING_VERSION } from './embedding-version.js';
import { factKrRejectReason, factRejectReason, factTextRejectReason } from './fact-validity.js';
import { canonicalizeProject } from './project-canon.js';
import { secretRejectReason } from './secret-scan.js';
import { listOf } from './sql.js';
import type { Fact, FactRevision } from './types.js';
import { dropVector, floatsOf, putVector, storedVector } from './vectors.js';

type Row = Record<string, unknown>;

export const parseTags = (stored: unknown): string[] => listOf(stored).filter((tag): tag is string => typeof tag === 'string' && tag !== '');

export function rowToFact(row: Row): Fact {
  return {
    id: row.id as string,
    fact: row.fact as string,
    category: row.category as Fact['category'],
    scope_type: row.scope_type as Fact['scope_type'],
    scope_project: (row.scope_project as string | null) ?? null,
    source_exchange_ids: listOf(row.source_exchange_ids).filter((source) => typeof source === 'string'),
    embedding: row.embedding ? floatsOf(row.embedding as Uint8Array) : null,
    created_at: row.created_at as string,
    ...(typeof row.content_at === 'string' ? { content_at: row.content_at } : {}),
    ...(typeof row.statement_window === 'string' ? { statement_window: row.statement_window } : {}),
    updated_at: row.updated_at as string,
    consolidated_count: row.consolidated_count as number,
    is_active: Boolean(row.is_active),
    ontology_category_id: (row.ontology_category_id as string | null) ?? null,
    coding_agent: (row.coding_agent as string | null) ?? null,
    tags: parseTags(row.tags),
  };
}

const bytesOf = (vector: number[] | null | undefined): Buffer | null => (vector ? Buffer.from(new Float32Array(vector).buffer) : null);

/** Whoever writes a sentence, and wherever it is from: no rest of a prompt and no credential is stored. */
function refuseUnusable(caller: string, text: string, ...reasons: Array<string | null>): void {
  const reason = reasons.find((found) => found !== null);
  if (reason) throw new Error(`${caller} refused (${reason})${reason.startsWith('secret-') ? '' : `: ${String(text).slice(0, 60)}`}`);
}
const koreanReason = (text: string | null | undefined): string | null => factKrRejectReason(text) ?? secretRejectReason(text);
/** A blank sentence in Korean is none. */
const koreanOf = (text: string | null | undefined): string | null => (text?.trim() ? text : null);

export interface NewFact {
  fact: string;
  category: string;
  scope_type: string;
  scope_project: string | null;
  source_exchange_ids: string[];
  /** The vector of the sentence. Without it no search finds the fact until the re-embedding worker has made one. */
  embedding: number[] | null;
  /** Default: claude-code. */
  coding_agent?: string;
  /** The sentence in Korean, with its vector: a question in Korean is nearer to that. */
  fact_kr?: string | null;
  embedding_kr?: number[] | null;
}

export function insertFact(db: Database.Database, params: NewFact): string {
  const korean = koreanOf(params.fact_kr);
  refuseUnusable('insertFact', params.fact, factRejectReason(params), secretRejectReason(params.fact), koreanReason(korean));
  const id = randomUUID();
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`
      INSERT INTO facts (id, fact, category, scope_type, scope_project, source_exchange_ids, embedding, created_at, updated_at, consolidated_count, is_active, coding_agent, fact_kr, embedding_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`).run(
      id, params.fact, params.category, params.scope_type, params.scope_project && canonicalizeProject(db, params.scope_project),
      JSON.stringify(params.source_exchange_ids), bytesOf(params.embedding), now, now, params.coding_agent || 'claude-code', korean, EMBEDDING_VERSION);
    if (params.embedding) putVector(db, 'vec_facts', id, params.embedding);
    if (korean && params.embedding_kr) putVector(db, 'vec_facts_kr', id, params.embedding_kr);
  }).immediate();
  return id;
}

/** The fact as it is stored now, or null when it is gone or switched off. */
export function getActiveFact(db: Database.Database, id: string): Fact | null {
  const row = db.prepare('SELECT * FROM facts WHERE id = ? AND is_active = 1').get(id) as Row | undefined;
  return row ? rowToFact(row) : null;
}

export interface FactChanges {
  /** Another sentence, the reason for it and, if not now, when it was given. The old one goes into the history of the fact. */
  fact?: string;
  reason?: string | null;
  at?: string;
  /** The vector of the sentence. A sentence that changes without one is not found until the re-embedding worker has made it. */
  embedding?: number[] | null;
  /** The sentence in Korean. When it is not given with another sentence there is none: the old one says the old sentence. */
  fact_kr?: string | null;
  embedding_kr?: number[] | null;
  /** The confirmations and the sources of a fact that is merged into this one. */
  consolidated_count_add?: number;
  add_source_exchange_ids?: string[];
}

export function updateFact(db: Database.Database, id: string, changes: FactChanges): void {
  const { fact, fact_kr, embedding, embedding_kr, consolidated_count_add: count = 0, at = new Date().toISOString() } = changes;
  if (fact !== undefined) refuseUnusable('updateFact', fact, factTextRejectReason(fact), secretRejectReason(fact));
  refuseUnusable('updateFact: fact_kr', fact_kr ?? '', koreanReason(koreanOf(fact_kr)));
  if (!Number.isInteger(count) || count < 0) throw new Error(`updateFact refused: ${count} is no number of confirmations`);
  db.transaction(() => {
    const before = db.prepare('SELECT * FROM facts WHERE id = ?').get(id) as Row | undefined;
    if (!before) return;
    const isRewritten = fact !== undefined && fact !== before.fact;
    const korean = fact_kr !== undefined ? koreanOf(fact_kr) : isRewritten ? null : before.fact_kr;
    const hasVector = embedding ? EMBEDDING_VERSION : isRewritten || embedding === null ? 0 : before.embedding_version;
    db.prepare(`
      UPDATE facts SET fact = :fact, fact_kr = :korean, embedding = :embedding, embedding_version = :hasVector, updated_at = :now,
        consolidated_count = COALESCE(consolidated_count, 0) + :count, source_exchange_ids = :sources WHERE id = :id`).run({
      id, count, korean, hasVector, fact: fact ?? before.fact, embedding: embedding === undefined ? before.embedding : bytesOf(embedding), now: new Date().toISOString(),
      sources: changes.add_source_exchange_ids?.length
        ? JSON.stringify([...new Set([...listOf(before.source_exchange_ids), ...changes.add_source_exchange_ids])]) : before.source_exchange_ids,
    });
    if (embedding) putVector(db, 'vec_facts', id, embedding);
    if (isRewritten || korean !== before.fact_kr) dropVector(db, 'vec_facts_kr', id);
    if (korean && embedding_kr) putVector(db, 'vec_facts_kr', id, embedding_kr);
    if (!isRewritten) return;
    insertRevision(db, { fact_id: id, previous_fact: before.fact as string, new_fact: fact, reason: changes.reason ?? null, source_exchange_id: null }, at);
    retireReview(db, before, at);
  }).immediate();
}

/** "verified" was said of a sentence. When that changes the tag goes into `review_history`, with a digest of the sentence it was said of. */
function retireReview(db: Database.Database, { id, fact, tags, review_history }: Row, at: string): void {
  const rest = parseTags(tags).filter((tag) => tag !== 'verified');
  if (rest.length === parseTags(tags).length) return;
  const reviews = [...listOf(review_history), { tag: 'verified', content_sha256: createHash('sha256').update(fact as string).digest('hex'), archived_at: at }];
  db.prepare('UPDATE facts SET tags = ?, review_history = ? WHERE id = ?').run(rest.length > 0 ? JSON.stringify(rest) : null, JSON.stringify(reviews), id);
}

/** The Korean sentence of a fact, or null. `vector` is null when it has none, as that of a fact that is switched off. */
export function getFactKorean(db: Database.Database, id: string): { text: string; vector: number[] | null } | null {
  const text = db.prepare('SELECT fact_kr FROM facts WHERE id = ?').pluck().get(id) as string | null | undefined;
  return text?.trim() ? { text, vector: storedVector(db, 'vec_facts_kr', id) } : null;
}

/** Give a fact its Korean sentence. That is no change of the fact: `updated_at`, which says how recent it is, stays. */
export function setFactKorean(db: Database.Database, id: string, text: string, vector: number[]): void {
  refuseUnusable('setFactKorean', text, koreanReason(text));
  db.transaction(() => {
    if (db.prepare('UPDATE facts SET fact_kr = ? WHERE id = ?').run(text, id).changes === 0) throw new Error(`setFactKorean: fact not found: ${id}`);
    putVector(db, 'vec_facts_kr', id, vector);
  }).immediate();
}

/** Switch a fact off: it stays, and nothing finds it. */
export function deactivateFact(db: Database.Database, id: string): void {
  db.transaction(() => {
    db.prepare('UPDATE facts SET is_active = 0, updated_at = ? WHERE id = ?').run(new Date().toISOString(), id);
    for (const table of ['vec_facts', 'vec_facts_kr']) dropVector(db, table, id);
  }).immediate();
}

export function insertRevision(db: Database.Database, revision: Omit<FactRevision, 'id' | 'created_at'>, at = new Date().toISOString()): string {
  const id = randomUUID();
  db.prepare(`
    INSERT INTO fact_revisions (id, fact_id, previous_fact, new_fact, reason, source_exchange_id, created_at)
    VALUES (:id, :fact_id, :previous_fact, :new_fact, :reason, :source_exchange_id, :at)`).run({ ...revision, id, at });
  return id;
}

/** The last one first. */
export const getRevisions = (db: Database.Database, factId: string): FactRevision[] =>
  db.prepare('SELECT * FROM fact_revisions WHERE fact_id = ? ORDER BY julianday(created_at) DESC, rowid DESC').all(factId) as FactRevision[];
