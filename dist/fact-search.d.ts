import type Database from 'better-sqlite3';
import type { Fact } from './types.js';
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
export interface FactHits {
    results: FactHit[];
    examined: number;
    truncated: boolean;
}
/** The facts nearest to a vector, nearest first. */
export declare function searchFactsFiltered(db: Database.Database, embedding: ArrayLike<number>, options: FactSearch): FactHits;
/**
 * The facts of the same scope that are nearest to a fact, itself among them. It is compared in both languages: of two
 * facts that say the same, one written in Korean and one in English, only the Korean sentences are near each other.
 */
export declare function factsNearFact(db: Database.Database, { id, embedding, scope_type, scope_project }: Fact, limit: number, threshold: number): FactHits;
/** The distance a search finds a fact at, or null when it has no vector of the model in use. */
export declare function factVectorDistance(db: Database.Database, factId: string, embedding: ArrayLike<number>): number | null;
/**
 * Facts for a question that somebody wrote. The nearest vectors propose; the words of the question have a say in the
 * order, for it is mostly made of names, and by this model one name is as near as another. They are judged as in the
 * search of the turns, in both languages. Not for a fact that is compared with others, nor for a prompt, whose
 * selection has a bench of its own (inject-select.ts).
 */
export declare function searchFactsForQuery(db: Database.Database, query: string, embedding: ArrayLike<number>, options: FactSearch): FactHits;
