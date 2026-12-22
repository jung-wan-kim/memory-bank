import type Database from 'better-sqlite3';

const kept = new WeakMap<Database.Database, { state: string; values: Map<string, unknown> }>();

/**
 * What `make` finds in the database, kept on this connection until anything in the database changes, by this process
 * or another. For the few numbers that take a walk over a whole table; `key` names one of them, so do not make keys
 * out of what a user typed.
 */
export function whileUnchanged<T>(db: Database.Database, key: string, make: () => T): T {
  // Read before `make`: a change that comes in between is then seen at the next call, and nothing old is given out.
  const state = `${db.pragma('data_version', { simple: true })}/${db.prepare('SELECT total_changes()').pluck().get()}`;
  let entry = kept.get(db);
  if (entry?.state !== state) kept.set(db, entry = { state, values: new Map() });
  if (!entry.values.has(key)) entry.values.set(key, make());
  return entry.values.get(key) as T;
}
