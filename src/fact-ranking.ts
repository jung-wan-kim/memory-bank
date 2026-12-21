import type Database from 'better-sqlite3';
import { l2DistanceToSimilarity } from './db.js';
import { searchFactsFiltered, type FilteredFactSearch } from './fact-db.js';
import { analyzeWords, matchTurn } from './passage-search.js';

/**
 * Facts for a query that someone wrote (search_facts, ask_avatar, the facts under a search answer ...).
 *
 * The nearest vectors propose, and the words of the query have a say in the order: names of tools, files and
 * people are what such a query is mostly made of, and the similarity of this model hardly tells one name from
 * another. The words are judged as in the conversation search (passage-search.ts), over both languages a fact is
 * stored in. The similarity weighs more than it does there: a fact is one sentence, so its vector is about the
 * same thing as the sentence. Measured on 236 facts with two queries each (docs/bench/2026-12-22-passages.md).
 *
 * Not for looking up a fact by another fact (consolidation, relations) or by a prompt: the prompt hook's
 * selection (inject-select.ts) has a benchmark and decisions of its own.
 */
const SIMILARITY_WEIGHT = 30; // configurable-ok: measured, 20 to 50 rank the same
/** Hits that take part in the order. 50, 100 and 200 rank the same. */
const POOL = 100; // configurable-ok: measured

export function searchFactsForQuery(
  db: Database.Database,
  query: string,
  embedding: number[],
  opts: Omit<FilteredFactSearch, 'pool'>,
): ReturnType<typeof searchFactsFiltered> {
  const found = searchFactsFiltered(db, embedding, { ...opts, pool: POOL });
  const words = analyzeWords(db, query);
  const korean = new Map((db.prepare('SELECT id, fact_kr FROM facts WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(found.results.map((hit) => hit.fact.id))) as Array<{ id: string; fact_kr: string | null }>)
    .map((row) => [row.id, row.fact_kr ?? '']));
  const ranked = found.results.map((hit) => {
    const { id, fact } = hit.fact;
    const match = matchTurn(words, { project: '', userMessage: fact, assistantMessage: korean.get(id) ?? '' });
    return { hit, score: match.words + SIMILARITY_WEIGHT * l2DistanceToSimilarity(hit.distance) };
  });
  // Stable: facts the words do not tell apart keep the order of their distance.
  ranked.sort((a, b) => b.score - a.score);
  return { ...found, results: ranked.slice(0, opts.limit ?? 5).map(({ hit }) => hit) };
}
