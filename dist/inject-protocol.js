export const REQUEST_ENV = [
    'USER_PROMPT', 'CWD', 'SESSION_ID', 'MEMORY_BANK_CLIENT', 'CLAUDE_CODE_ENTRYPOINT',
    'MEMORY_BANK_INJECT_HEADLESS', 'MEMORY_BANK_INJECT_CODEX', 'MEMORY_BANK_DB_PATH', 'TEST_DB_PATH',
];
/** The host ends the hook after this and drops its output (`timeout` in hooks/hooks.json). */
export const HOOK_BUDGET_MS = 30_000; // configurable-ok: MEMORY_BANK_INJECT_HOOK_BUDGET_MS
export const STDIN_WAIT_MS = 2_000; // configurable-ok: bounded by patienceMs
export const ANSWER_WAIT_MS = 3_000; // configurable-ok: bounded by patienceMs
/** From the first `warming` on: waiting for a model that is loading costs less than loading a second one. */
export const WARMING_WAIT_MS = 20_000; // configurable-ok: bounded by patienceMs
/** The end of the budget belongs to the line in the log. */
export const LOG_MARGIN_MS = 3_000; // configurable-ok: part of the budget
/** Less than this is not enough to compute a block. */
export const MIN_COMPUTE_MS = 3_000; // configurable-ok: part of the budget
/** For starting node when the native client gives up. */
export const HANDOVER_MS = 500; // configurable-ok: part of the budget
/** How long a client waits in all, for its input and for the daemon: what is left has to do for the block and the log. */
export const patienceMs = (budgetMs) => Math.max(budgetMs / 2, budgetMs - LOG_MARGIN_MS - MIN_COMPUTE_MS - HANDOVER_MS);
/** Timers wrap around beyond this and fire at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;
/** A time from the environment: a positive number, else the default. */
export function millisecondsOf(raw, fallback) {
    const given = Number(raw);
    return given > 0 ? Math.min(given, LONGEST_TIMER_MS) : fallback;
}
