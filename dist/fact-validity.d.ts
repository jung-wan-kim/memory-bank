import type { FactCategory } from './types.js';
/**
 * What must not be stored as a fact or as a name in the ontology: what a prompt left behind. A model that finds nothing
 * to say repeats the form it was given, and what it repeats was once shown in every session. Refused is only what can
 * be nothing else: an unusual category is odd, but its fact is a real one.
 */
export declare const VALID_SCOPE_TYPES: ReadonlySet<string>;
/** Why a text must not be the sentence of a fact, or null. */
export declare function factTextRejectReason(text: unknown): string | null;
/** Why a text must not be the Korean sentence of a fact, or null. A fact need not have one. */
export declare function factKrRejectReason(text: unknown): string | null;
/**
 * Why this must not be stored as a new fact, or null. Examples and the environment are refused only here: some are
 * stored already, and to refuse them in an update too would stop every merge with one of those.
 */
export declare function factRejectReason({ fact, category, scope_type }: {
    fact: unknown;
    category: unknown;
    scope_type: unknown;
}): string | null;
/** Why a name must not be that of a domain or a category of the ontology, or null. */
export declare function ontologyNameRejectReason(name: unknown): string | null;
/** The category a name stands for. One nobody knows is knowledge, and `known` false: the fact is kept. */
export declare function normalizeCategory(name: string): {
    category: FactCategory;
    known: boolean;
};
/** The category that is printed for a stored fact: one of the five, whatever an older version or another program stored. */
export declare const categoryLabel: (category: unknown) => FactCategory;
