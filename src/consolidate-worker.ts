import type Database from 'better-sqlite3';
import {
  adoptOldPosition, backoff, consolidateHealthPath, healthAfter, leaveOldPosition, loadConsolidateHealth, saveConsolidateHealth, type ConsolidateFailure,
} from './consolidate-health.js';
import { consolidateAllPending, type ConsolidationRun } from './consolidator.js';
import { initDatabase } from './db.js';
import { KoreanRestoreError, restoreKoreanOncePerVersion } from './fact-kr-restore.js';
import { ownVersion } from './proc.js';
import { head, messageOf, oneLine } from './text.js';

type Log = (line: string) => void;
/** An error as part of a line. */
const inLine = (error: unknown): string => head(oneLine(messageOf(error)), 300);

/** What a run has to say. An error is said whether or not the model was asked: a run that fails before that would leave no trace. */
function report(run: ConsolidationRun, log: Log): void {
  if (run.haikuCalls > 0 || run.merged > 0) {
    log(`worker: processed=${run.processed} haiku=${run.haikuCalls} merged=${run.merged} contradictions=${run.contradictions} `
      + `evolutions=${run.evolutions} rewritten=${run.rewrites} kr_missing=${run.rewritesWithoutKorean}`
      + `${run.changedPairs > 0 ? ` changed_pairs=${run.changedPairs}` : ''} cursor=${JSON.stringify(run.position)}`);
  }
  if (run.cappedSearches > 0) {
    log(`worker: WARN knn_cap_reached=${run.cappedSearches} — that many searches stopped at the KNN limit with neighbours possibly unread`);
  }
  if (run.withoutContentTime > 0) {
    log(`worker: WARN no_content_time=${run.withoutContentTime} — facts.content_at was not there and could not be added, so that many pairs were ordered by creation time`);
  }
  if (run.lastError) {
    const { factId, kind, message, held } = run.lastError;
    log(`worker: ERROR fact=${factId} kind=${kind} msg=${inLine(message)}${held ? '' : ' (skipped past after repeated rejections)'}`);
  }
}

/** Their file is only a help to older versions, so failing to write it is not a failed run. */
function tellOldVersions(db: Database.Database, log: Log): void {
  try {
    leaveOldPosition(db);
  } catch (error) {
    log(`worker: cursor not written (${inLine(error)}) — versions up to 1.10.0 repeat this run`);
  }
}

/** Facts that older versions left without their Korean sentence get it back. That it fails is not a failed run. */
async function restoreKorean(db: Database.Database, version: string | null, log: Log): Promise<void> {
  try {
    const restored = await restoreKoreanOncePerVersion(db, version, async (text) => (await import('./embeddings.js')).generateEmbedding(text));
    if (!restored || restored.candidates === 0) return;
    const rest = restored.remaining > 0 ? ` (${restored.remaining} more on the next run)` : '';
    log(`worker: fact_kr restored=${restored.restored} of ${restored.candidates} rewritten facts without a Korean sentence${rest}`);
  } catch (error) {
    const again = error instanceof KoreanRestoreError && error.retry;
    log(`worker: fact_kr restore failed (${inLine(error)}) — ${again ? 'tried again on the next run' : 'not repeated for this version'}`);
  }
}

/**
 * One run of the consolidation worker, whose lock the caller holds. It is started with its output ignored: what is not
 * in its log or in the health record is not seen by anybody. Runs that keep ending stuck at the same place are spaced
 * out by that record instead of starting with every session.
 */
export async function runConsolidation(log: Log): Promise<void> {
  const version = ownVersion();
  const now = new Date();
  const { value: health, problem } = loadConsolidateHealth();
  if (problem) log(`worker: health record unreadable (${inLine(problem)}) — the failure count starts over`);
  const wait = backoff(health, now, version);
  if (wait === 'running') {
    // Not in the log: a line for every start would bury the ones that say why.
    console.log(`fact-consolidate: not run — ${health!.consecutiveFailures} runs in a row ended on a failure; next attempt at ${health!.nextAttemptAt} (remove ${consolidateHealthPath()} to retry now)`);
    return;
  }
  if (wait === 'unbelievable') {
    log(`worker: recorded next attempt ${health!.nextAttemptAt} is further ahead of the clock than the longest wait (6 h) — not waited for, running now`);
  }

  let db: Database.Database | undefined;
  let progressed = false;
  let failure: ConsolidateFailure | null = null;
  try {
    db = initDatabase();
    const unusable = adoptOldPosition(db);
    if (unusable) log(`worker: cursor file unusable (${inLine(unusable)}) — starting from the beginning`);
    const run = await consolidateAllPending(db);
    progressed = run.processed > 0;
    report(run, log);
    if (progressed) tellOldVersions(db, log);
    if (run.lastError?.held) failure = run.lastError;
    else await restoreKorean(db, version, log);
  } catch (error) {
    log(`worker: FATAL ${inLine(error)}`);
    failure = { factId: null, kind: 'fatal', message: messageOf(error) };
  } finally {
    db?.close();
  }

  const next = healthAfter(health, { progressed, failure }, new Date(), version);
  try {
    saveConsolidateHealth(next);
  } catch (error) {
    log(`worker: health record not written (${inLine(error)})`);
  }
  if (next) {
    log(`worker: held consecutive_failures=${next.consecutiveFailures} since=${next.firstFailureAt} next_attempt=${next.nextAttemptAt ?? 'next start'}`);
  }
}
