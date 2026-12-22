import type Database from 'better-sqlite3';
import { factVectorDistance, searchFactsFiltered } from './fact-search.js';
import { saidOn, truncateFact } from './fact-text.js';
import { categoryLabel } from './fact-validity.js';
import { getRelatedFacts } from './ontology-db.js';
import { relationOf } from './related-format.js';
import type { Fact, OntologyRelation } from './types.js';
import { l2DistanceToSimilarity } from './vectors.js';

/**
 * Which facts the block of a prompt carries, and its text. The hook (inject-core.ts) and the replay bench
 * (bench/inject-replay.mjs) both run this code: a bench with a copy of it would measure the copy.
 */
export const TOP_K = 5; // configurable-ok: judged together with the margin
/**
 * How far above the similarity to unrelated text a fact has to be. The model puts every pair of texts into a narrow
 * band, so there is no absolute limit: related pairs were 0.047 to 0.123 above, unrelated ones 0.028 to 0.091 below,
 * long compound facts leaked in up to 0.045.
 */
export const BASELINE_MARGIN = 0.045; // configurable-ok: measured, see above
export const MAX_CONTEXT_FACTS = 8; // configurable-ok: the bench judged blocks of this size
export const BLOCK_CHAR_BUDGET = 1000; // configurable-ok: the bench judged blocks of this size
export const BLOCK_HEADER = '📌 관련 과거 결정:';
export const REL_SCORE_CAP = 30; // configurable-ok: the bench judged the gate with it

export interface InjectSelectOptions {
  /** Keep a SUPPORTS or INFLUENCES neighbour only this far above the baseline (null: keep all of them). */
  relMargin: number | null;
  /** Facts of the whole repository family (project-family.ts), not of the folder alone. */
  scopeFamily: boolean;
  /** For the bench: the facts and the relations there were at the moment it replays. */
  visibleFactId?: (id: string) => boolean;
  visibleRelation?: (relation: OntologyRelation) => boolean;
}

/** What the bench decided (docs/bench/2026-10-19-inject-replay.md, decisions block). */
export const PRODUCTION_SELECT_OPTIONS: Readonly<InjectSelectOptions> = Object.freeze({ relMargin: null, scopeFamily: true });

export interface SelectedLine {
  fact: Fact;
  /** What it is to the fact it was found through, '' for one found by itself. A correction stands behind what it corrects. */
  note: string;
  origin: 'vec' | 'rel';
  margin: number | null;
}

export interface InjectSelection {
  /** Not everything near was looked at. */
  searchTruncated: boolean;
  candidates: number;
  /** How far above the baseline each candidate is, nearest first. */
  topMargins: number[];
  gated: Array<{ fact: Fact; margin: number }>;
  lines: SelectedLine[];
  /** With `relMargin`: neighbours below it, and neighbours nobody looked at. */
  relGatedOut: number;
  relUnscored: number;
  timings: { search_ms: number; related_ms?: number };
}

type Neighbour = { fact: Fact; relation: OntologyRelation; margin?: number };

/** Whether `relation` says that the fact `id` is wrong or out of date. */
const corrects = ({ relation_type, target_fact_id }: OntologyRelation, id: string): boolean =>
  relation_type === 'CONTRADICTS' || (relation_type === 'SUPERSEDES' && target_fact_id === id);

const noteOf = (neighbour: Neighbour): string => `[${relationOf(neighbour)}]`;

/** The neighbours above `relMargin`, best first, then the ones that say something was wrong or replaced: they need no margin. */
function gateNeighbours(related: Neighbour[], marginOf: (id: string) => number | null, relMargin: number) {
  const passed: Array<Neighbour & { margin: number }> = [];
  const exempt: Neighbour[] = [];
  const settled: string[] = [];
  let gatedOut = 0;
  let unscored = 0;
  let scoredCount = 0;
  for (const neighbour of related) {
    if (['CONTRADICTS', 'SUPERSEDES'].includes(neighbour.relation.relation_type)) { exempt.push(neighbour); continue; }
    if (scoredCount >= REL_SCORE_CAP) { unscored++; continue; }
    scoredCount++;
    const margin = marginOf(neighbour.fact.id);
    if (margin !== null && margin >= relMargin) { passed.push({ ...neighbour, margin }); continue; }
    settled.push(neighbour.fact.id);
    if (margin === null) unscored++;
    else gatedOut++;
  }
  return { kept: [...passed.sort((a, b) => b.margin - a.margin), ...exempt], settled, gatedOut, unscored };
}

