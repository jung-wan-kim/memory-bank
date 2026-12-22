/**
 * Whether a process of this user has that pid. One that may not be signalled belongs to another user, so it is not
 * the one that wrote its pid into a file of this config dir.
 */
export declare function isRunning(pid: number): boolean;
/** The command line of a process, whole. */
export declare const commandLineOf: (pid: number) => string;
/** Whether the process of this pid began after `time`: the pid was given out again. False when that cannot be told. */
export declare const startedAfter: (pid: number, time: number) => boolean;
/** The package.json of an install, or null when it has none that can be read. */
export declare function packageAt(dir: string): Record<string, unknown> & {
    name?: string;
    version?: string;
} | null;
/** The folder of this install: every file of src/ and dist/ is one level below it, and so is the bundle. */
export declare const INSTALL_DIR: string;
/** The version of this install as it was when first asked for (an update can replace the file under a running process). */
export declare function ownVersion(): string | null;
