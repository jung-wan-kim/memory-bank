import type Database from 'better-sqlite3';
import { rowToFact } from './fact-db.js';
import { EMBEDDING_VERSION } from './embedding-version.js';
import { analyzeWords, matchTurn } from './passage-search.js';
import { projectsSeenFrom } from './project-canon.js';
import { sentenceKey } from './text.js';
import type { Fact } from './types.js';
import { distanceTo, l2DistanceToSimilarity, nearest, storedVector, VEC0_KNN_K_MAX } from './vectors.js';

/** A fact is as near as the nearer of its vectors: that of its sentence and that of the sentence in Korean. */
const VECTORS = ['vec_facts', 'vec_facts_kr'] as const;
/** Which facts a search is about. The plus signs keep SQLite from looking them up by anything but their ids. */
const SCOPES = {
  all: '1',
  'in-scope': `(+scope_type = 'global' OR +scope_project IN (SELECT value FROM json_each(:projects)))`,
  'other-projects': `+scope_type = 'project' AND COALESCE(scope_project, '') NOT IN (SELECT value FROM json_each(:projects))`,
  global: `+scope_type = 'global'`,
  project: `+scope_type = 'project' AND +scope_project IN (SELECT value FROM json_each(:projects))`,
};

export interface FactSearch {
  /** The project the search is for; null: all of them. */
  project: string | null;
  /** Its facts and the global ones, or those of all others. */
  scope?: 'in-scope' | 'other-projects';
  /** Take the repository of the project for the project (default), or its folder alone. */
  scopeFamily?: boolean;
  limit?: number;
  /** The least similarity. */
  threshold?: number;
  /** A further condition: its category, its tags ... */
  filter?: (fact: Fact) => boolean;
  /** Facts with the same sentence are one hit, the nearest of them. */
  foldSameText?: boolean;
  /** Look at so many of the nearest facts at most, in each language. */
  maxCandidates?: number;
  /** For the bench: the facts there were at the moment it replays. */
  visibleId?: (id: string) => boolean;
}
export interface FactHit {
  fact: Fact;
  distance: number;
  /** The other facts with the same sentence, nearest first. */
  duplicateIds: string[];
}
/** `truncated`: there may be more, or nearer ones, behind the `examined` that were looked at. */
export interface FactHits { results: FactHit[]; examined: number; truncated: boolean }

/** The `k` nearest rows, and whether that is all there are. Rows a replay may not see do not count, as they were not there then. */
function rowsNear(db: Database.Database, table: string, vector: ArrayLike<number>, k: number, isThere?: (id: string) => boolean) {
  for (let wanted = isThere ? 4 * k : k; ; wanted *= 4) {
    const all = nearest(db, table, vector, Math.min(wanted, VEC0_KNN_K_MAX));
    const rows = isThere ? all.filter(({ id }) => isThere(id)) : all;
    const isAll = all.length < Math.min(wanted, VEC0_KNN_K_MAX);
    if (rows.length >= k || isAll || wanted >= VEC0_KNN_K_MAX) return { rows: rows.slice(0, k), isAll: isAll && rows.length <= k };
  }
}

/**
 * The facts nearest to any of the vectors. The index knows nothing of scopes and conditions, so it is asked for more
 * and more rows, until none of those behind them can be among the hits.
 */
