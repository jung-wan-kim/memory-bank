import type Database from 'better-sqlite3';
import {
  backupTableName, checkBackupTable, FACT_VECTOR_COLUMNS, factVectors, insertRow, putFactVectors, vectorBytes, type FactVectors,
} from './cleanup-backup.js';
import { EMBEDDING_VERSION } from './embedding-version.js';
import { dropVector, embeddingToVecBlob, l2DistanceToSimilarity, putVector } from './vectors.js';

/**
 * Up to 1.7.9 a consolidation that rewrote the sentence of a fact left the vector and the Korean sentence of the old
 * one with it. Which facts are concerned is measured: the sentence of every fact that holds one from a revision is
 * embedded again and compared with what is stored. updated_at stays, for a repair is no new confirmation.
 */
const BACKUP = 'reembed_rewritten_backup_';

/** Below this the stored vector is of another sentence. Measured: the same one gives 1.000000, another at most 0.9969. */
export const SAME_SENTENCE_MIN_COSINE = 0.9995; // configurable-ok

interface StoredFact { id: string; fact: string; fact_kr: string | null; embedding: Buffer | null }
interface StaleFact { id: string; fact: string; embedding: number[] }

export async function checkRewrittenFacts(db: Database.Database, embed: (text: string) => Promise<number[]>) {
  const stale: Array<StaleFact & { hasFactKr: boolean }> = [];
  let current = 0;
  // A sentence is written onto the revised fact, or onto the one of the same scope that replaced it.
  const rewritten = db.prepare(`
    SELECT id, fact, fact_kr, embedding, embedding_version FROM facts f
    WHERE is_active = 1 AND fact IN (SELECT new_fact FROM fact_revisions) AND EXISTS (
      SELECT 1 FROM fact_revisions r JOIN facts revised ON revised.id = r.fact_id
      WHERE r.new_fact = f.fact AND revised.scope_type = f.scope_type AND revised.scope_project IS f.scope_project)
  `).all() as Array<StoredFact & { embedding_version: number }>;
  // The re-embed worker sees to these two.
  const ofThisVersion = rewritten.filter((fact) => fact.embedding_version === EMBEDDING_VERSION);
  const embedded = ofThisVersion.filter((fact) => fact.embedding !== null);
  for (const { id, fact, fact_kr, embedding: stored } of embedded) {
    const before = new Float32Array(new Uint8Array(stored!).buffer);
    const embedding = await embed(fact);
    if (l2DistanceToSimilarity(Math.hypot(...embedding.map((x, i) => x - before[i]))) >= SAME_SENTENCE_MIN_COSINE) current++;
    else stale.push({ id, fact, embedding, hasFactKr: Boolean(fact_kr) });
  }
  return {
    candidates: embedded.length, current, stale,
    skippedNoEmbedding: ofThisVersion.length - embedded.length, skippedOldVersion: rewritten.length - ofThisVersion.length,
  };
}

/**
 * Give the facts the vector of their sentence, with a copy of what was there in a new table. Their Korean sentence is of
 * the old one: 'keep' leaves it, for Korean queries; 'clear' takes it away, and most come back only by a translation run.
 */
export function applyRewrittenFacts(
  db: Database.Database, stale: readonly StaleFact[], { factKr, now = new Date() }: { factKr: 'clear' | 'keep'; now?: Date },
) {
  const result = { reembedded: 0, factKrCleared: 0, changedSinceCheck: 0, backupTable: null as string | null };
  const table = backupTableName(BACKUP, now);
  db.transaction(() => {
    db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, fact TEXT NOT NULL, fact_kr TEXT, embedding BLOB, ${FACT_VECTOR_COLUMNS})`);
    const read = db.prepare('SELECT id, fact, fact_kr, embedding FROM facts WHERE id = ? AND is_active = 1');
    for (const { id, fact, embedding } of stale) {
      const row = read.get(id) as StoredFact | undefined;
      if (row?.fact !== fact) {
        result.changedSinceCheck++;
        continue;
      }
      insertRow(db, table, { ...row, ...factVectors(db, id) });
      db.prepare('UPDATE facts SET embedding = ? WHERE id = ?').run(embeddingToVecBlob(embedding, { dtype: 'float32', scale: 1 }), id);
      putVector(db, 'vec_facts', id, embedding);
      result.reembedded++;
      if (factKr === 'keep' || !(row.fact_kr || vectorBytes(db, 'vec_facts_kr', id))) continue;
      db.prepare('UPDATE facts SET fact_kr = NULL WHERE id = ?').run(id);
      dropVector(db, 'vec_facts_kr', id);
      result.factKrCleared++;
    }
    if (result.reembedded === 0) db.exec(`DROP TABLE ${table}`);
    else result.backupTable = table;
  }).immediate();
  return result;
}

/** Undo a run from its table. A fact with another sentence by now stays as it is. */
export function restoreRewrittenFacts(db: Database.Database, table: string): { restored: number; skippedChanged: number } {
  checkBackupTable(db, BACKUP, table);
  return db.transaction(() => {
    const rows = db.prepare(`SELECT * FROM ${table}`).all() as Array<StoredFact & FactVectors>;
    const put = db.prepare('UPDATE facts SET embedding = ?, fact_kr = ? WHERE id = ? AND fact = ?');
    const back = rows.filter((row) => put.run(row.embedding, row.fact_kr, row.id, row.fact).changes > 0);
    for (const row of back) putFactVectors(db, row.id, row);
    return { restored: back.length, skippedChanged: rows.length - back.length };
  }).immediate();
}
