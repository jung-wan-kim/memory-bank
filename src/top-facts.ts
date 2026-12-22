import type Database from 'better-sqlite3';
import { rowToFact } from './fact-db.js';
import { projectsSeenFrom } from './project-canon.js';
import type { Fact } from './types.js';

/** So many of the facts of a session's beginning may be global ones. */
export const TOP_FACTS_GLOBAL_MAX = 3; // configurable-ok: MEMORY_BANK_KEY_FACTS_GLOBAL_MAX
export function topFactsGlobalMax(setting: string | undefined): number {
  const count = setting?.trim() ?? '';
  return /^\d+$/.test(count) ? Number(count) : TOP_FACTS_GLOBAL_MAX;
}

/**
 * The facts a session begins with: those of its project, then at most `globalMax` global ones. These never take the
 * place of the project's, and a place the project cannot fill stays empty.
 *
 * Within each part they are ordered by how often a fact was confirmed (up to 4 times: every merge counts as one, so it
 * grows with what is repeated), by how recently it changed (within 7, 30 or 90 days), and by whether it is of this very
 * folder. Nearly all facts were confirmed once, so the later one of two equals comes first, and then the id decides:
 * the same facts always make the same block.
 */
export function getTopFacts(db: Database.Database, project: string, limit = 10, { globalMax = TOP_FACTS_GLOBAL_MAX }: { globalMax?: number } = {}): Fact[] {
  const best = db.prepare(`
    SELECT rowid FROM facts
    WHERE +is_active = 1 AND scope_type = :type AND (:type = 'global' OR scope_project IN (SELECT value FROM json_each(:projects)))
    ORDER BY 3 * log2(min(max(COALESCE(consolidated_count, 0), 0), 4) + 1)
      + CASE WHEN julianday(:now) - julianday(updated_at) <= 7 THEN 5 WHEN julianday(:now) - julianday(updated_at) <= 30 THEN 3
             WHEN julianday(:now) - julianday(updated_at) <= 90 THEN 1 ELSE 0 END
      + CASE WHEN scope_project IN (SELECT value FROM json_each(:own)) THEN 2 ELSE 0 END DESC, julianday(updated_at) DESC, id
    LIMIT :places`).pluck();
  // Without a project a search sees all of them. A session without one has none.
  const [projects, own] = [true, false].map((family) => JSON.stringify(project ? projectsSeenFrom(db, project, family) : []));
  const ofType = (type: Fact['scope_type'], places: number): unknown[] =>
    (places > 0 ? best.all({ type, places, projects, own, now: new Date().toISOString() }) : []);
  const global = ofType('global', Math.min(globalMax, limit));
  const read = db.prepare('SELECT * FROM facts WHERE rowid = ?');
  return [...ofType('project', limit - global.length), ...global].map((rowid) => rowToFact(read.get(rowid) as Record<string, unknown>));
}
