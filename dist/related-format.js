import { clip, oneLine } from './text.js';
/**
 * How the neighbours of a fact are listed in what a tool answers: a few of them and short, since they are context and
 * not the answer. The ones that change how the fact is to be read come first, so that one of them is left out only
 * when there is no room for anything else.
 */
export const RELATED_MAX_ITEMS = 5;
/** Characters of one neighbour's text. */
export const RELATED_MAX_CHARS = 160;
const FIRST = { CONTRADICTS: 0, SUPERSEDES: 1 };
/** `text` on one line of at most `max` characters. */
export const clipLine = (text, max) => clip(oneLine(text), max);
/** What a neighbour is to the fact it is listed under: one that replaces it is not to be taken for one it replaced. */
export const relationOf = ({ fact, relation }) => (relation.relation_type === 'SUPERSEDES' && relation.source_fact_id !== fact.id ? 'SUPERSEDED' : relation.relation_type);
/** The neighbours that are listed, otherwise in the order given, and how many are not. */
export function pickRelated(related) {
    const rank = ({ relation }) => FIRST[relation.relation_type] ?? 2;
    const picked = [...related].sort((a, b) => rank(a) - rank(b)).slice(0, RELATED_MAX_ITEMS);
    return { picked, omitted: related.length - picked.length };
}
export function summarizeRelated(related) {
    const { picked, omitted } = pickRelated(related);
    return { shown: picked.map((one) => ({ relationType: relationOf(one), text: clipLine(one.fact.fact, RELATED_MAX_CHARS) })), omitted };
}
