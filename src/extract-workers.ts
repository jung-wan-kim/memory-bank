/**
 * The two detached programs that extract facts: for the session that has just ended (scripts/fact-extract-worker.js) and
 * for the sessions that were left (scripts/backfill-extract-worker.js). Nobody waits for either, so what happened to a
 * session is a line in the log and never an exit code.
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { initDatabase } from './db.js';
import { finishHistoricSessions } from './extraction-claim.js';
import {
  classifyExtractionFailure, describeReasons, runFactExtraction,
  type ExtractionFailureKind, type ExtractionRunResult, type SkipReason,
} from './fact-extractor.js';
import { getIndexDir } from './paths.js';
import { getExtractionConfig, pendingExtractionCoreQuery } from './pending-extraction.js';
import { takeLock } from './pid-lock.js';
import { markSessionExcluded, stageSessionExclusion } from './session-exclusion.js';
import { preindexSession, type PreindexResult } from './session-preindex.js';
import { messageOf } from './text.js';

type Log = (line: string) => void;

/** How a session that yielded nothing is reported: `label`, the reason, what it means, and what the backfill counts it as. */
interface Report { label: string; note: string; counts?: 'transient' | 'handoff' | 'budget'; needsAttention?: boolean }

const SKIPPED: Record<SkipReason, Report> = {
  excluded_marker: { label: 'SKIPPED', note: '사용자 제외 표식' },
  excluded_project: { label: 'SKIPPED', note: '추출에서 뺀 프로젝트, 정상 제외' },
  no_new_exchanges: { label: 'SKIPPED', note: '지난 추출 뒤 새 대화 없음, 다시 추출하지 않음' },
  not_indexed: { label: 'SKIPPED', note: '색인된 대화 0건, 완료 마커를 쓰지 않음: 색인된 뒤 backfill 이 처리' },
  claim_not_acquired: { label: 'SKIPPED', note: '다른 러너가 처리 중이거나 먼저 끝냄', counts: 'handoff' },
  claim_error: {
    label: 'ERROR', note: '선점 보류, 마커·재시도 예산은 그대로 · 런타임/DB 점검 필요', counts: 'transient', needsAttention: true,
  },
  retries_exhausted: {
    label: 'ERROR', note: '실패하거나 도중에 죽은 시도가 상한에 닿아 영구 제외 · 런타임/DB 점검 필요', counts: 'budget', needsAttention: true,
  },
};

const FAILED: Record<ExtractionFailureKind, Report> = {
  handoff: { label: 'HANDOFF', note: '다른 러너가 인수 — 실패 아님', counts: 'handoff' },
  provider_transient: { label: 'ERROR', note: '공급자 일시 실패 — 예산 미소모, 다음 run 재시도', counts: 'transient' },
  internal: { label: 'ERROR', note: '런타임/DB 점검 필요 — 예산 소모(반복 시 영구 제외)', counts: 'budget', needsAttention: true },
};

/** The numbers of a session that was extracted. The path comes last: there may be spaces in it. */
const numbersOf = ({ extracted, saved, truncated, rejectedSecrets, rejectedInvalid, scopeProject }: ExtractionRunResult): string =>
  `extracted=${extracted} saved=${saved}${truncated ? ` truncated=${truncated}` : ''}${rejectedSecrets ? ` rejected_secret=${rejectedSecrets}` : ''}`
  + `${rejectedInvalid ? ` rejected_invalid=${describeReasons(rejectedInvalid)}` : ''}${scopeProject ? ` scope_project=${scopeProject}` : ''}`;

export interface EndedSession {
  id: string | undefined;
  /** Where it ended. */
  project: string;
  /** Why it ended, for the log: SessionEnd often comes twice for one session. */
  reason?: string;
}

/**
 * Index the session, then extract it: otherwise conversations are indexed when the next session starts. One worker per
 * session: the claim in the database keeps the facts single, and the lock saves the second one the indexing.
 */