function search(
  db: Database.Database, vectors: Array<ArrayLike<number>>, scope: keyof typeof SCOPES, projects: string[],
  { limit = 5, threshold = 0.85, filter = () => true, foldSameText = false, maxCandidates = VEC0_KNN_K_MAX, visibleId }: Partial<FactSearch>,
): FactHits {
  const most = Math.max(1, Math.min(Math.floor(maxCandidates), VEC0_KNN_K_MAX));
  const read = db.prepare(`
    SELECT * FROM facts WHERE id IN (SELECT value FROM json_each(:ids)) AND +is_active = 1 AND embedding_version = :version AND ${SCOPES[scope]}`);
  const values = { version: EMBEDDING_VERSION, ...(SCOPES[scope].includes(':projects') ? { projects: JSON.stringify(projects) } : {}) };
  const facts = new Map<string, Fact | null>();
  /** The fact of `ids[at]`, read with those that come after it; null when the search is not about it. */
  const factAt = (ids: string[], at: number): Fact | null => {
    if (!facts.has(ids[at])) {
      const some = ids.slice(at, at + (at === 0 ? 8 : 128)).filter((id) => !facts.has(id)); // most searches end with the first few
      for (const id of some) facts.set(id, null);
      for (const row of read.all({ ...values, ids: JSON.stringify(some) }) as Array<Record<string, unknown>>) facts.set(row.id as string, rowToFact(row));
    }
    return facts.get(ids[at])!;
  };

  const lists = vectors.flatMap((vector) => VECTORS.map((table) => ({ vector, table, rows: [] as Array<{ id: string; distance: number }>, isAll: false })));
  let open = lists;
  for (let k = Math.min(most, Math.max(4 * limit, 50)); ; k = Math.min(4 * k, most)) {
    for (const list of open) Object.assign(list, rowsNear(db, list.table, list.vector, k, visibleId));
    const distances = new Map<string, number>();
    for (const { id, distance } of lists.flatMap(({ rows }) => rows)) distances.set(id, Math.min(distance, distances.get(id) ?? Infinity));
    const near = [...distances].filter(([, distance]) => l2DistanceToSimilarity(distance) >= threshold).sort((a, b) => a[1] - b[1]);
    const ids = near.map(([id]) => id);

    const results: FactHit[] = [];
    const bySentence = new Map<string, FactHit>();
    for (const [at, [, distance]] of near.entries()) {
      if (results.length >= limit && !foldSameText) break;
      const fact = factAt(ids, at);
      if (!fact || !filter(fact)) continue;
      const key = foldSameText ? sentenceKey(fact.fact) : fact.id;
      const same = bySentence.get(key);
      if (same) same.duplicateIds.push(fact.id);
      else if (results.length < limit) {
        const hit = { fact, distance, duplicateIds: [] };
        results.push(hit);
        bySentence.set(key, hit);
      }
    }
    const worst = results.length >= limit ? results[limit - 1].distance : Infinity;
    // Behind these lists there can be a hit. The worst hit only gets nearer, so a list that is done stays so.
    open = lists.filter(({ rows, isAll }) => {
      const last = rows.at(-1)?.distance ?? 0;
      return !isAll && l2DistanceToSimilarity(last) >= threshold && last < worst;
    });
    if (open.length === 0 || k >= most) return { results, examined: distances.size, truncated: open.length > 0 };
  }
}

/** The facts nearest to a vector, nearest first. */
export function searchFactsFiltered(db: Database.Database, embedding: ArrayLike<number>, options: FactSearch): FactHits {
  const { project, scope = 'in-scope', scopeFamily = true } = options;
  return search(db, [embedding], project ? scope : 'all', project ? projectsSeenFrom(db, project, scopeFamily) : [], options);
}

/**
 * The facts of the same scope that are nearest to a fact, itself among them. It is compared in both languages: of two
 * facts that say the same, one written in Korean and one in English, only the Korean sentences are near each other.
 */
export function factsNearFact(db: Database.Database, { id, embedding, scope_type, scope_project }: Fact, limit: number, threshold: number): FactHits {
  const korean = storedVector(db, 'vec_facts_kr', id);
  const projects = scope_type === 'global' ? [] : projectsSeenFrom(db, scope_project ?? '', false);
  return search(db, [embedding!, ...(korean ? [korean] : [])], scope_type, projects, { limit, threshold });
}

/** The distance a search finds a fact at, or null when it has no vector of the model in use. */
export function factVectorDistance(db: Database.Database, factId: string, embedding: ArrayLike<number>): number | null {
  if (db.prepare('SELECT embedding_version FROM facts WHERE id = ?').pluck().get(factId) !== EMBEDDING_VERSION) return null;
  const distances = VECTORS.flatMap((table) => distanceTo(db, table, factId, embedding) ?? []);
  return distances.length > 0 ? Math.min(...distances) : null;
}

/** 20 to 50 rank the same. It weighs more than in the search of the turns: the vector of one sentence is about nothing else. */
const SIMILARITY_WEIGHT = 30; // configurable-ok: measured (docs/bench/2026-12-22-passages.md)
/** So many of the nearest take part in the order, however few are asked for. */
const POOL = 50; // configurable-ok: measured, 20 finds fewer and 100 no more

/**
 * Facts for a question that somebody wrote. The nearest vectors propose; the words of the question have a say in the
 * order, for it is mostly made of names, and by this model one name is as near as another. They are judged as in the
 * search of the turns, in both languages. Not for a fact that is compared with others, nor for a prompt, whose
 * selection has a bench of its own (inject-select.ts).
 */
export function searchFactsForQuery(db: Database.Database, query: string, embedding: ArrayLike<number>, options: FactSearch): FactHits {
  const { limit = 5 } = options;
  const found = searchFactsFiltered(db, embedding, { ...options, limit: Math.max(limit, POOL) });
  const words = analyzeWords(db, query);
  const korean = db.prepare('SELECT fact_kr FROM facts WHERE id = ?').pluck();
  const ranked = found.results.map((hit) => {
    const { words: score } = matchTurn(words, { project: '', userMessage: hit.fact.fact, assistantMessage: (korean.get(hit.fact.id) as string | null) ?? '' });
    return { hit, score: score + SIMILARITY_WEIGHT * l2DistanceToSimilarity(hit.distance) };
  });
  // Facts the words do not tell apart stay in the order of their distance.
  return { ...found, results: ranked.sort((a, b) => b.score - a.score).slice(0, limit).map(({ hit }) => hit) };
}
