/**
 * Which prompts are worth a search, and what of them to search for.
 *
 * The prompt hook also runs for text the harness submits by itself: notices of background tasks, slash commands,
 * messages of other sessions. Nobody asks anything there, and facts shown there are not shown again when the question
 * comes.
 */
export declare const MIN_PROMPT_CHARS = 20;
/** How a prompt begins that is machine output to its end. */
declare const MACHINE_PREFIXES: readonly [readonly ["<task-notification>", "task-notification"], readonly ["<local-command-", "local-command"], readonly ["<cross-session-message", "cross-session"], readonly ["<teammate-message", "teammate-message"], readonly ["<system-reminder>", "system-reminder"]];
export type SkipReason = 'empty' | 'short' | 'slash-command' | typeof MACHINE_PREFIXES[number][1];
export type InjectionQuery = {
    query: string;
    reason: null;
} | {
    query: null;
    reason: SkipReason;
};
/** The text to search for, or why there is none. An expanded slash command is asked about by its arguments. */
export declare function injectionQuery(prompt: string | null | undefined): InjectionQuery;
export {};