export async function extractEndedSession({ id, project, reason = '' }: EndedSession, log: Log): Promise<void> {
  if (!id) return log('worker: SESSION_ID not set, exiting');
  const why = /^[\w-]{1,40}$/.test(reason) ? reason : 'unknown';
  const name = createHash('sha256').update(id).digest('hex').slice(0, 32); // the id comes from outside: not into a file name as it is
  const lock = takeLock(path.join(getIndexDir(), 'extract-locks', `${name}.lock`), { text: `${process.pid}\n${new Date().toISOString()}\n${id}\n` });
  if (!lock.acquired && !lock.problem) {
    const holder = lock.holder ? `(pid ${lock.holder.pid})` : '';
    return log(`worker: SKIPPED (already_running) session=${id} reason=${why} — 같은 세션의 워커${holder}가 처리 중`);
  }
  try {
    log(`worker: extracting session=${id} project=${project} reason=${why}`);
    if (!lock.acquired) log(`worker: lock unavailable (${lock.problem}) session=${id} — 잠금 없이 진행(중복 추출은 DB claim 이 막는다)`);
    const indexing = await preindexSession(id);
    if (indexing.status === 'excluded_marker') {
      // Written down before the database is opened, which may fail: an opt-out must not be lost.
      attempt(() => stageSessionExclusion(id), (e) => log(`worker: ERROR (exclusion_not_staged) session=${id}: ${e}`));
    }
    log(`worker: preindex session=${id} status=${indexing.status}${indexing.status === 'failed' ? ` — ${indexing.error}` : ''}`);
    let db: Database.Database;
    try {
      db = await openDatabase();
    } catch (error) {
      return log(`worker: ERROR (db_open_failed) session=${id}: ${messageOf(error)} — DB 를 열지 못함(${OPEN_ATTEMPTS}회 시도). `
        + '선점 전이라 마커·재시도 예산은 그대로: 마커가 없는 세션이면 backfill 이 처리');
    }
    try {
      await extractIndexed(db, id, project, indexing, log);
    } finally {
      db.close();
    }
  } finally {
    if (lock.acquired) lock.release();
  }
}

/** Did it work? If not, `failed` hears why. */
function attempt(work: () => void, failed: (message: string) => void): boolean {
  try {
    work();
    return true;
  } catch (error) {
    failed(messageOf(error));
    return false;
  }
}

const OPEN_ATTEMPTS = 3; // configurable-ok
const OPEN_PAUSE_MS = 400; // configurable-ok

async function openDatabase(): Promise<Database.Database> {
  for (let n = 1; ; n++) {
    try {
      return initDatabase();
    } catch (error) {
      if (n === OPEN_ATTEMPTS) throw error;
    }
    await new Promise((resolve) => { setTimeout(resolve, OPEN_PAUSE_MS * n); });
  }
}

async function extractIndexed(db: Database.Database, id: string, project: string, indexing: PreindexResult, log: Log): Promise<void> {
  if (indexing.status === 'excluded_marker') {
    const marked = attempt(() => markSessionExcluded(db, id), (e) => log(`worker: ERROR (exclusion_not_persisted) session=${id}: ${e}`));
    if (marked) log(`worker: SKIPPED (excluded_marker) session=${id} — ${SKIPPED.excluded_marker.note}`);
    return;
  }
  // The index may hold only the beginning of a session that could not be indexed now. To extract that marks it as done.
  const partly = indexing.status === 'failed';
  if (partly && backfillWillTake(db, id) === true) {
    return log(`worker: SKIPPED (preindex_failed) session=${id} — 색인이 이 세션의 일부만 담고 있을 수 있어 추출하지 않음, `
      + '완료 마커를 쓰지 않음: 색인된 뒤 backfill 이 세션 전체를 처리');
  }
  const warn = (): void => {
    if (partly) log(`worker: WARN (preindex_failed) session=${id} — backfill 이 집을 세션이 아니어서 색인된 만큼만 추출: 나머지는 색인된 뒤에 추출`);
  };
  try {
    const result = await runFactExtraction(db, id, project);
    if (result.skipped !== 'not_indexed') warn();
    const { label, note } = result.skipped ? SKIPPED[result.skipped] : { label: '', note: '' };
    log(result.skipped ? `worker: ${label} (${result.skipped}) session=${id} — ${note}` : `worker: session=${id} ${numbersOf(result)}`);
  } catch (error) {
    warn();
    const kind = classifyExtractionFailure(error);
    const note = kind === 'provider_transient' ? `공급자 일시 실패 — 예산 미소모. ${whenAgain(backfillWillTake(db, id))}` : FAILED[kind].note;
    log(`worker: ${FAILED[kind].label} (${kind}) session=${id}: ${messageOf(error)} — ${note}`);
  }
}

