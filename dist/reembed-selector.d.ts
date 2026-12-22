/** A condition of a WHERE clause, and the values for its placeholders. */
export interface Condition {
    clause: string;
    params: Array<number | string>;
}
/**
 * The turns (`exchanges e`) that need a vector of model `version`: it is of another one, or not there, whatever the row
 * says. The prompts of this plugin's own workers, which older versions put into the index, are to be found by nobody.
 */
export declare function buildReembedPending(version: number, prefixes?: readonly string[]): Condition;
/** The facts (`facts f`) that need vectors of model `version`: for the sentence, and for the Korean one when there is one. */
export declare function buildFactReembedPending(version: number): Condition;
