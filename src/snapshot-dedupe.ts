import type Database from 'better-sqlite3';
import { factsNaming, moveSources } from './fact-sources.js';
import { copiesOfExchanges, deleteBackedUp, IN_LIST, writeRowBackup } from './row-backup.js';

/**
 * A turn that was indexed while its answer was still being written used to get one more row on every sync. Indexing
 * replaces the shorter row today; this removes the ones that older versions left. The row that ends latest stays: a
 * transcript only grows, so it holds what the others hold.
 */
const staleRows = (db: Database.Database) => db.prepare(`
  SELECT id, keep_id, archive_path FROM (
    SELECT id, archive_path, first_value(id) OVER turn AS keep_id, row_number() OVER turn AS place FROM main.exchanges
    WINDOW turn AS (PARTITION BY archive_path, line_start ORDER BY line_end DESC, last_indexed DESC, rowid DESC)
  ) WHERE place > 1`).all() as Array<{ id: string; keep_id: string; archive_path: string }>;

export function planSnapshotDedupe(db: Database.Database, stale = staleRows(db)) {
  const removedOf = new Map<string, number>();
  for (const { keep_id } of stale) removedOf.set(keep_id, (removedOf.get(keep_id) ?? 0) + 1);
  return {
    turns: removedOf.size,
    files: new Set(stale.map((row) => row.archive_path)).size,
    maxRowsPerTurn: [...removedOf.values()].reduce((most, removed) => Math.max(most, removed + 1), 0),
    extraRows: stale.length,
    factsToRewrite: factsNaming(db, new Set<unknown>(stale.map((row) => row.id))).length,
    factsWithInvalidSources: db.prepare('SELECT count(*) FROM facts WHERE NOT json_valid(source_exchange_ids)').pluck().get() as number,
  };
}

/** Back up, point what names a removed row at the one that stays, delete: interrupted, it leaves no source without a row. */
export function applySnapshotDedupe(db: Database.Database, file: string) {
  const stale = staleRows(db);
  const plan = planSnapshotDedupe(db, stale);
  if (stale.length === 0) return { plan, backupPath: null, deletedRows: 0, rewrittenFacts: 0, remainingExtraRows: 0 };
  const moved = new Map(stale.map(({ id, keep_id }) => [id, keep_id]));
  const ids = [...moved.keys()];
  const facts = factsNaming(db, moved).map((fact) => fact.id);
  const pairs = `SELECT value ->> 'id' AS id, value ->> 'keep_id' AS keep_id, value ->> 'archive_path' AS archive_path FROM json_each(?)`;
  writeRowBackup(db, file, [
    ...copiesOfExchanges(ids),
    { table: 'snapshot_map', select: pairs, list: stale },
    { table: 'facts_sources_before', select: `SELECT id, source_exchange_ids FROM main.facts WHERE id ${IN_LIST}`, list: facts },
    { table: 'revisions_sources_before', select: `SELECT id, source_exchange_id FROM main.fact_revisions WHERE source_exchange_id ${IN_LIST}`, list: ids },
  ]);
  const rewrittenFacts = moveSources(db, moved);
  const deletedRows = deleteBackedUp(db, ids, file);
  return { plan, backupPath: file, deletedRows, rewrittenFacts, remainingExtraRows: staleRows(db).length };
}
