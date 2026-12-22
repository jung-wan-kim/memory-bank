/**
 * What the consolidation worker remembers between runs: how far it has come, and whether its last runs ended stuck.
 * The SessionStart hook asks here whether a run is worth a process, so nothing heavy may be imported.
 */
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { readJson, replaceFile } from './files.js';
import { getDbPath } from './paths.js';
import { head, messageOf } from './text.js';

/** Kept next to the database it is about: a run on a copy neither speaks for the real one nor holds it back. */
const nextToDb = (...names: string[]): string => path.join(path.dirname(getDbPath()), ...names);
export const consolidateLockPath = (): string => nextToDb('fact-consolidate.lock');
export const consolidateHealthPath = (): string => nextToDb('state', 'fact-consolidate-health.json');

/** A state file as it stands. `problem`: it is there and cannot be used, which the caller has to say. */
interface Stored<T> { value: T | null; problem: string | null }

function readState<T extends object>(file: string, usable: (value: Partial<T>) => boolean): Stored<T> {
  try {
    const value = readJson<Partial<T>>(file);
    if (value === null && !fs.existsSync(file)) return { value: null, problem: null };
    return value !== null && usable(value) ? { value: value as T, problem: null } : { value: null, problem: 'unexpected shape' };
  } catch (error) {
    return { value: null, problem: messageOf(error) };
  }
}
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

const POSITION = 'facts_consolidated_to';

/**
 * Facts are compared in the order they were stored, and the position is the id of the last one. A row gets its rowid
 * when it is committed, so what arrives later always lies ahead, whatever time it says it is from. The `+` keeps
 * SQLite on that order; the index of active facts would be read from its beginning.
 */
const PENDING = `FROM facts WHERE +is_active = 1 AND rowid > COALESCE(
  (SELECT rowid FROM facts WHERE id = (SELECT value FROM fts_meta WHERE key = '${POSITION}')), 0)`;

/** The next active facts to be compared, by id. */
export const pendingFacts = (db: Database.Database, limit: number): string[] =>
  db.prepare(`SELECT id ${PENDING} ORDER BY rowid LIMIT ?`).pluck().all(limit) as string[];