/** Is the session one the backfill will take once it is quiet? What went wrong when that cannot be told. */
function backfillWillTake(db: Database.Database, sessionId: string): boolean | string {
  try {
    const { sql, params } = pendingExtractionCoreQuery({ ...getExtractionConfig(), quietMinutes: 0 }, { sessionId });
    return db.prepare(sql).get(...params) !== undefined;
  } catch (error) {
    return messageOf(error);
  }
}

function whenAgain(taken: boolean | string): string {
  if (taken === true) return '세션이 조용해지면 backfill 이 다시 처리';
  if (taken !== false) return `backfill 이 다시 집는지는 확인하지 못함(${taken})`;
  return 'backfill 이 집을 세션이 아님(주 교환 수 미달이거나 새 대화 없음): 이 세션의 다음 SessionEnd 전에는 다시 시도되지 않음';
}

interface PendingSession { sid: string; n: number }

function pendingSessions(db: Database.Database): PendingSession[] {
  const { sql, params } = pendingExtractionCoreQuery(getExtractionConfig());
  return db.prepare(`${sql} ORDER BY ts DESC`).all(...params) as PendingSession[];
}

/** The newest sessions, and for a quarter of the places any others: sessions that fail every time must not keep the rest from their turn. */
function sessionsForThisRun(pending: PendingSession[], max: number): PendingSession[] {
  const newest = Math.ceil(max * 0.75);
  const others = pending.slice(newest).map((session) => ({ session, place: Math.random() })).sort((a, b) => a.place - b.place);
  return [...pending.slice(0, newest), ...others.slice(0, max - newest).map(({ session }) => session)];
}

export async function backfillSessions(db: Database.Database, log: Log, { max, concurrency }: { max: number; concurrency: number }): Promise<void> {
  const marked = finishHistoricSessions(db);
  if (marked > 0) log(`seed: marked ${marked} already-extracted sessions`);
  const sessions = sessionsForThisRun(pendingSessions(db), max);
  log(`backfill-extract: ${sessions.length} sessions this run (concurrency ${concurrency})`);

  const counted = { transient: 0, handoff: 0, budget: 0 };
  let done = 0, saved = 0, needAttention = 0;
  const report = (sid: string, reason: string, { label, note, counts, needsAttention }: Report, message = ''): void => {
    log(`session ${sid}: ${label} (${reason})${message} — ${note}`);
    if (counts) counted[counts]++;
    if (needsAttention) needAttention++;
  };
  const queue = [...sessions];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let session; (session = queue.shift());) {
      const { sid, n } = session;
      try {
        const result = await runFactExtraction(db, sid, null, undefined, { claimVariant: 'worker' });
        saved += result.saved;
        if (result.skipped) report(sid, result.skipped, SKIPPED[result.skipped]);
        else if (result.saved || result.rejectedSecrets || result.rejectedInvalid) log(`session ${sid} (${n} exch): ${numbersOf(result)}`);
      } catch (error) {
        const kind = classifyExtractionFailure(error);
        report(sid, kind, FAILED[kind], ` ${messageOf(error)}`);
      }
      if (++done % 25 === 0) log(`progress: ${done}/${sessions.length} sessions, facts saved ${saved}`);
    }
  }));
  log(`backfill-extract: done this run (sessions ${done}, facts saved ${saved}`
    + (counted.transient ? `, transient-deferred ${counted.transient} — will retry next run` : '')
    + (counted.handoff ? `, handoff ${counted.handoff} — 다른 러너가 처리 중` : '')
    + (counted.budget ? `, budget-burned ${counted.budget} — 재시도 예산 소모(반복 시 영구 제외)` : '')
    + (needAttention ? `, INTERNAL failures ${needAttention} — 런타임/DB 점검 필요` : '') + ')');
}
