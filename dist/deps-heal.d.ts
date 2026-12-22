/**
 * An install can be there without its dependencies: an update that left out `npm install`, a copy of the plugin cache
 * from another computer, optional packages that were not fetched. Whoever finds that out first has them installed.
 * This module loads nothing but node's own ones, so it works in such an install.
 */
/** Install the dependencies in the background, once per install: what failed then would fail again. Whether this call began it. */
export declare function selfHealDeps(label: string, root?: string): boolean;
/**
 * Call it when the Agent SDK fails: its program is an optional package for each platform. The error itself counts as one
 * that passes (llm-error-class.ts), so the work waits for the install and is not left out.
 */
export declare function noteSdkFailure(error: unknown, label: string, root?: string): void;
