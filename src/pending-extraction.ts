/**
 * Which sessions still have something to extract. The backfill picks its sessions with this query, session start asks it
 * whether to start the backfill, and a claim (extraction-claim.ts) judges a row by the same conditions.
 */
import path from 'node:path';
import { INSTALL_DIR, packageAt } from './proc.js';

/** What extraction_log.extracted says when it is not a number of facts. From PERMANENT up the session is finished. */
export const EXTRACTION_STATE = {
  /** It had facts before this table existed. */
  SEED: -1,
  /** Given up after MAX_INTERNAL_RETRIES attempts. */
  PERMANENT: -2,
  /** `claim_owner` is at work until the lease ends; `saved` counts the attempts before this one. */
  CLAIMED: -3,
  /** To be tried again; `saved` counts the attempts so far. */
  RETRIABLE_INTERNAL: -4,
  /** The user opted the session out. Nothing changes this row again. */
  EXCLUDED: -5,
} as const;

/** Attempts that end with a fault of ours, or with the death of the process. A provider's outage is not one. */
export const MAX_INTERNAL_RETRIES = 3; // configurable-ok: older builds that share the database have the same number

/** A claim that has not been renewed for this long is a dead process's. The longest wait between two renewals is far below (llm.ts). */
export const CLAIM_LEASE_MINUTES = 30; // configurable-ok: older builds that share the database have the same number

const { PERMANENT, CLAIMED, RETRIABLE_INTERNAL } = EXTRACTION_STATE;

/** Was it in the last minutes? A time nobody can read was not, and neither was one from a clock that was ahead. */
const isRecent = (time: string, minutes: number): string =>
  `COALESCE(datetime(${time}) > datetime('now', '-${minutes} minutes') AND datetime(${time}) <= datetime('now', '+1 minute'), 0)`;

/** Its owner may be alive. */
export const isHeld = (row: string): string => `(${row}.extracted = ${CLAIMED} AND ${isRecent(`${row}.processed_at`, CLAIM_LEASE_MINUTES)})`;

/** A failure with an attempt to spare, or a claim whose owner is gone. */
export const isUnfinished = (row: string): string =>
  `(${row}.extracted = ${RETRIABLE_INTERNAL} AND ${row}.saved < ${MAX_INTERNAL_RETRIES} OR ${row}.extracted = ${CLAIMED} AND NOT ${isHeld(row)})`;

export interface ExtractionConfig {
  minExchanges: number;
  /** Folders whose conversations are not extracted. When none is named it is those of this plugin's own checkouts. */
  excludeProjects: string[];
  /** With a turn in these last minutes (0: none) a session is in use, and left to its own SessionEnd. */
  quietMinutes?: number;
}

/** A whole number within its bounds, or the default. What is not one never gets into the SQL. */
function whole(value: unknown, [min, fallback, max]: readonly [number, number, number]): number {
  const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value as number;
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}
const MIN_EXCHANGES = [1, 2, 1000] as const; // configurable-ok: sessions of one turn are mostly automated and yield nothing
const QUIET_MINUTES = [0, 60, 7 * 24 * 60] as const; // configurable-ok

export function getExtractionConfig(): ExtractionConfig {
  const excluded = process.env.BACKFILL_EXCLUDE_PROJECTS ?? '';
  return {
    minExchanges: whole(process.env.BACKFILL_MIN_EXCHANGES, MIN_EXCHANGES),
    excludeProjects: excluded.split(',').map((folder) => folder.trim().replace(/\/+$/, '')).filter(Boolean),
    quietMinutes: whole(process.env.BACKFILL_QUIET_MINUTES, QUIET_MINUTES),
  };
}

/** Is the folder in a checkout of this plugin? Sessions there look at the memory: what they say of it would be remembered and looked at again. */
function isInOwnCheckout(folder: string): boolean {
  const repositoryAt = (dir: string): string | undefined => JSON.stringify(packageAt(dir)?.repository);
  const own = repositoryAt(INSTALL_DIR);
  let dir = folder;
  while (repositoryAt(dir) !== own && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return own !== undefined && repositoryAt(dir) === own;
}

/** Is this folder one of those whose conversations are not extracted, or inside one? */
export function isExcludedProjectPath(
  project: string | null | undefined,
  { excludeProjects }: Pick<ExtractionConfig, 'excludeProjects'> = getExtractionConfig(),
): boolean {
  if (excludeProjects.length === 0) return !!project && path.isAbsolute(project) && isInOwnCheckout(project);
  return excludeProjects.some((folder) => `${project}/`.startsWith(`${folder}/`));
}

/**
 * The sessions with something to extract, or that one session if it has: `sid`, `ts` (its last turn) and `n` (its turns
 * that count: of the main conversation, outside the folders the setting names). Callers add the order and the limit.
 *
 * A finished session is among them when the log knows another number of its rows or another last one. The turns are read
 * only of the sessions that are left after a look at the session index and the log: most columns are behind the text.
 */
export function pendingExtractionCoreQuery(cfg: ExtractionConfig, { sessionId }: { sessionId?: string } = {}): { sql: string; params: string[] } {
  const enough = `COUNT(*) >= ${whole(cfg.minExchanges, MIN_EXCHANGES)}`;
  const quietMinutes = whole(cfg.quietMinutes, QUIET_MINUTES);
  const sql = `
    SELECT e.session_id AS sid, MAX(e.timestamp) AS ts, COUNT(*) AS n
    FROM (
      -- a log without the columns seen_... takes the NULLs of this one below: nobody wrote down what was read
      SELECT session_id, COUNT(*) AS indexed, MAX(rowid) AS last, NULL AS seen_exchanges, NULL AS seen_last FROM exchanges
      WHERE session_id ${sessionId === undefined ? 'IS NOT NULL' : '= ?'} GROUP BY session_id HAVING ${enough}
    ) s
    LEFT JOIN extraction_log l ON l.session_id = s.session_id
    CROSS JOIN exchanges e ON e.session_id = s.session_id
    WHERE (l.session_id IS NULL OR ${isUnfinished('l')} OR l.extracted >= ${PERMANENT} AND (
        SELECT s.indexed <> seen_exchanges OR (SELECT id FROM exchanges WHERE rowid = s.last) <> seen_last
        FROM extraction_log x WHERE x.session_id = s.session_id))
      AND +e.is_sidechain = 0
      ${cfg.excludeProjects.map(() => `AND COALESCE(instr(e.cwd || '/', ? || '/'), 0) <> 1`).join(' ')}
    GROUP BY e.session_id
    HAVING ${enough}
      ${quietMinutes ? `AND MAX(${isRecent('e.timestamp', quietMinutes)}) = 0` : ''}
      AND NOT EXISTS (SELECT 1 FROM exchanges own WHERE own.session_id = e.session_id AND own.cwd LIKE '%/memory-bank-llm')`;
  return { sql, params: [...(sessionId === undefined ? [] : [sessionId]), ...cfg.excludeProjects] };
}
