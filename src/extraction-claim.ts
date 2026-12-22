/**
 * The right to extract a session, and what of the session is left to do: its row in extraction_log.
 *
 * SessionEnd (often twice within a minute) and the backfill can meet at one session. A run reads what was done and takes
 * the claim in one transaction, and from then on changes the row only while it still names this run. The completion is
 * written in the transaction that stores the facts. So a turn yields facts in one run, whichever way they meet
 * (test/extraction.test.ts goes through all of them).
 */
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { EXTRACTION_STATE, isHeld, isUnfinished, MAX_INTERNAL_RETRIES } from './pending-extraction.js';
import { isSessionExcluded } from './session-exclusion.js';
import { ensureColumns } from './sql.js';

const { SEED, PERMANENT, CLAIMED, RETRIABLE_INTERNAL, EXCLUDED } = EXTRACTION_STATE;

/** Another run has the session now. This one stops, and nothing was wrong with it. */
export class ClaimLostError extends Error {}
/** The user opted the session out while it was being extracted. */
export class SessionExcludedError extends Error {}

/** What was said once. The index has it several times when the archive was moved, and then `id` is that of the last. */
export interface Turn {
  id: string;
  user_message: string;
  assistant_message: string;
  cwd: string | null;
  project: string;
  coding_agent: string | null;
  archive_path: string;
  last_indexed: number | null;
  /** Digest of its text and the number of times it was said by then. With a longer answer it is another turn. */
  text: string;
  /** Digests of the id and the text of the rows that have it, by which builds up to 1.10 know a turn. */
  versions: string[];
  /** 'deferred': left out for want of model calls. */
  state: 'new' | 'deferred' | 'done';
}

/** What seen_versions holds: `versions` and `text` of the turns that are done and of those that are deferred. */
interface Seen { done: string[]; deferred: string[]; doneTexts: string[]; deferredTexts: string[] }

interface LogRow {
  processed_at: string;
  extracted: number;
  saved: number;
  dropped_batches: number | null;
  claim_owner: string | null;
  /** How many rows of the index `done` and `deferred` in seen_versions name. Builds up to 1.9 write the first without the second. */
  seen_exchanges: number | null;
  /** The id of the row that was indexed last: another one when a longer turn took the place of a row. */
  seen_last: string | null;
  seen_versions: string | null;
}

export interface SessionClaim {
  turns: Turn[];
  /** Keep it. Like `complete`, throws when it is lost or the session is opted out by now. */
  renew(): void;
  /** Everything but the deferred turns is done. To be called in the transaction that stores the facts. */
  complete(extracted: number, saved: number, droppedBatches: number): void;
  /** The attempt failed for a reason of ours. Returns how many have. */
  fail(): number;
  /** As if this run had not been there. */
  release(): void;
}

/** Why a session is not extracted now. */
export type NoClaim =
  | 'excluded_marker' | 'not_indexed'
  /** Another run has it, or finished it after the backfill chose it. */
  | 'claim_not_acquired'
  | 'no_new_exchanges'
  /** Attempts were made and none ended well: the last of them left its claim behind. */
  | 'retries_exhausted';

function prepareLog(db: Database.Database): void {
  ensureColumns(db, 'extraction_log', {
    dropped_batches: 'INTEGER NOT NULL DEFAULT 0', claim_owner: 'TEXT', seen_exchanges: 'INTEGER', seen_last: 'TEXT', seen_versions: 'TEXT',
  });
  // Builds up to 1.9 take over any row without a living claim. An opted-out session is not theirs to take.
  db.exec(`CREATE TRIGGER IF NOT EXISTS extraction_log_excluded BEFORE UPDATE OF extracted ON extraction_log
    WHEN OLD.extracted = ${EXCLUDED} AND NEW.extracted <> ${EXCLUDED} BEGIN SELECT RAISE(IGNORE); END`);
}

/**
 * Sessions that had facts before there was a log are done, or their facts would be stored twice. Only a log without a
 * row is a new one: later on, a fact with a turn of the session among its sources may have come from another device.
 */
export function finishHistoricSessions(db: Database.Database): number {
  if (db.prepare('SELECT 1 FROM extraction_log LIMIT 1').get()) return 0;
  return db.prepare(`
    INSERT OR IGNORE INTO extraction_log (session_id, processed_at, extracted, saved)
    SELECT s.session_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ${SEED}, ${SEED}
    FROM (SELECT DISTINCT session_id FROM exchanges WHERE session_id IS NOT NULL) s
    WHERE EXISTS (SELECT 1 FROM exchanges e WHERE e.session_id = s.session_id AND +e.id IN (
      SELECT source.value FROM facts, json_each(CASE WHEN json_valid(source_exchange_ids) THEN source_exchange_ids ELSE '[]' END) source))`).run().changes;
}