/** The facts nearest to a prompt that are near enough, what corrects them, and then neighbours of the first three. */
export function selectInjectFacts(
  db: Database.Database, embedding: number[], baseline: number, project: string,
  opts: Readonly<InjectSelectOptions> = PRODUCTION_SELECT_OPTIONS,
): InjectSelection {
  let began = Date.now();
  const { results, truncated } = searchFactsFiltered(db, embedding, {
    project, limit: TOP_K, threshold: 0, maxCandidates: 200, scopeFamily: opts.scopeFamily, visibleId: opts.visibleFactId,
  });
  const marginAt = (distance: number): number => l2DistanceToSimilarity(distance) - baseline;
  const scored = results.map(({ fact, distance }) => ({ fact, margin: marginAt(distance) }));
  const gated = scored.filter(({ margin }) => margin >= BASELINE_MARGIN);
  const lines: SelectedLine[] = [];
  const selection: InjectSelection = {
    candidates: results.length, searchTruncated: truncated, topMargins: scored.map(({ margin }) => margin), gated, lines,
    relGatedOut: 0, relUnscored: 0, timings: { search_ms: Date.now() - began },
  };
  if (gated.length === 0) return selection;
  began = Date.now();

  const known = new Map<string, Neighbour[]>();
  const neighboursOf = (id: string): Neighbour[] => {
    if (!known.has(id)) {
      known.set(id, getRelatedFacts(db, id, {
        project, scopeFamily: opts.scopeFamily, visibleFact: opts.visibleFactId, visibleRelation: opts.visibleRelation,
      }));
    }
    return known.get(id)!;
  };
  const isAmong = (some: SelectedLine[], id: string): boolean => some.some(({ fact }) => fact.id === id);
  const hits: SelectedLine[] = gated.map((hit) => ({ ...hit, note: '', origin: 'vec' }));

  /**
   * Takes a fact in with what corrects it; without room for both, neither. When facts replaced each other in a row, the
   * last of them is enough, and the one that corrects even that, if one does: three lines, however long the row is.
   */
  const take = (first: SelectedLine): void => {
    const row = [first];
    let againstLast: SelectedLine | undefined;
    for (const { fact: { id } } of row) {
      const corrections = neighboursOf(id).filter(({ relation }) => corrects(relation, id));
      againstLast = row.filter((line) => corrections.some(({ fact }) => fact.id === line.fact.id)).at(-1);
      if (corrections.length === 0 || againstLast || corrections.some(({ fact }) => isAmong(lines, fact.id))) break;
      const correction = corrections.find((other) => isAmong(hits, other.fact.id)) ?? corrections[0];
      const line = hits.find((hit) => hit.fact.id === correction.fact.id) ?? { fact: correction.fact, origin: 'rel', margin: null };
      row.push({ ...line, note: noteOf(correction) });
    }
    const group = row.filter((line) => line === first || line === againstLast || line === row.at(-1));
    if (lines.length + group.length <= MAX_CONTEXT_FACTS) lines.push(...group);
  };

  for (const hit of hits) if (!isAmong(lines, hit.fact.id)) take(hit);
  const settled = new Set<string>();
  for (const { fact: { id } } of gated.slice(0, 3)) {
    if (lines.length >= MAX_CONTEXT_FACTS) break;
    let neighbours = neighboursOf(id).filter(({ fact }) => !isAmong(lines, fact.id) && !settled.has(fact.id));
    if (opts.relMargin !== null) {
      const marginOf = (other: string): number | null => {
        const distance = factVectorDistance(db, other, embedding);
        return distance === null ? null : marginAt(distance);
      };
      const gate = gateNeighbours(neighbours, marginOf, opts.relMargin);
      neighbours = gate.kept;
      selection.relGatedOut += gate.gatedOut;
      selection.relUnscored += gate.unscored;
      for (const other of gate.settled) settled.add(other);
    }
    for (const neighbour of neighbours) {
      const { fact, margin = null } = neighbour;
      if (lines.length < MAX_CONTEXT_FACTS && !isAmong(lines, fact.id)) take({ fact, note: noteOf(neighbour), origin: 'rel', margin });
    }
  }
  selection.timings.related_ms = Date.now() - began;
  return selection;
}

const isCorrection = (note = ''): boolean => note === '[CONTRADICTS]' || note === '[SUPERSEDES]';

/** The block as lines: as many of the items as fit (the first `shown`), but no fact without the correction behind it. */
export function formatInjectBlock(items: ReadonlyArray<{ fact: Fact; note: string }>): { lines: string[]; shown: number } {
  const texts = items.map(({ fact, note }) => `- ${note && `${note} `}[${categoryLabel(fact.category)}] ${truncateFact(fact.fact)} (${saidOn(fact)})`);
  let room = BLOCK_CHAR_BUDGET - BLOCK_HEADER.length - 1;
  let fits = 0;
  while (fits < texts.length && texts[fits].length < room) room -= texts[fits++].length + 1;
  let shown = fits;
  while (shown > 0 && isCorrection(items[shown]?.note)) shown--;
  if (shown === 0) shown = fits; // corrections all the way: what belongs together is three lines, and four always fit
  return { lines: [BLOCK_HEADER, ...texts.slice(0, shown)], shown };
}
