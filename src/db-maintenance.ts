import type Database from 'better-sqlite3';
import { EMBEDDING_VERSION } from './embedding-version.js';
import { inBatches } from './sql.js';
import { dropVector, floatsOf, putVector } from './vectors.js';

/** Of the facts only: reading the indexes of the conversations takes gigabytes, and none of their queries was planned badly. */
const ANALYZED = ['facts', 'fact_revisions', 'ontology_domains', 'ontology_categories', 'ontology_relations', 'extraction_log'];
export interface AnalyzeOutcome { tables: string[]; stat_rows: number; ms: number }

/** Statistics for the planner, from a sample: without any it takes every index to be equally good. */
export function analyzeFactTables(db: Database.Database): AnalyzeOutcome {
  const started = Date.now();
  db.pragma('analysis_limit = 1000');
  for (const table of ANALYZED) db.exec(`ANALYZE ${table}`);
  const stat_rows = db.prepare('SELECT count(*) FROM sqlite_stat1 WHERE tbl IN (SELECT value FROM json_each(?))')
    .pluck().get(JSON.stringify(ANALYZED)) as number;
  return { tables: ANALYZED, stat_rows, ms: Date.now() - started };
}

export interface VecReconcileOutcome {
  table: string;
  /** Vectors of what is not there or not active any more. */
  removed: number;
  /** Vectors of facts that had lost theirs, made again from the exact one in the row. */
  reinserted: number;
  /** Facts without a vector here and in their row: the re-embedding worker makes one. */
  missing_no_embedding: number;
}

/** What has a vector in each table. The Korean vector of a fact and the one of a turn are stored nowhere else. */
const OWNERS = { vec_facts: 'facts WHERE is_active = 1', vec_facts_kr: 'facts WHERE is_active = 1', vec_exchanges: 'exchanges WHERE 1' };

/** Of some ids those that others do not have. Not in SQL, which sorts a copy of each side first. */
function without(ids: string[], others: string[]): string[] {
  const known = new Set(others);
  return ids.filter((id) => !known.has(id));
}

/** Bring the vector tables in step with the rows, which older versions changed alone. That of the turns is told of when it was not. */
export function reconcileFactVectors(db: Database.Database): VecReconcileOutcome[] {
  const idsOf = (from: string): string[] => db.prepare(`SELECT id FROM ${from}`).pluck().all() as string[];
  const outcomes = Object.entries(OWNERS).map(([table, owner]) => {
    const outcome: VecReconcileOutcome = { table, removed: 0, reinserted: 0, missing_no_embedding: 0 };
    const [owners, vectors] = [idsOf(owner), idsOf(`${table}_rowids`)];
    const owned = db.prepare(`SELECT 1 FROM ${owner} AND id = ?`);
    inBatches(db, without(vectors, owners), (id) => {
      if (owned.get(id)) return; // it has come back
      dropVector(db, table, id);
      outcome.removed++;
    });
    if (table === 'vec_facts') putBackFactVectors(db, without(owners, vectors), outcome);
    return outcome;
  });
  return outcomes.filter(({ table, removed }) => table !== 'vec_exchanges' || removed > 0);
}

function putBackFactVectors(db: Database.Database, lost: string[], outcome: VecReconcileOutcome): void {
  const read = db.prepare(`SELECT embedding FROM facts f WHERE f.id = ? AND f.is_active = 1 AND f.embedding_version = ?
    AND NOT EXISTS (SELECT 1 FROM vec_facts_rowids v WHERE v.id = f.id)`);
  inBatches(db, lost, (id) => {
    const fact = read.get(id, EMBEDDING_VERSION) as { embedding: Buffer | null } | undefined;
    if (!fact) return; // the worker has to make one of the current model, or another process was first
    if (fact.embedding?.length !== 384 * Float32Array.BYTES_PER_ELEMENT) {
      outcome.missing_no_embedding++;
      return;
    }
    putVector(db, 'vec_facts', id, floatsOf(fact.embedding));
    outcome.reinserted++;
  });
}
