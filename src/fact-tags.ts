import type Database from 'better-sqlite3';
import { parseTags, rowToFact } from './fact-db.js';
import { projectsSeenFrom } from './project-canon.js';
import type { Fact } from './types.js';

/**
 * Labels that people give to facts. The model puts facts into domains and categories, which nobody else can change;
 * nothing but the program of a person writes tags, and they stay when a fact is classified or embedded again.
 */
export const MAX_TAG_LENGTH = 64; // configurable-ok: a label, not a sentence
export const MAX_TAGS_PER_FACT = 32; // configurable-ok

/** Two spellings of one tag have the same key: case, the Unicode form and the kind of white space do not count. */
export function tagKey(tag: string): string {
  const known = keys.get(tag);
  if (known !== undefined) return known;
  const key = tag.normalize('NFC').trim().replace(/\s+/g, '-').toLowerCase();
  if (keys.size >= 10_000) keys.clear();
  keys.set(tag, key);
  return key;
}
/** Tens of thousands of facts bear the same few hundred tags. */
const keys = new Map<string, string>();

/** What is stored for a tag that somebody typed, or null when it cannot be one: letters, digits and - _ . / :, and no marks that some scripts put on letters. */
export function normalizeTag(typed: string): string | null {
  const tag = typeof typed === 'string' ? tagKey(typed) : '';
  return tag.length <= MAX_TAG_LENGTH && /^[\p{L}\p{N}\-_./:]+$/u.test(tag) ? tag : null;
}
const invalid = (typed: string): Error => new Error(`invalid tag: ${JSON.stringify(typed)}`);
function usable(typed: string[]): string[] {
  const tags = typed.map(normalizeTag);
  const wrong = tags.indexOf(null);
  if (wrong >= 0) throw invalid(typed[wrong]);
  return [...new Set(tags as string[])];
}

/** Whether tags are all, or any, of the wanted ones, which are keys. */
export function hasTags(tags: readonly string[], wanted: readonly string[], match: 'all' | 'any' = 'all'): boolean {
  const keys = new Set(tags.map(tagKey));
  return match === 'any' ? wanted.some((key) => keys.has(key)) : wanted.every((key) => keys.has(key));
}

/** The tags of a fact. Throws when there is no such fact. */
export function getFactTags(db: Database.Database, factId: string): string[] {
  const row = db.prepare('SELECT tags FROM facts WHERE id = ?').get(factId) as { tags: string | null } | undefined;
  if (!row) throw new Error(`fact not found: ${factId}`);
  return parseTags(row.tags);
}

/** They are read with the write lock held, so that what another process adds or takes off at the same moment counts too. */
function change(db: Database.Database, factId: string, to: (tags: string[]) => string[]): string[] {
  return db.transaction(() => {
    const before = getFactTags(db, factId);
    const after = to(before);
    if (JSON.stringify(after) === JSON.stringify(before)) return before;
    if (after.length > Math.max(before.length, MAX_TAGS_PER_FACT)) throw new Error(`too many tags on ${factId}: ${after.length} > ${MAX_TAGS_PER_FACT}`);
    db.prepare('UPDATE facts SET tags = ? WHERE id = ?').run(after.length > 0 ? JSON.stringify(after) : null, factId);
    return after;
  }).immediate();
}

/** Add tags, all or none: with one that cannot be a tag, or too many of them, nothing changes. */
export function addFactTags(db: Database.Database, factId: string, typed: string[]): { tags: string[]; added: string[] } {
  let added = usable(typed);
  const tags = change(db, factId, (before) => {
    added = added.filter((tag) => !hasTags(before, [tag]));
    return [...before, ...added];
  });
  return { tags, added };
}

/** Take tags off. The ones that were not there are named. */
export function removeFactTags(db: Database.Database, factId: string, typed: string[]): { tags: string[]; removed: string[]; absent: string[] } {
  const keys = new Set(typed.map(tagKey));
  let before: string[] = [];
  const tags = change(db, factId, (there) => (before = there).filter((tag) => !keys.has(tagKey(tag))));
  return { tags, removed: before.filter((tag) => !tags.includes(tag)), absent: [...keys].filter((key) => !hasTags(before, [key])) };
}

/** Give a fact these tags and no others. */
export const setFactTags = (db: Database.Database, factId: string, typed: string[]): string[] => {
  const tags = usable(typed);
  return change(db, factId, () => tags);
};

/** Conditions for the facts with tags that a session in `project` sees (all without one), and the values for them. The plus sign keeps SQLite in the index of the tags. */
function tagged(db: Database.Database, project: string | undefined): { where: string; projects: string | null } {
  return {
    where: `tags IS NOT NULL AND +is_active = 1 AND (:projects IS NULL OR scope_type = 'global' OR scope_project IN (SELECT value FROM json_each(:projects)))`,
    projects: project ? JSON.stringify(projectsSeenFrom(db, project)) : null,
  };
}

/** The tags in use with the number of facts that have them, the most used first and then in the order of `locale`. */
export function listTags(db: Database.Database, { project, locale }: { project?: string; locale?: string } = {}): Array<{ tag: string; count: number }> {
  const { where, projects } = tagged(db, project);
  const counts = new Map<string, { tag: string; count: number }>();
  for (const [stored, facts] of db.prepare(`SELECT tags, COUNT(*) FROM facts WHERE ${where} GROUP BY tags`).raw().all({ projects }) as Array<[string, number]>) {
    for (const [key, tag] of new Map(parseTags(stored).map((spelled) => [tagKey(spelled), spelled]))) {
      const known = counts.get(key) ?? { tag, count: 0 };
      counts.set(key, { ...known, count: known.count + facts });
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, locale));
}

/** The facts with all of these tags, or any of them, the last changed first. */
export function findFactsByTags(
  db: Database.Database, typed: string[], { project, match = 'all', limit = 50 }: { project?: string; match?: 'all' | 'any'; limit?: number } = {},
): Fact[] {
  const wanted = [...new Set(typed.map(tagKey))];
  if (wanted.length === 0) return [];
  const inUse = db.prepare('SELECT DISTINCT tags FROM facts WHERE tags IS NOT NULL').pluck().all() as string[];
  const wrong = typed.find((tag) => !normalizeTag(tag) && !inUse.some((stored) => hasTags(parseTags(stored), [tagKey(tag)])));
  if (wrong !== undefined) throw invalid(wrong);
  const { where, projects } = tagged(db, project);
  const lists = JSON.stringify(inUse.filter((stored) => hasTags(parseTags(stored), wanted, match)));
  // A cross join: from the lists to the facts, whatever the statistics say.
  return (db.prepare(`
    SELECT f.* FROM json_each(:lists) AS list CROSS JOIN facts f ON f.tags = list.value WHERE ${where} ORDER BY julianday(updated_at) DESC, f.id LIMIT :limit`)
    .all({ projects, lists, limit: Math.max(1, Math.min(limit, 500)) }) as Array<Record<string, unknown>>).map(rowToFact);
}
