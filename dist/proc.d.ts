import { type ChildProcess } from 'node:child_process';
/** Whether there is a process with that pid. One of another user (started with sudo) must not be signalled, but it is there. */
export declare function isRunning(pid: number): boolean;
/** The command line of a process, whole. */
export declare const commandLineOf: (pid: number) => string;
/**
 * Whether the process of this pid began after `time`: the pid was given out again. One that has ended counts too: it keeps
 * its pid until its parent asks for it, which nobody does in a container without an init. False when that cannot be told.
 */
export declare function startedAfter(pid: number, time: number): boolean;
/** End a process: it is asked to, and killed when it has not gone after a while. Whether it is gone. */
export declare function endProcess(pid: number, patienceMs?: number): Promise<boolean>;
/** The package.json of an install, or null when it has none that can be read. */
export declare function packageAt(dir: string): Record<string, unknown> & {
    name?: string;
    version?: string;
} | null;
/** Whether the module with this URL is the program that was started, also through a link: a URL never has one in it. */
export declare function isProgram(url: string): boolean;
/** The folder of this install: every file of src/ and dist/ is one level below it, and so is the bundle. */
export declare const INSTALL_DIR: string;
/** The version of this install as it was when first asked for (an update can replace the file under a running process). */
export declare function ownVersion(): string | null;
/** What goes on after the program that started it. Those of an older version are ended after an update (scripts/version-drift-check.js). */
export declare const DETACHED: readonly ["dist/sync-cli.js", "scripts/backfill-extract-worker.js", "scripts/backfill-ontology-worker.js", "scripts/build-native-client.sh", "scripts/deps-heal.js", "scripts/fact-consolidate-worker.js", "scripts/fact-extract-worker.js", "scripts/passage-backfill-worker.js", "scripts/reembed-worker.js", "scripts/session-start-maintenance.js", "scripts/sync-import-hook.js"];
/**
 * Start one of them, `by` node or another program. What it prints goes into the file `log`, or nowhere: a pipe would end
 * with the one who starts it. Without `windowsHide` it would open a window. Nobody has to wait for it. Null, and only a
 * line about it, under MEMORY_BANK_SESSION_START_SPAWN=0 (tests).
 */
export declare function startDetached(program: typeof DETACHED[number], args?: string[], { by, env, log }?: {
    by?: string;
    env?: NodeJS.ProcessEnv;
    log?: string;
}): ChildProcess | null;
