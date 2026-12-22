import type Database from 'better-sqlite3';
interface Category {
    id: string;
    domain_id: string;
    name: string;
    description: string | null;
}
/** The text a category is embedded as. */
export declare const categoryText: ({ name, description }: Pick<Category, "name" | "description">) => string;
/**
 * Merge the categories with few facts (`maxFacts` at most, switched-off ones counted) into the nearest category of
 * their domain that has more. Never into another small one, so there are no chains. The facts move, the empty
 * category goes, and category_merge_log says which facts they were and what the category was.
 */
export declare function mergeSmallCategories(db: Database.Database, embed: (text: string) => Promise<number[]>, { apply, minSimilarity, maxFacts, log }: {
    apply: boolean;
    minSimilarity: number;
    maxFacts: number;
    log(line: string): void;
}): Promise<{
    merged: number;
}>;
export {};
