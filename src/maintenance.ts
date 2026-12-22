import path from 'node:path';
import type Database from 'better-sqlite3';
import { initDatabase } from './db.js';
import { analyzeFactTables, reconcileFactVectors } from './db-maintenance.js';
import { maintenanceInterval, maintenanceStamp, PARTIAL_RETRY_MIN, reasonNotToMaintain } from './due.js';
import { EMBEDDING_VERSION } from './embedding-version.js';
import { appendJsonLog, replaceFile } from './files.js';
import { ontologyBackfillPending } from './ontology-backfill.js';
import { passageBackfillPending } from './passage-backfill.js';
import { getExtractionConfig, pendingExtractionCoreQuery } from './pending-extraction.js';
import { takeLock } from './pid-lock.js';
import { startDetached } from './proc.js';
import { buildFactReembedPending, buildReembedPending } from './reembed-selector.js';
import { messageOf } from './text.js';
import { compactSparseVecTables } from './vec-compact.js';

/**
 * The housekeeping that session starts set off every few hours: the vectors of the facts are brought in step with them,
 * their tables rebuilt without holes, statistics gathered for the planner, and the workers started that have something
 * left to do. Not at every start, for finding out that nothing is left reads gigabytes of a big index.
 */

type Db = Database.Database;
const has = (db: Db, rows: string, params: unknown[] = []): boolean => db.prepare(`SELECT 1 FROM ${rows} LIMIT 1`).get(...params) !== undefined;

/** Every worker asks its rows by the same condition as here: one that is started has something to do, and one that has is started. */
export const PROBES = {
  pendingFact: { worker: 'scripts/reembed-worker.js', isPending: (db: Db) => { const { clause, params } = buildFactReembedPending(EMBEDDING_VERSION); return has(db, `facts f WHERE ${clause}`, params); } },
  pendingEx: { worker: 'scripts/reembed-worker.js', isPending: (db: Db) => { const { clause, params } = buildReembedPending(EMBEDDING_VERSION); return has(db, `exchanges e WHERE ${clause}`, params); } },
  pendingOnto: { worker: 'scripts/backfill-ontology-worker.js', isPending: ontologyBackfillPending },
  pendingExtract: { worker: 'scripts/backfill-extract-worker.js', isPending: (db: Db) => { const { sql, params } = pendingExtractionCoreQuery(getExtractionConfig()); return has(db, `(${sql})`, params); } },
  pendingPassages: { worker: 'scripts/passage-backfill-worker.js', isPending: passageBackfillPending },
} as const;

interface Entry {
  action: 'ran' | 'partial' | 'failed';
  compaction: object[];
  probes: Record<string, { found?: boolean; ms: number }>;
  /** The workers this run started. */
  spawned: string[];
  /** What went wrong, each with its cause. */
  failures: string[];
  [field: string]: unknown;
}

/** Each step for itself: one that fails is told and leaves the others alone. */
function maintain(db: Db, entry: Entry): void {
  const attempt = <T>(what: string, work: () => T): T | undefined => {
    try { return work(); } catch (error) { entry.failures.push(`${what}: ${messageOf(error)}`); return undefined; }
  };
  entry.vec_reconcile = attempt('vec reconcile', () => reconcileFactVectors(db)); // first, for it leaves holes
  for (const { table, ...outcome } of attempt('compaction', () => compactSparseVecTables(db)) ?? []) {
    if (outcome.action === 'failed') entry.failures.push(`compaction ${table}: ${outcome.error}`);
    const { before, after } = outcome.action === 'compacted' ? outcome : {};
    entry.compaction.push({
      table, action: outcome.action, ...(before && after && { chunks: [before.chunks, after.chunks], fill: [before, after].map(({ ratio }) => Number(ratio.toFixed(3))) }),
      ...(outcome.action === 'skipped' && { reason: outcome.reason }),
    });
  }
  entry.analyze = attempt('analyze', () => { const { tables, ...rest } = analyzeFactTables(db); return { tables: tables.length, ...rest }; });
  const due = new Set<typeof PROBES[keyof typeof PROBES]['worker']>();
  for (const [name, { worker, isPending }] of Object.entries(PROBES)) {
    const began = Date.now();
    const found = attempt(`probe ${name}`, () => isPending(db));
    entry.probes[name] = { found, ms: Date.now() - began };
    if (found) due.add(worker);
  }
  for (const worker of due) {
    startDetached(worker);
    entry.spawned.push(path.basename(worker));
  }
}

const log = (entry: object): void => appendJsonLog('maintenance', { pid: process.pid, ...entry });
/** Do it when it is due and nobody else is at it. A run that fails as a whole leaves no stamp, so the next start tries again. */
export function runMaintenance(): void {
  const say = (text: string): void => console.error(`session-start-maintenance: ${text}`);
  const began = Date.now();
  const { minutes, warning } = maintenanceInterval();
  const entry: Entry = { action: 'failed', interval_min: minutes, warning, compaction: [], probes: {}, spawned: [], failures: [] };
  try {
    const reasonNot = reasonNotToMaintain();
    const lock = reasonNot ? null : takeLock(path.join(path.dirname(maintenanceStamp()), 'session-start-maintenance.claim'), { directory: true });
    if (lock?.acquired === false && lock.problem) throw new Error(`cannot take the maintenance lock: ${lock.problem}`);
    if (!lock?.acquired) {
      const reason = reasonNot ?? 'another maintenance run is in progress';
      say(`skipped — ${reason}`);
      return log({ action: 'skipped', reason });
    }
    try {
      const db = initDatabase();
      try { maintain(db, entry); } finally { db.close(); }
      entry.action = entry.failures.length > 0 ? 'partial' : 'ran';
      replaceFile(maintenanceStamp(), JSON.stringify({ at: new Date().toISOString(), action: entry.action }));
    } finally {
      lock.release();
    }
  } catch (error) {
    entry.failures.push(messageOf(error));
  }
  if (entry.failures.length > 0) say(`${entry.action} — ${entry.failures.join('; ')} (tried again ${entry.action === 'partial' ? `after ${Math.min(minutes, PARTIAL_RETRY_MIN)}m` : 'at the next start'})`);
  log({ ...entry, duration_ms: Date.now() - began });
}