export function moveConsolidationTo(db: Database.Database, factId: string): void {
  db.prepare('INSERT INTO fts_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(POSITION, factId);
}

/** Versions up to 1.10.0 keep the position in a file: creation time and id of the last fact in that order. `copy`: written for them by this one. */
interface OldPosition { createdAt: string; id: string; copy?: true }
const oldPositionPath = (): string => nextToDb('fact-consolidate-cursor.txt');

/** Tell those versions, which may be at work on the same database, how far everything is compared in their order. */
export function leaveOldPosition(db: Database.Database): void {
  const last = db.prepare(`
    WITH next AS (SELECT created_at, id ${PENDING} ORDER BY created_at, id LIMIT 1)
    SELECT created_at AS createdAt, id FROM facts
    WHERE is_active = 1 AND (NOT EXISTS (SELECT 1 FROM next) OR (created_at, id) < (SELECT created_at, id FROM next))
    ORDER BY created_at DESC, id DESC LIMIT 1`).get() as OldPosition | undefined;
  if (last) replaceFile(oldPositionPath(), JSON.stringify({ ...last, copy: true }));
}

/**
 * Take the position of such a version over, once; LAST_CONSOLIDATED_AT stands in for one. A copy is none: a database
 * without a position and with a copy is a backup that was put back, and older than the copy. What was stored before the
 * first active fact after the position counts as compared. Returns what is wrong with a file that cannot be used: the
 * walk then starts at the first fact.
 */
export function adoptOldPosition(db: Database.Database): string | null {
  if (db.prepare('SELECT 1 FROM fts_meta WHERE key = ?').get(POSITION)) return null;
  const { value, problem } = readState<OldPosition>(oldPositionPath(), (cursor) => isTime(cursor.createdAt) && typeof cursor.id === 'string');
  const theirs = value?.copy ? null : value;
  const since = theirs?.createdAt ?? process.env.LAST_CONSOLIDATED_AT;
  if (!since) return problem;
  const last = db.prepare(`
    SELECT id FROM facts WHERE rowid < COALESCE(
      (SELECT MIN(rowid) FROM facts WHERE is_active = 1 AND (created_at, id) > (?, ?)),
      (SELECT MAX(rowid) + 1 FROM facts))
    ORDER BY rowid DESC LIMIT 1`).pluck().get(since, theirs?.id ?? '') as string | undefined;
  if (last) moveConsolidationTo(db, last);
  return problem;
}

/** The failure a run ended on. 'fatal': the run died outside any fact. */
export interface ConsolidateFailure {
  factId: string | null;
  kind: 'internal' | 'transient' | 'deterministic' | 'unknown' | 'fatal';
  message: string;
}

/** state/fact-consolidate-health.json: there only while runs keep ending stuck. */
export interface ConsolidateHealth extends ConsolidateFailure {
  /** When the first of the runs in a row that ended stuck did so. */
  firstFailureAt: string;
  lastFailureAt: string;
  /** Runs in a row that ended stuck without getting anywhere first. */
  consecutiveFailures: number;
  /** No run before this time; null while the row is short. */
  nextAttemptAt: string | null;
  pluginVersion: string | null;
}

/** So many runs in a row that ended stuck are followed by the next one at once. */
export const RETRIED_AT_ONCE = 5; // configurable-ok: the established retry policy
const FIRST_WAIT_MS = 5 * 60_000; // configurable-ok: the established first delay
export const LONGEST_WAIT_MS = 6 * 60 * 60_000; // configurable-ok: the established ceiling
const MESSAGE_MAX_CHARS = 500; // configurable-ok: bound of the record

/** After that the wait doubles with every further one. */
export const waitAfter = (failures: number): number =>
  failures <= RETRIED_AT_ONCE ? 0 : Math.min(FIRST_WAIT_MS * 2 ** (failures - RETRIED_AT_ONCE - 1), LONGEST_WAIT_MS);

export const loadConsolidateHealth = (): Stored<ConsolidateHealth> =>
  readState<ConsolidateHealth>(consolidateHealthPath(), (h) => isTime(h.firstFailureAt)
    && Number.isInteger(h.consecutiveFailures) && h.consecutiveFailures! >= 1
    && (h.nextAttemptAt === null || isTime(h.nextAttemptAt))
    && (h.pluginVersion === null || typeof h.pluginVersion === 'string'));

/** The record after a run: none unless it ended stuck, and a new one when it got somewhere before that. */
export function healthAfter(
  previous: ConsolidateHealth | null,
  { progressed, failure }: { progressed: boolean; failure: ConsolidateFailure | null },
  now: Date,
  pluginVersion: string | null,
): ConsolidateHealth | null {
  if (!failure) return null;
  const before = progressed ? null : previous;
  const consecutiveFailures = (before?.consecutiveFailures ?? 0) + 1;
  const wait = waitAfter(consecutiveFailures);
  return {
    // A time ahead of now was written under another clock.
    firstFailureAt: before && Date.parse(before.firstFailureAt) <= now.getTime() ? before.firstFailureAt : now.toISOString(),
    lastFailureAt: now.toISOString(),
    consecutiveFailures,
    factId: failure.factId,
    kind: failure.kind,
    message: head(failure.message, MESSAGE_MAX_CHARS),
    nextAttemptAt: wait > 0 ? new Date(now.getTime() + wait).toISOString() : null,
    pluginVersion,
  };
}

export function saveConsolidateHealth(health: ConsolidateHealth | null): void {
  const file = consolidateHealthPath();
  if (!health) return fs.rmSync(file, { force: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFile(file, `${JSON.stringify(health, null, 2)}\n`);
}

/**
 * How long the record says to wait: 'over' when it does not, or was written by another version, which may lack what
 * this one fixes. 'unbelievable': longer than any wait recorded here, so the clock was ahead when it was written, and
 * waiting for it would stop consolidation for as long as the clock was off.
 */
export function backoff(health: ConsolidateHealth | null, now: Date, pluginVersion: string | null): 'over' | 'running' | 'unbelievable' {
  if (!health?.nextAttemptAt || health.pluginVersion !== pluginVersion) return 'over';
  const wait = Date.parse(health.nextAttemptAt) - now.getTime();
  if (wait <= 0) return 'over';
  return wait <= LONGEST_WAIT_MS ? 'running' : 'unbelievable';
}

/** Why starting the worker now would be a wasted process, or null. A read-only handle without sqlite-vec will do. */
export function reasonToSkipConsolidation(db: Database.Database, now: Date, pluginVersion: string | null): string | null {
  const { value: health } = loadConsolidateHealth();
  if (backoff(health, now, pluginVersion) === 'running') return `backoff until ${health!.nextAttemptAt}`;
  return pendingFacts(db, 1).length > 0 ? null : 'no pending facts';
}
