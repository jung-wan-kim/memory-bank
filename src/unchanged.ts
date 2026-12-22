import type Database from 'better-sqlite3';

const kept = new WeakMap<Database.Database, { others: unknown; own: unknown; values: Map<string, unknown> }>();

/**
 * What `make` finds in the database, kept on this connection until anything in the database changes, by this process
 * or another. For the few numbers that take a walk over a whole table; `key` names one of them, so do not make keys
 * out of what a user typed.
 */
export function whileUnchanged<T>(db: Database.Database, key: string, make: () => T): T {
  const ownWrites = (): unknown => db.prepare('SELECT total_changes()').pluck().get();
  // Read before `make`: what another process writes meanwhile is then seen at the next call, and nothing old is given out.
  const others = db.pragma('data_version', { simple: true });
  let entry = kept.get(db);
  if (!entry || entry.others !== others || entry.own !== ownWrites()) kept.set(db, entry = { others, own: ownWrites(), values: new Map() });
  if (!entry.values.has(key)) {
    entry.values.set(key, make());
    entry.own = ownWrites(); // `make` may use temporary tables
  }
  return entry.values.get(key) as T;
}
