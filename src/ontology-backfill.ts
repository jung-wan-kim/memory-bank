import type Database from 'better-sqlite3';
import { backfillClassifyBatch, MAX_CLASSIFY_ATTEMPTS, parkExhaustedFacts, type ClassifyCounts } from './ontology-classifier.js';
import { oweRelations, owedRelations, settleRelations } from './ontology-relations.js';
import { messageOf } from './text.js';

const STRAY = 'ontology_category_id IS NOT NULL AND ontology_category_id NOT IN (SELECT id FROM ontology_categories)';

/** Whether a run would find anything to do. */
export const ontologyBackfillPending = (db: Database.Database): boolean => owedRelations(db, 1).length > 0
  || db.prepare(`SELECT 1 FROM facts WHERE (+is_active = 1 AND ontology_category_id IS NULL) OR (${STRAY}) LIMIT 1`).get() !== undefined;

/** Facts whose neighbours are judged in a run when saves left some, one call each. */
const RELATIONS_PER_RUN = 20; // configurable-ok: as many as one save makes

/**
 * Classify the facts that have no category: imported ones, and those a save could not classify. `max` of them, in
 * calls about `batchSize`, `concurrency` at a time. Every call is a headless session, so when all that are under way
 * and one more have failed in a row the model is taken to be out of reach and the run ends; the facts are as before.
 * With `relations` the neighbours of the classified facts are judged too, else only those that saves left.
 */
export async function backfillOntology(
  db: Database.Database,
  log: (line: string) => void,
  { max, concurrency, batchSize, relations }: { max: number; concurrency: number; batchSize: number; relations: boolean },
): Promise<void> {
  const stray = db.prepare(`UPDATE facts SET ontology_category_id = NULL WHERE ${STRAY}`).run().changes;
  if (stray > 0) log(`backfill-ontology: ${stray} facts pointed at a category that is gone`);
  const parked = parkExhaustedFacts(db);
  if (parked > 0) log(`backfill-ontology: parked ${parked} ledger orphan(s) into fallback`);
  const pending = db.prepare(`
    SELECT id FROM facts WHERE +is_active = 1 AND ontology_category_id IS NULL AND ontology_attempts < ?
    ORDER BY consolidated_count DESC, created_at DESC LIMIT ?`).pluck().all(MAX_CLASSIFY_ATTEMPTS, max) as string[];
  log(`backfill-ontology: ${pending.length} facts this run (batch ${batchSize}, concurrency ${concurrency}, relations ${relations ? 'on' : 'off'})`);
  if (relations) oweRelations(db, pending);

  const batches = Array.from({ length: Math.ceil(pending.length / batchSize) }, (_, i) => pending.slice(i * batchSize, (i + 1) * batchSize));
  const totals: ClassifyCounts = { classified: 0, deterministic: 0, fallback: 0, failed: 0, transient: 0 };
  const summary = (): string =>
    `(llm ${totals.classified}, deterministic ${totals.deterministic}, fallback ${totals.fallback}, failed ${totals.failed}, transient ${totals.transient})`;
  const tooMany = Math.max(3, concurrency + 1);
  let failedInARow = 0;
  let processed = 0;
  const work = async (): Promise<void> => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      const none: ClassifyCounts = { classified: 0, deterministic: 0, fallback: 0, failed: 0, transient: batch.length };
      const counts = await backfillClassifyBatch(db, batch).catch((error: unknown) => {
        log(`batch of ${batch!.length}: ERROR ${messageOf(error)}`);
        return none;
      });
      for (const key of Object.keys(totals) as Array<keyof ClassifyCounts>) totals[key] += counts[key];
      processed += batch.length;
      failedInARow = counts.transient === batch.length ? failedInARow + 1 : 0;
      if (failedInARow === tooMany) {
        log(`circuit breaker OPEN: ${failedInARow} consecutive all-transient batches — aborting run (${batches.length} batches unprocessed, resume next run)`);
        batches.length = 0;
      }
      log(`progress: ${processed}/${pending.length} ${summary()}`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, work));
  const owed = relations ? owedRelations(db, max, 0) : owedRelations(db, RELATIONS_PER_RUN);
  const settled = failedInARow >= tooMany ? 0 : await settleRelations(db, owed);
  if (settled > 0) log(`backfill-ontology: judged the neighbours of ${settled} facts`);
  log(`backfill-ontology: done this run ${summary()}`);
}
