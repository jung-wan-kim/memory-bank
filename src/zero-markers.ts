import type Database from 'better-sqlite3';
import { insertRow } from './cleanup-backup.js';
import { factsNaming, sourceList } from './fact-sources.js';
import { getExtractionConfig, isExcludedProjectPath, pendingExtractionCoreQuery } from './pending-extraction.js';
import { canonicalizeProject } from './project-canon.js';
import { columnsOf, hasTable } from './sql.js';
import { readUndoFile, withUndoFile } from './undo-file.js';

/**
 * Sessions marked "done, 0 facts" by an extraction that ran before any of the session was indexed. The marker keeps
 * them out of the backfill for good. This finds the ones whose marker can go, newest first, and counts why the others
 * keep theirs; `only` looks at those sessions. Reads only, and of each session its own rows. An exchange that was there
 * when the marker was written, or whose time is not known, may have been read. The backfill has to want the session, and
 * the extractor not to refuse it at once. And no fact may name one of its turns: they would be stored a second time.
 */
export function surveyZeroMarkers(db: Database.Database, only?: readonly string[]) {
  const columns = columnsOf(db, 'extraction_log');
  if (columns.length === 0) throw new Error('this database has no extraction_log table');
  if (!columnsOf(db, 'exchanges').includes('last_indexed')) {
    throw new Error('this database has no exchanges.last_indexed column — cannot tell when a session was indexed');
  }
  // An extraction that did read something says so, or how many batches it had to leave out.
  const said = ['dropped_batches', 'seen_exchanges'].filter((column) => columns.includes(column)).map((column) => ` AND coalesce(l.${column}, 0) = 0`);
  const isZero = `l.extracted = 0 AND l.saved = 0${said.join('')}${only ? ' AND l.session_id IN (SELECT value FROM json_each(@only))' : ''}`;
  const bound = only ? [{ only: JSON.stringify(only) }] : [];
  const zeroMarkers = db.prepare(`SELECT count(*) FROM main.extraction_log l WHERE ${isZero}`).pluck().get(...bound) as number;
  // From the markers by the session index: +is_sidechain keeps the planner off the index that has two values. The
  // second of the marker is rounded up, for what was indexed within it may have been read.
  const sessions = db.prepare(`
    SELECT l.session_id AS sid, count(e.last_indexed) = count(*)
      AND min(e.last_indexed) >= (CAST(strftime('%s', l.processed_at) AS INTEGER) + 1) * 1000 AS indexedAfter
    FROM main.extraction_log l CROSS JOIN main.exchanges e ON e.session_id = l.session_id
    WHERE ${isZero} AND +e.is_sidechain = 0 GROUP BY l.session_id`).all(...bound) as Array<{ sid: string; indexedAfter: number | null }>;
  const indexedAfter = sessions.filter((session) => session.indexedAfter);

  // The backfill's own question, with no markers: a temporary table of that name goes before the real one.
  db.exec('CREATE TEMP VIEW extraction_log AS SELECT * FROM main.extraction_log WHERE false');
  let pending: Array<{ sid: string; n: number; ts: string }>;
  try {
    const config = { ...getExtractionConfig(), quietMinutes: 0 }; // one still in its quiet time waits, but it does wait
    pending = indexedAfter.flatMap(({ sid }) => {
      const { sql, params } = pendingExtractionCoreQuery(config, { sessionId: sid });
      return db.prepare(sql).all(...params) as typeof pending;
    });
  } finally {
    db.exec('DROP VIEW temp.extraction_log');
  }
  const cwdOf = db.prepare('SELECT cwd FROM exchanges WHERE session_id = ? AND cwd IS NOT NULL GROUP BY cwd ORDER BY count(*) DESC LIMIT 1').pluck();
  const slugOf = db.prepare('SELECT project FROM exchanges WHERE session_id = ? LIMIT 1').pluck();
  const folderOf = (sid: string): string => (cwdOf.get(sid) as string | undefined) || canonicalizeProject(db, slugOf.get(sid) as string);
  const allowed = pending.filter(({ sid }) => !isExcludedProjectPath(folderOf(sid)));

  const turnsOf = db.prepare('SELECT id FROM exchanges WHERE session_id = ?').pluck();
  const sessionOf = new Map<unknown, string>(allowed.flatMap(({ sid }) => turnsOf.all(sid).map((id) => [id, sid] as const)));
  // A turn that was replaced by a longer row is in no session any more, and facts still name it until they are moved.
  const replaced = hasTable(db, 'exchange_repoints') ? db.prepare('SELECT from_id, to_id FROM exchange_repoints').raw().all() as Array<[string, string]> : [];
  for (const [from, to] of replaced) if (sessionOf.has(to) && !sessionOf.has(from)) sessionOf.set(from, sessionOf.get(to)!);
  const yielded = new Set(factsNaming(db, sessionOf).flatMap(({ sources }) => sourceList(sources).map((id) => sessionOf.get(id))));
  const targets = allowed.filter(({ sid }) => !yielded.has(sid)).sort((a, b) => (a.ts === b.ts ? Number(a.sid > b.sid) : Number(a.ts < b.ts)) || -1);
  const counts = {
    zeroMarkers, withExchanges: sessions.length, indexedAfterMarker: indexedAfter.length, pendingWithoutMarker: pending.length,
    excludedByExtractor: pending.length - allowed.length, alreadyYieldedFacts: allowed.length - targets.length,
    targets: targets.length, targetExchanges: targets.reduce((sum, { n }) => sum + n, 0),
  };
  return { counts, targets: targets.map(({ sid }) => sid) };
}

