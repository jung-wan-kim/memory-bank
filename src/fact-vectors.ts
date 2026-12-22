import type Database from 'better-sqlite3';
import { EMBEDDING_VERSION, generateEmbedding } from './embeddings.js';
import { buildFactReembedPending } from './reembed-selector.js';
import { dropVector, putVector } from './vectors.js';

interface PendingFact { id: string; fact: string; fact_kr: string | null }
/**
 * Give every active fact that lacks one a vector of the current model, and one of its Korean sentence when it has one.
 * Returns how many facts got theirs. One that is changed while the model works is left for the next run.
 */
export async function fillFactVectors(db: Database.Database, onProgress: (done: number, of: number) => void = () => {}): Promise<number> {
  const pending = buildFactReembedPending(EMBEDDING_VERSION);
  const waiting = db.prepare(`SELECT id, fact, fact_kr FROM facts f WHERE ${pending.clause}`).all(...pending.params) as PendingFact[];
  const stamp = db.prepare(`UPDATE facts AS f SET embedding = ?, embedding_version = ? WHERE id = ? AND fact = ? AND fact_kr IS ? AND ${pending.clause}`);
  let filled = 0;
  for (const { id, fact, fact_kr } of waiting) {
    const vector = await generateEmbedding(fact);
    const korean = fact_kr ? await generateEmbedding(fact_kr) : null;
    db.transaction(() => {
      const exact = Buffer.from(Float32Array.from(vector).buffer);
      if (stamp.run(exact, EMBEDDING_VERSION, id, fact, fact_kr, ...pending.params).changes === 0) return;
      putVector(db, 'vec_facts', id, vector);
      if (korean) putVector(db, 'vec_facts_kr', id, korean);
      else dropVector(db, 'vec_facts_kr', id);
      filled++;
    }).immediate();
    onProgress(filled, waiting.length);
  }
  return filled;
}
