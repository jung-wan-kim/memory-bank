/**
 * What the two clients of the prompt hook (scripts/inject-context.js, native/inject-client) and the daemon agree on.
 *
 *   client → {"stdin":…,"env":{…},"cwd":…,"req_id":…,"client_impl":"native"|"node"}\n
 *   daemon → warming\n              its model is still loading
 *            ok <bytes>\n<block>    0 bytes: there is nothing to show
 *            error <why>\n          the client computes the block itself
 *   client → delivered\n            the block is out, so its facts count as shown
 *
 * A client passes on what the hook got without reading it: every rule about prompts is on the other side
 * (inject-request.ts), once. The numbers and the names below are also in native/inject-client/src.
 */
export interface HookInput {
    stdin: string;
    /** The hook's environment, as far as REQUEST_ENV names it. */
    env: Record<string, string | undefined>;
    /** The hook's working directory, '' when it is gone. */
    cwd: string;
    /** One per run of the hook: the daemon's line in the log and that of the computation without it have the same. */
    req_id: string;
    client_impl: 'native' | 'node';
}
export declare const REQUEST_ENV: string[];
/** The host ends the hook after this and drops its output (`timeout` in hooks/hooks.json). */
export declare const HOOK_BUDGET_MS = 30000;
export declare const STDIN_WAIT_MS = 2000;
export declare const ANSWER_WAIT_MS = 3000;
/** From the first `warming` on: waiting for a model that is loading costs less than loading a second one. */
export declare const WARMING_WAIT_MS = 20000;
/** The end of the budget belongs to the line in the log. */
export declare const LOG_MARGIN_MS = 3000;
/** Less than this is not enough to compute a block. */
export declare const MIN_COMPUTE_MS = 3000;
/** For starting node when the native client gives up. */
export declare const HANDOVER_MS = 500;
/** How long a client waits in all, for its input and for the daemon: what is left has to do for the block and the log. */
export declare const patienceMs: (budgetMs: number) => number;
/** A time from the environment: a positive number, else the default. */
export declare function millisecondsOf(raw: string | undefined, fallback: number): number;
