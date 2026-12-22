/** A file with this name in the index dir turns the shared server off for every session that starts after it. */
export declare const SHARED_SWITCH_FILE = "shared-server.off";
/** Why a session runs a server of its own: it was asked to, or a shared one is not possible here. The answers are the same. */
export type SessionLocalReason = 'switch-off' | 'switch-off-file' | 'windows' | 'source-run' | 'relative-path' | 'socket-path-too-long';
/** What an install lacks to run at all. Not a reason to run some other way: that would hide it. */
export type BrokenReason = 'server-file-missing' | 'no-version';
export type SharedMode = {
    kind: 'shared';
    socketPath: string;
    indexDir: string;
    identity: string;
    version: string;
    serverEnv: Record<string, string>;
    /** dist/shared-server.js next to the entry file. */
    serverEntry: string;
} | {
    kind: 'session-local';
    reason: SessionLocalReason;
} | {
    kind: 'broken';
    reason: BrokenReason;
};
/**
 * Whether the session whose entry file is `entryUrl` uses a shared server, and which, from what is on disk now. Creates
 * and starts nothing. The switches come first: they are the way to run without the rest.
 */
export declare function sharedMode({ entryUrl, env, cwd, platform }: {
    entryUrl: string;
    env: NodeJS.ProcessEnv;
    cwd: string | null;
    platform?: NodeJS.Platform;
}): SharedMode;
