import type { Fact, OntologyRelation } from './types.js';
/**
 * How the neighbours of a fact are listed in what a tool answers: a few of them and short, since they are context and
 * not the answer. The ones that change how the fact is to be read come first, so that one of them is left out only
 * when there is no room for anything else.
 */
export declare const RELATED_MAX_ITEMS = 5;
/** Characters of one neighbour's text. */
export declare const RELATED_MAX_CHARS = 160;
interface Related {
    fact: Pick<Fact, 'id' | 'fact'>;
    relation: Pick<OntologyRelation, 'relation_type' | 'source_fact_id'>;
}
/** `text` on one line of at most `max` characters. */
export declare const clipLine: (text: string, max: number) => string;
/** What a neighbour is to the fact it is listed under: one that replaces it is not to be taken for one it replaced. */
export declare const relationOf: ({ fact, relation }: Related) => string;
/** The neighbours that are listed, otherwise in the order given, and how many are not. */
export declare function pickRelated<T extends Related>(related: readonly T[]): {
    picked: T[];
    omitted: number;
};
export declare function summarizeRelated(related: readonly Related[]): {
    shown: Array<{
        relationType: string;
        text: string;
    }>;
    omitted: number;
};
export {};
