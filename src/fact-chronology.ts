import type Database from 'better-sqlite3';
import type { Fact } from './types.js';

// SQLite's unzoned "YYYY-MM-DD HH:MM:SS" is UTC. Offsets in ISO strings
// matter, so comparing the stored strings lexically can reverse a decision.
function timestamp(value: string): number {
  const iso = value.trim().replace(' ', 'T');
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z');
}

type Clock = { first: number; last: number; kind: 'source' | 'storage' | 'partial' };

/** Persist only the newer statement's bounds. After absorption the union
 * of source ids also contains evidence for earlier versions. */
export function saveStatementWindow(db: Database.Database, id: string, window: string): void {
  // Called in the same immediate transaction as the rewrite and revision.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('facts') WHERE name = 'statement_window'").get()) {
    db.exec('ALTER TABLE facts ADD COLUMN statement_window TEXT');
  }
  const [first, last] = window.split('/');
  db.prepare('UPDATE facts SET content_at = ?, statement_window = ? WHERE id = ?')
    .run(first === last ? first : null, window, id);
}

/** A session can contribute every exchange id to every fact. Its first
 * exchange alone cannot establish the order of two overlapping decisions. */
function clock(db: Database.Database, fact: Fact): Clock {
  if (fact.statement_window) {
    const [first, last] = fact.statement_window.split('/').map(timestamp);
    return { first, last, kind: first <= last ? 'source' : 'partial' };
  }
  // Legacy content_at was based on when rows were inserted. A late import
  // can therefore be much newer than the decision's actual source evidence.
  const time = timestamp(fact.content_at ?? fact.created_at);
  const fallback: Clock = { first: time, last: time, kind: 'storage' };
  const ids = new Set((fact.source_exchange_ids ?? []).filter(id => typeof id === 'string' && !id.startsWith('memory-doc:')));
  if (!ids.size) return fallback;

  let count = 0, first = Infinity, last = -Infinity;
  try {
    const query = db.prepare<[string], { timestamp: string | null }>(
      'SELECT timestamp FROM exchanges WHERE id IN (SELECT value FROM json_each(?))',
    );
    for (const row of query.iterate(JSON.stringify([...ids]))) {
      const t = timestamp(row.timestamp ?? '');
      if (!Number.isFinite(t)) return { ...fallback, kind: 'partial' };
      first = Math.min(first, t);
      last = Math.max(last, t);
      count++;
    }
  } catch (err) {
    // A facts-only store may not have a conversation index. Other database
    // errors must not silently switch to an unverified order.
    if (err instanceof Error && /no such (table: exchanges|column: timestamp)/i.test(err.message)) return fallback;
    throw err;
  }
  if (count === 0) return fallback;
  if (count !== ids.size) return { ...fallback, kind: 'partial' };
  return { first, last, kind: 'source' };
}

/** One chronology for relation detection and consolidation. Legacy facts
 * without a resolvable transcript still use their content/creation time and
 * the historical id tie-break. Do not mix storage time with source evidence. */
export function orderFacts(db: Database.Database, a: Fact, b: Fact) {
  return compareClocks(a, clock(db, a), b, clock(db, b));
}

/** Read the driver's evidence only once while skipping ambiguous neighbours. */
export function firstOrderedPair(db: Database.Database, driver: Fact, candidates: Array<{ fact: Fact }>) {
  const current = clock(db, driver);
  for (const { fact } of candidates) {
    const order = compareClocks(driver, current, fact, clock(db, fact));
    if (!order.uncertain) return order;
  }
  return null;
}

function compareClocks(a: Fact, x: Clock, b: Fact, y: Clock) {
  const sourced = x.kind === 'source' || y.kind === 'source';
  const uncertain = x.kind === 'partial' || y.kind === 'partial'
    || !Number.isFinite(x.first) || !Number.isFinite(y.first)
    || (sourced && (x.kind === 'storage' || y.kind === 'storage'
      || (x.first <= y.last && y.first <= x.last)));
  const aFirst = x.first < y.first || (x.first === y.first && a.id < b.id);
  const latest = aFirst ? y : x;
  return {
    older: aFirst ? a : b,
    newer: aFirst ? b : a,
    uncertain,
    window: sourced && !uncertain
      ? new Date(latest.first).toISOString() + '/' + new Date(latest.last).toISOString() : null,
  };
}
