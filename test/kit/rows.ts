/** Rows of the database: facts and turns a test puts in, and everything the fact layer holds. */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { insertExchange } from '../../src/db.js';
import { insertFact, rowToFact } from '../../src/fact-db.js';
import { passagesOfTurn } from '../../src/passages.js';
import type { ConversationExchange, Fact } from '../../src/types.js';
import { unit, vectorOf } from './embeddings.js';

/** The n-th day of these tests. */
export const day = (n: number): string => new Date(Date.UTC(2026, 2, 1) + n * 86_400_000).toISOString();

/** The first value of the first row, undefined when there is none. */
export const one = (db: Database.Database, sql: string, ...values: unknown[]): unknown => db.prepare(sql).pluck().get(...values);

/** A vector `angle` radians away from the first axis, towards axis `towards`: for tests that decide what is near. */
export const vecAt = (angle: number, towards = 1): number[] =>
  unit(Array.from({ length: 384 }, (_, i) => (i === 0 ? Math.cos(angle) : i === towards ? Math.sin(angle) : 0)));

export interface FactSeed {
  fact: string;
  category?: string;
  /** null: a global fact. */
  project?: string | null;
  at?: string;
  count?: number;
  sources?: string[];
  kr?: string | null;
  /** The text whose vector the fact carries (default: its own sentence), or the vector. */
  near?: string | number[];
  krVector?: boolean;
}
export function addFact(db: Database.Database, { fact, category = 'decision', project = '/proj', at = day(0), count = 1, sources = [], kr = null, near = fact, krVector = true }: FactSeed): string {
  const id = insertFact(db, {
    fact, category, scope_type: project === null ? 'global' : 'project', scope_project: project, source_exchange_ids: sources,
    embedding: typeof near === 'string' ? vectorOf(near) : near, fact_kr: kr, embedding_kr: kr && krVector ? vectorOf(kr) : null,
  });
  db.prepare('UPDATE facts SET created_at = ?, updated_at = ?, consolidated_count = ? WHERE id = ?').run(at, at, count, id);
  return id;
}
export const factOf = (db: Database.Database, id: string): Fact =>
  rowToFact(db.prepare('SELECT * FROM facts WHERE id = ?').get(id) as Record<string, unknown>);

export const activeFacts = (db: Database.Database): Fact[] =>
  (db.prepare('SELECT * FROM facts WHERE is_active = 1 ORDER BY rowid').all() as Array<Record<string, unknown>>).map(rowToFact);

/** Every row of the fact layer, to compare with another moment. */
export function factLayer(db: Database.Database): Record<string, unknown[]> {
  const columns = { facts: '*', fact_revisions: '*', ontology_relations: '*', vec_facts: 'id, hex(embedding) AS e', vec_facts_kr: 'id, hex(embedding) AS e' };
  return Object.fromEntries(Object.entries(columns).map(([table, what]) => [table, db.prepare(`SELECT ${what} FROM ${table} ORDER BY id`).all()]));
}

/** An id as the parser makes them, for a turn a test gives a name. */
export const turnId = (name: string | number): string => createHash('md5').update(String(name)).digest('hex');

let turns = 0;
/** A turn in the index, with its passages; its vector is the one of its text unless one is given. */
export function addTurn(db: Database.Database, turn: Partial<ConversationExchange> & { vector?: number[] } = {}): string {
  const n = ++turns;
  const { vector, ...given } = turn;
  const exchange: ConversationExchange = {
    id: `turn-${n}`, project: '-proj', timestamp: day(0), userMessage: `question ${n}`, assistantMessage: `answer ${n}`,
    archivePath: `/archive/-proj/${n}.jsonl`, lineStart: 1, lineEnd: 2, ...given,
  };
  insertExchange(db, exchange, vector ?? vectorOf(`User: ${exchange.userMessage}\n\nAssistant: ${exchange.assistantMessage}`), [],
    passagesOfTurn(exchange));
  return exchange.id;
}