const UNDO_KIND = 'requeue-zero-markers-undo';
/** Looks without the write lock before the last one is made under it. */
const LOOKS = 5; // configurable-ok

interface RequeueOptions { limit?: number; undoFile: string; dbPath: string; onSurvey(counts: ReturnType<typeof surveyZeroMarkers>['counts']): void }

/**
 * Remove the markers of at most `limit` sessions. The survey takes seconds, longer than others may be kept from writing,
 * so it is made without the write lock. It is used if nobody has written since; else the chosen are looked at again.
 */
export function requeueZeroMarkers(db: Database.Database, { limit, undoFile, dbPath, onSurvey }: RequeueOptions) {
  const version = (): unknown => db.pragma('data_version', { simple: true });
  const look = db.transaction((only?: string[]) => ({ ...surveyZeroMarkers(db, only), version: version() }));
  let survey = look();
  onSurvey(survey.counts);
  const chosen = survey.targets.slice(0, limit);
  const read = db.prepare('SELECT * FROM main.extraction_log WHERE session_id = ?');
  const remove = db.prepare('DELETE FROM main.extraction_log WHERE session_id = ?');
  const attempt = (isLast: boolean) => withUndoFile(undoFile, (write) => db.transaction(() => {
    const started = Date.now();
    const judgedUnderLock = version() !== survey.version;
    if (judgedUnderLock && !isLast) return null;
    const targets = new Set(judgedUnderLock ? surveyZeroMarkers(db, chosen).targets : survey.targets);
    const markers = chosen.filter((sid) => targets.has(sid)).map((sid) => read.get(sid) as Record<string, unknown>);
    if (markers.length > 0) write({ kind: UNDO_KIND, version: 1, db: dbPath, applied_at: new Date().toISOString(), count: markers.length }, markers);
    for (const marker of markers) remove.run(marker.session_id);
    return { chosen: chosen.length, removed: markers.length, lockedMs: Date.now() - started, judgedUnderLock };
  }).immediate());
  for (let looks = 1; chosen.length > 0; looks++) {
    const done = attempt(looks === LOOKS);
    if (done) return done;
    survey = look(chosen);
  }
  return { chosen: 0, removed: 0, lockedMs: 0, judgedUnderLock: false };
}

/** Put markers back where there is none: a session that was claimed or extracted since stays as it is. */
export function restoreZeroMarkers(db: Database.Database, undoFile: string): { restored: number; of: number } {
  const { rows } = readUndoFile<Record<string, unknown>>(undoFile, UNDO_KIND, [1], (row) =>
    typeof row.session_id === 'string' && typeof row.processed_at === 'string' && row.extracted === 0 && row.saved === 0);
  const columns = columnsOf(db, 'extraction_log');
  const restore = db.transaction(() => rows.filter((row) => {
    const known = Object.fromEntries(Object.entries(row).filter(([column]) => columns.includes(column)));
    return insertRow(db, 'main.extraction_log', known, 'ON CONFLICT(session_id) DO NOTHING').changes > 0;
  }).length);
  return { restored: restore.immediate(), of: rows.length };
}
