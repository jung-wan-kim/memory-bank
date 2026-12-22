/**
 * Asking the model about many facts at once: which part of its reply is about which fact, and what to do when that
 * cannot be told. Nothing here knows the database or the model.
 */
/** An item of a reply that names a domain and a category. */
export interface Named {
    domain: string;
    category: string;
    [more: string]: unknown;
}
/**
 * The item for each of `count` facts, undefined for a fact without one, or null when the numbers cannot be trusted.
 * They are when every number from 0 (as asked for) or from 1 is there exactly once. With one missing or repeated any
 * item may be shifted, and a fact would get what was said of its neighbour. One fact needs no number.
 */
export declare function matchReply(reply: unknown[], count: number): Array<Named | undefined> | null;
/**
 * Ask about all of `facts`, and again about parts of them as far as needed: in two halves after a reply that cannot
 * be matched, one by one after a second one or when the model refuses, since one fact can make it refuse them all.
 * That is at most n + 3 calls for n facts, however the model answers. `settle` is called once for each fact that got an
 * answer, or a refusal of its own. After a call that failed nothing more is asked: the other facts are left out.
 */
export declare function askInParts<Fact>(facts: Fact[], ask: (part: Fact[]) => Promise<unknown[] | 'refused' | 'unreachable'>, settle: (fact: Fact, answer: Named | 'refused' | undefined) => void | Promise<void>, again?: boolean): Promise<boolean>;
