import { clip, oneLine } from './text.js';
import type { Fact, OntologyRelation } from './types.js';

/**
 * How the neighbours of a fact are listed in what a tool answers: a few of them and short, since they are context and
 * not the answer. The ones that change how the fact is to be read come first, so that one of them is left out only
 * when there is no room for anything else.
 */
export const RELATED_MAX_ITEMS = 5;
/** Characters of one neighbour's text. */
export const RELATED_MAX_CHARS = 160;
const FIRST: Record<string, number> = { CONTRADICTS: 0, SUPERSEDES: 1 };

interface Related { fact: Pick<Fact, 'id' | 'fact'>; relation: Pick<OntologyRelation, 'relation_type' | 'source_fact_id'> }

/** `text` on one line of at most `max` characters. */
export const clipLine = (text: string, max: number): string => clip(oneLine(text), max);

/** What a neighbour is to the fact it is listed under: one that replaces it is not to be taken for one it replaced. */
export const relationOf = ({ fact, relation }: Related): string =>
  (relation.relation_type === 'SUPERSEDES' && relation.source_fact_id !== fact.id ? 'SUPERSEDED' : relation.relation_type);

/** The neighbours that are listed, otherwise in the order given, and how many are not. */
export function pickRelated<T extends Related>(related: readonly T[]): { picked: T[]; omitted: number } {
  const rank = ({ relation }: T): number => FIRST[relation.relation_type] ?? 2;
  const picked = [...related].sort((a, b) => rank(a) - rank(b)).slice(0, RELATED_MAX_ITEMS);
  return { picked, omitted: related.length - picked.length };
}

export function summarizeRelated(related: readonly Related[]): { shown: Array<{ relationType: string; text: string }>; omitted: number } {
  const { picked, omitted } = pickRelated(related);
  return { shown: picked.map((one) => ({ relationType: relationOf(one), text: clipLine(one.fact.fact, RELATED_MAX_CHARS) })), omitted };
}
