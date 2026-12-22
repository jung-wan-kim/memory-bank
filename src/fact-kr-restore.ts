import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { setFactKorean } from './fact-db.js';
import { factKrRejectReason } from './fact-validity.js';
import { readJson, replaceFile } from './files.js';
import { getIndexDir } from './paths.js';
import { secretRejectReason } from './secret-scan.js';
import { isLocked } from './sql.js';
import { messageOf } from './text.js';

type Embed = (text: string) => Promise<number[]>;

/** Facts in one pass, each of which costs an embedding. */
export const KOREAN_RESTORE_LIMIT = 200; // configurable-ok
const NO_KOREAN = `trim(coalesce(fact_kr, '')) = ''`;

/**
 * Give facts that were rewritten without a Korean sentence the one that their new sentence already has: the fact that
 * was merged into them is still there, switched off, with the Korean sentence of exactly that sentence. Older
 * versions did not take it along, and Korean queries no longer found the fact. Nothing is translated here.
 */
export async function restoreKoreanFromMergedFacts(db: Database.Database, embed: Embed, { limit = KOREAN_RESTORE_LIMIT }: { limit?: number } = {}) {
  const candidates = db.prepare(`
    SELECT id, fact, scope_type AS scopeType, scope_project AS scopeProject FROM facts f
    WHERE is_active = 1 AND ${NO_KOREAN} AND EXISTS (SELECT 1 FROM fact_revisions r WHERE r.fact_id = f.id AND r.new_fact = f.fact)
    ORDER BY id`).all() as Array<{ id: string; fact: string; scopeType: string; scopeProject: string | null }>;
  // The two sentences are a pair only in a fact that was never rewritten. Older versions noted a rewrite under the id
  // of the fact it replaced, so a sentence that a revision of any other fact wrote is not trusted either.
  const pairOf = db.prepare(`
    SELECT fact_kr FROM facts d
    WHERE fact = @fact AND scope_type = @scopeType AND scope_project IS @scopeProject AND is_active = 0 AND NOT ${NO_KOREAN}
      AND NOT EXISTS (SELECT 1 FROM fact_revisions r WHERE r.fact_id = d.id)
      AND NOT EXISTS (SELECT 1 FROM fact_revisions r WHERE r.new_fact = @fact AND r.fact_id <> @id)
    ORDER BY created_at DESC, id DESC LIMIT 1`).pluck();
  const restorable = candidates.flatMap((candidate) => {
    const korean = pairOf.get(candidate) as string | undefined;
    return korean === undefined || factKrRejectReason(korean) || secretRejectReason(korean) ? [] : [{ ...candidate, korean }];
  });
  const isAsRead = db.prepare(`SELECT 1 FROM facts WHERE id = ? AND fact = ? AND is_active = 1 AND ${NO_KOREAN}`);
  let restored = 0;
  for (const { id, fact, korean } of restorable.slice(0, limit)) {
    const vector = await embed(korean);
    db.transaction(() => {
      if (!isAsRead.get(id, fact)) return;
      setFactKorean(db, id, korean, vector);
      restored++;
    }).immediate();
  }
  return { candidates: candidates.length, restored, remaining: restorable.slice(limit).length };
}

export const koreanRestoreStatePath = (): string => path.join(getIndexDir(), 'state', 'fact-kr-restore.json');

/** Failures in a row after which a version of the plugin gives up: each try reads every revision and writes a log line. */
export const KOREAN_RESTORE_MAX_FAILED_PASSES = 3; // configurable-ok

/** `retry`: whether the next call tries again. */
export class KoreanRestoreError extends Error {
  constructor(message: string, public readonly retry: boolean) { super(message); }
}

interface State { pluginVersion: string | null; at: string; remaining?: number; error?: string; failedPasses?: number }

function lastPass(pluginVersion: string | null): State | null {
  try {
    const state = readJson<State>(koreanRestoreStatePath());
    return state?.pluginVersion === pluginVersion ? state : null;
  } catch {
    return null; // unreadable: as if it had not run
  }
}

function notePass(state: Omit<State, 'at'>): void {
  fs.mkdirSync(path.dirname(koreanRestoreStatePath()), { recursive: true });
  replaceFile(koreanRestoreStatePath(), `${JSON.stringify({ at: new Date().toISOString(), ...state }, null, 2)}\n`);
}

/**
 * The consolidation worker's way in. One pass to the end is enough for a version of the plugin: null when there is
 * nothing to do any more. A pass that throws is tried again; that another process held the write lock is no failure.
 */
export async function restoreKoreanOncePerVersion(db: Database.Database, pluginVersion: string | null, embed: Embed, options: { limit?: number } = {}) {
  const last = lastPass(pluginVersion);
  // The first versions of the file did not count: an error without a number is one failure.
  const counted = Number.isInteger(last?.failedPasses) && last!.failedPasses! >= 0 ? last!.failedPasses! : 1;
  const failures = last?.error === undefined ? 0 : counted;
  if (failures >= KOREAN_RESTORE_MAX_FAILED_PASSES || (last?.remaining === 0 && last.error === undefined)) return null;
  try {
    const result = await restoreKoreanFromMergedFacts(db, embed, options);
    notePass({ pluginVersion, ...result });
    return result;
  } catch (error) {
    const failedPasses = failures + (isLocked(error) ? 0 : 1);
    try { notePass({ pluginVersion, error: messageOf(error), failedPasses }); } catch { /* the failure of the pass is the one to report */ }
    throw new KoreanRestoreError(messageOf(error), failedPasses < KOREAN_RESTORE_MAX_FAILED_PASSES);
  }
}
