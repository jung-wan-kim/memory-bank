/**
 * Whose fault a failed model call is. A request that would be refused again is given up, everything else is tried again
 * later: to take an outage for a fault of the request loses what the request was about.
 */
export type LlmErrorClass = 'transient' | 'deterministic' | 'unknown';
/** The HTTP status of an error: its own, or that of the response it carries. */
export declare function extractStatus(error: unknown): number | undefined;
/** The provider call failed, not the code around it. */
export declare class LlmCallError extends Error {
    readonly reason: unknown;
    readonly name = "LlmCallError";
    readonly status: number | undefined;
    constructor(reason: unknown);
}
/** The call ended without a text. Every caller asks for JSON, so this is never an answer. */
export declare class EmptyLlmResponseError extends Error {
    readonly name = "EmptyLlmResponseError";
}
/** The model declined. It would decline the same input again. */
export declare class LlmRefusalError extends Error {
    readonly category: string | null;
    readonly name = "LlmRefusalError";
    constructor(category?: string | null);
}
export declare function classifyLlmError(error: unknown): LlmErrorClass;
