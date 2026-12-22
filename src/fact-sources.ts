import type Database from 'better-sqlite3';
import { inBatches } from './row-backup.js';

/** The exchanges a fact was drawn from, as they are stored: a JSON array of ids. What is no array names none. */
export function sourceList(stored: string | null | undefined): unknown[] {
  try {
    const list: unknown = JSON.parse(stored || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** The facts that name one of these exchanges, active or not. */
export function factsNaming(db: Database.Database, ids: { has(id: unknown): boolean; size: number }): Array<{ id: string; sources: string }> {
  const found: Array<{ id: string; sources: string }> = [];
  if (ids.size === 0) return found;
  const facts = db.prepare(`SELECT id, source_exchange_ids AS sources FROM facts WHERE source_exchange_ids IS NOT NULL AND source_exchange_ids <> '[]'`);
  for (const fact of facts.iterate() as IterableIterator<{ id: string; sources: string }>) {
    if (sourceList(fact.sources).some((id) => ids.has(id))) found.push(fact);
  }
  return found;
}

/**
 * Make the facts and the fact revisions that name an exchange of `moved` name the one it maps to; returns how many
 * facts changed. They are looked for without the write lock, which takes a read of every fact, and each one is read
 * again when it is written: what another process has changed meanwhile must not go back.
 */
export function moveSources(db: Database.Database, moved: ReadonlyMap<unknown, string>): number {
  if (moved.size === 0) return 0;
  const read = db.prepare('SELECT source_exchange_ids FROM facts WHERE id = ?').pluck();
  const write = db.prepare('UPDATE facts SET source_exchange_ids = ? WHERE id = ?');
  let changed = 0;
  inBatches(db, factsNaming(db, moved), ({ id }) => {
    const sources = sourceList(read.get(id) as string | null);
    if (!sources.some((source) => moved.has(source))) return;
    // Two rows of one turn become one entry.
    write.run(JSON.stringify([...new Set(sources.map((source) => moved.get(source) ?? source))]), id);
    changed++;
  });

  const revisions = db.prepare('SELECT id, source_exchange_id AS source FROM fact_revisions WHERE source_exchange_id IS NOT NULL')
    .all() as Array<{ id: string; source: string }>;
  const revise = db.prepare('UPDATE fact_revisions SET source_exchange_id = ? WHERE id = ? AND source_exchange_id = ?');
  inBatches(db, revisions.filter(({ source }) => moved.has(source)), ({ id, source }) => revise.run(moved.get(source), id, source));
  return changed;
}