const digestOf = (...parts: string[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('base64url');

/** The turns of the session that are in the index now. */
function indexedTurns(db: Database.Database, sessionId: string): Turn[] {
  const rows = db.prepare(`SELECT id, user_message, assistant_message, cwd, project, coding_agent, archive_path, last_indexed
    FROM exchanges WHERE session_id = ? ORDER BY timestamp, last_indexed, id`).all(sessionId) as Turn[];
  const times = new Map<string, number>();
  const turns = new Map<string, Turn>();
  for (const row of rows) {
    const digest = digestOf(row.user_message, row.assistant_message);
    const time = (times.get(row.archive_path + digest) ?? 0) + 1;
    times.set(row.archive_path + digest, time);
    const text = `${digest}.${time}`;
    const before = turns.get(text);
    const versions = [...before?.versions ?? [], digestOf(row.id, row.user_message, row.assistant_message)];
    turns.set(text, { ...row, text, versions, last_indexed: before ? before.last_indexed : row.last_indexed });
  }
  return [...turns.values()];
}

/** Set the state of the turns by what the log says was read. Returns the texts it says are done: some may not be in the index now. */
function recall(turns: Turn[], prior: LogRow | undefined): Set<string> {
  const seen: Seen = { done: [], deferred: [], doneTexts: [], deferredTexts: [], ...JSON.parse(prior?.seen_versions ?? '{}') };
  // Builds up to 1.9 write down how many turns they read, and older ones not even that: the ones that were indexed first.
  const counted = prior?.seen_exchanges ?? null;
  const untold = counted !== null ? seen.done.length + seen.deferred.length < counted : prior !== undefined && prior.extracted >= SEED;
  const readBefore = new Set(!untold ? [] : [...turns].sort((a, b) => Number(a.last_indexed) - Number(b.last_indexed))
    .filter((turn, i) => (counted !== null ? i < counted : Number(turn.last_indexed) <= Date.parse(prior!.processed_at))));

  const [done, deferred] = [new Set([...seen.done, ...seen.doneTexts]), new Set([...seen.deferred, ...seen.deferredTexts])];
  const isIn = (known: Set<string>, { text, versions }: Turn): boolean => [text, ...versions].some((digest) => known.has(digest));
  for (const turn of turns) {
    turn.state = isIn(deferred, turn) ? 'deferred' : 'new';
    if (isIn(done, turn) || readBefore.has(turn)) turn.state = 'done';
  }
  return new Set(seen.doneTexts);
}

const isNew = (turn: Turn): boolean => turn.state === 'new';
const isDone = (turn: Turn): boolean => turn.state === 'done';
const isDeferred = (turn: Turn): boolean => turn.state === 'deferred';

/** What there is of a session: its turns in the index, the id of the row indexed last, and the texts the log says are done. */
interface Known { turns: Turn[]; last: string; doneTexts: Set<string> }

/** For the log: which turns are done and which are put off. Every other one is new to the next run. */
function seenOf({ turns, last, doneTexts }: Known, isRead: (turn: Turn) => boolean, isPutOff: (turn: Turn) => boolean) {
  const [read, putOff] = [turns.filter(isRead), turns.filter(isPutOff)];
  const seen: Seen = {
    done: read.flatMap((turn) => turn.versions), deferred: putOff.flatMap((turn) => turn.versions),
    // What was done stays so while it is not in the index: a rebuild empties that before it fills it again.
    doneTexts: [...new Set([...doneTexts, ...read.map((turn) => turn.text)])], deferredTexts: putOff.map((turn) => turn.text),
  };
  return { seen_exchanges: seen.done.length + seen.deferred.length, seen_last: last, seen_versions: JSON.stringify(seen) };
}

interface Taken extends Known { prior: LogRow | undefined; owner: string; readAt: string; attemptsBefore: number }

/** Decide and take, in one transaction: nobody changes the row between the look at it and the claim. */
function take(db: Database.Database, sessionId: string, variant: 'hook' | 'worker'): Taken | NoClaim {
  prepareLog(db);
  finishHistoricSessions(db);
  const prior = db.prepare(`SELECT *, ${isHeld('l')} AS held, ${isUnfinished('l')} AS unfinished FROM extraction_log l WHERE session_id = ?`)
    .get(sessionId) as (LogRow & { held: 0 | 1; unfinished: 0 | 1 }) | undefined;
  if (prior?.extracted === EXCLUDED) return 'excluded_marker';
  if (prior?.held) return 'claim_not_acquired';
  const turns = indexedTurns(db, sessionId);
  if (turns.length === 0) return 'not_indexed';
  const last = db.prepare('SELECT id FROM exchanges WHERE session_id = ? ORDER BY rowid DESC LIMIT 1').pluck().get(sessionId) as string;
  const known: Known = { turns, last, doneTexts: recall(turns, prior) };
  const finished = prior !== undefined && prior.extracted >= PERMANENT;
  if (variant === 'worker' && prior) {
    const indexed = turns.flatMap((turn) => turn.versions).length;
    const hasOtherRows = (prior.seen_exchanges ?? indexed) !== indexed || (prior.seen_last ?? last) !== last;
    if (finished ? !hasOtherRows : !prior.unfinished) return 'claim_not_acquired';
  }
  if (finished && !turns.some(isNew)) {
    // Rows may have been indexed again or removed. Unless the log says so, the backfill takes the session every time.
    db.prepare(`UPDATE extraction_log SET seen_exchanges = @seen_exchanges, seen_last = @seen_last, seen_versions = @seen_versions
      WHERE session_id = @sessionId`).run({ sessionId, ...seenOf(known, isDone, isDeferred) });
    return 'no_new_exchanges';
  }

  let attemptsBefore = 0; // new turns after a completion begin a new count
  if (prior?.extracted === RETRIABLE_INTERNAL) attemptsBefore = prior.saved;
  if (prior?.extracted === CLAIMED) attemptsBefore = prior.saved + 1; // its process died, and that was an attempt too
  const owner = randomUUID();
  const readAt = new Date().toISOString();
  db.prepare(`INSERT INTO extraction_log (session_id, processed_at, extracted, saved, claim_owner) VALUES (?, ?, ${CLAIMED}, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET processed_at = excluded.processed_at, extracted = excluded.extracted, saved = excluded.saved,
      claim_owner = excluded.claim_owner`).run(sessionId, readAt, attemptsBefore, owner);
  return { ...known, prior, owner, readAt, attemptsBefore };
}

/** What the owner of a claim can do with the row. */
function claimOf(db: Database.Database, sessionId: string, taken: Taken): SessionClaim {
  const { turns, prior, owner, readAt, attemptsBefore } = taken;
  const mine = `WHERE session_id = @sessionId AND extracted = ${CLAIMED} AND claim_owner = @owner`;
  /** The one way in which this run changes the row. False when the row is no longer its own. */
  const put = (change: Partial<LogRow>): boolean => {
    const columns = Object.keys(change).map((column) => `${column} = @${column}`).join(', ');
    return db.prepare(`UPDATE extraction_log SET ${columns} ${mine}`).run({ ...change, sessionId, owner }).changes === 1;
  };
  const putMine = (change: Partial<LogRow>): void => {
    if (isSessionExcluded(db, sessionId)) throw new SessionExcludedError('the user opted the session out');
    if (!put(change)) throw new ClaimLostError('another run has taken the session');
  };
  const now = (): string => new Date().toISOString();
  const hadNewTurns = turns.some(isNew);
  return {
    turns,
    renew: () => { db.transaction(putMine).immediate({ processed_at: now() }); },
    complete: (extracted, saved, droppedBatches) => putMine({
      processed_at: readAt, extracted, saved, claim_owner: null, dropped_batches: (prior?.dropped_batches ?? 0) + droppedBatches,
      ...seenOf(taken, (turn) => !isDeferred(turn), isDeferred),
    }),
    fail: () => {
      const attempts = attemptsBefore + 1;
      const isLast = attempts >= MAX_INTERNAL_RETRIES;
      put({
        processed_at: now(), extracted: isLast ? PERMANENT : RETRIABLE_INTERNAL, saved: isLast ? 0 : attempts, claim_owner: null,
        ...seenOf(taken, isDone, isLast ? (turn) => !isDone(turn) : isDeferred),
      });
      return attempts;
    },
    release: () => {
      if (!prior) {
        db.prepare(`DELETE FROM extraction_log ${mine}`).run({ sessionId, owner });
      } else if (prior.extracted >= SEED && hadNewTurns) {
        // The completion did not know these turns: the session waits for the backfill.
        put({ extracted: RETRIABLE_INTERNAL, saved: 0, claim_owner: null, ...seenOf(taken, isDone, isDeferred) });
      } else {
        put({ processed_at: prior.processed_at, extracted: prior.extracted, saved: prior.saved, claim_owner: prior.claim_owner });
      }
    },
  };
}

/**
 * Take the session. 'hook': it has just ended, so whatever is new in it is extracted. 'worker': it was chosen from the
 * list of sessions with something left, and somebody may have been quicker.
 */
export function claimSession(db: Database.Database, sessionId: string, variant: 'hook' | 'worker'): SessionClaim | NoClaim {
  const taken = db.transaction(take).immediate(db, sessionId, variant);
  if (typeof taken === 'string') return taken;
  const claim = claimOf(db, sessionId, taken);
  if (taken.attemptsBefore < MAX_INTERNAL_RETRIES) return claim;
  claim.fail();
  return 'retries_exhausted';
}
