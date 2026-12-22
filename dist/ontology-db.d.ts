import type Database from 'better-sqlite3';
import type { Fact, OntologyCategory, OntologyDomain, OntologyRelation, RelationType } from './types.js';
/**
 * Two spellings of one name have the same key: case, width, spacing and punctuation do not count and "&" is "and".
 * The signs that make another name stay: "C", "C++" and "C#" are three.
 */
export declare function ontologyNameKey(name: string): string;
/** Folds the plural, "and" and the order of the words too. Too loose to look names up by, but for a name the model says it was shown. */
export declare function looseOntologyNameKey(name: string): string;
/** The names in use at one moment. Reading them takes longer than all else about a fact, so it is done once for many. */
export interface NamesInUse {
    domains: Map<string, OntologyDomain[]>;
    categories: Map<string, OntologyCategory[]>;
}
export declare const namesInUse: (db: Database.Database) => NamesInUse;
/** The domain of this name, made if there is none. Processes that do so at the same moment get the same one. */
export declare function createDomain(db: Database.Database, name: string, description?: string | null): OntologyDomain;
/** The category of this name in the domain, made if there is none. */
export declare function createCategory(db: Database.Database, domainId: string, name: string, description?: string | null): OntologyCategory;
export declare const listDomains: (db: Database.Database) => OntologyDomain[];
/** `embedding` is the one of "name: description". */
export declare function upsertCategoryEmbedding(db: Database.Database, categoryId: string, embedding: number[]): void;
/** Where facts stand in the ontology, by their ids. One that is not classified stands nowhere. */
export declare function placesOf(db: Database.Database, facts: readonly Fact[]): Map<string, {
    domain: string;
    category: string;
}>;
/** A category near a fact, and how many active facts it holds. */
export interface CategoryHit {
    category: OntologyCategory;
    domainName: string;
    distance: number;
    facts: number;
}
export declare function searchSimilarCategories(db: Database.Database, embedding: number[], k?: number): CategoryHit[];
/**
 * False, and nothing changed, when the category is gone, or when the fact no longer has the sentence that was `judged`.
 * A new place is no change of the fact: `updated_at` stays, or an old fact would count as a recent one.
 */
export declare const classifyFact: (db: Database.Database, factId: string, categoryId: string, judged?: string | null) => boolean;
/** The relation cannot be true. */
export declare class RelationRefusedError extends Error {
    readonly reason: 'self-relation' | 'supersedes-cycle';
    constructor(reason: 'self-relation' | 'supersedes-cycle', detail: string);
}
/** Whether a fact supersedes another one, directly or through others. */
export declare const supersedes: (db: Database.Database, later: string, earlier: string) => boolean;
/**
 * The relation of this type between the two, made if there is none; two facts may have relations of several types.
 * A fact never supersedes what supersedes it: a reader could not tell what holds now.
 */
export declare function createRelation(db: Database.Database, sourceFactId: string, type: RelationType, targetFactId: string, reasoning?: string | null): OntologyRelation;
/**
 * Give the relations of a fact that is merged away to the one that stays, which has its final content and times by
 * now. Those times decide what supersedes what, so a SUPERSEDES that no longer agrees with them is dropped.
 */
export declare function moveRelations(db: Database.Database, from: string, to: string): void;
export interface RelatedFact {
    fact: Fact;
    relation: OntologyRelation;
    relevance: number;
    hop: number;
}
export interface RelatedFactsOptions {
    hops?: number;
    /** Facts of other projects are neither shown nor passed through. */
    project?: string | null;
    /** Take the repository of the project for the project (default), or its folder alone. */
    scopeFamily?: boolean;
    /** For the bench: which facts and relations there were at the moment it replays. */
    visibleFact?: (id: string) => boolean;
    visibleRelation?: (relation: OntologyRelation) => boolean;
}
/**
 * The active facts within `hops` relations of a fact, the most relevant first: relevance falls with every hop, and
 * conflicts weigh less than support. Of several relations between two facts the one that most changes what a reader
 * may believe is shown, whichever of the two it starts from.
 */
export declare function getRelatedFacts(db: Database.Database, factId: string, { hops, project, scopeFamily, visibleFact, visibleRelation }?: RelatedFactsOptions): RelatedFact[];
interface Named {
    id: string;
    name: string;
    description: string | null;
}
/** A category with its number of active facts, and a domain with its categories. */
export interface CategoryCount extends Named {
    facts: number;
}
export interface DomainCount extends Named {
    categories: CategoryCount[];
}
/**
 * Every domain with its categories, the one with most facts first, then by name in the order of `locale`, then by id.
 * To count them all is to read an index from end to end, so what is found is kept until the database changes.
 */
export declare function ontologyTree(db: Database.Database, locale?: string): DomainCount[];
/** The active facts of a category that were confirmed most, as far as they are shown. */
export type ShownFact = Pick<Fact, 'id' | 'category' | 'fact' | 'consolidated_count' | 'created_at'>;
export declare const topFactsOf: (db: Database.Database, categoryId: string, limit: number) => ShownFact[];
export {};
