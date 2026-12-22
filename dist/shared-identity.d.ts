/**
 * How each variable of a session reaches a server that other sessions use too:
 *  - identity: a setting of the server's own code or its Node runtime. Sessions share a server only when these are equal.
 *  - passthrough: the process needs it, it says nothing about who may share.
 *  - child: only the LLM child of a call reads it, or it says how a session's output is written. Declared by each
 *    connection and used for its calls alone; the server process has none of its own.
 *  - null: it belongs to one session, or nobody here reads it. Not passed on.
 */
export type ServerEnvKind = 'identity' | 'passthrough' | 'child';
export declare const serverEnvKind: (name: string) => ServerEnvKind | null;
/** What a session declares for the LLM child of its own calls, and the names of what it cannot. */
export declare function childEnvFor(env: NodeJS.ProcessEnv, cwd: string | null): {
    env: Record<string, string>;
    dropped: string[];
};
/** The settings a shared server runs with, or null when one is a relative path and nobody knows from where. */
export declare function serverEnvFor(env: NodeJS.ProcessEnv, cwd: string | null): Record<string, string> | null;
/** The whole environment of a shared server. */
export declare const spawnEnvFor: (env: NodeJS.ProcessEnv, serverEnv: Record<string, string>) => Record<string, string>;
export declare const validChildEnv: (value: unknown) => value is Record<string, string>;
/** The names a connection says it could not pass on: each once, and none that it did pass on. */
export declare const validChildEnvMissing: (value: unknown, env: Record<string, string>) => value is string[];
/** Which code is in a dist folder: a checkout and an installed copy have the same version number, and so do two builds. */
export declare function distFingerprint(distDir: string): string;
/** Equal for sessions that may share a server, and only for them. */
export declare function sharedServerIdentity({ version, fingerprint, serverEnv }: {
    version: string;
    fingerprint: string;
    serverEnv: Record<string, string>;
}): string;
/**
 * The socket of a shared server, or null when the version cannot be part of a file name or the path does not fit a unix
 * socket (Node would cut it). Eight digits of the identity are in the name; the whole one is compared in the hello.
 */
export declare function sharedSocketPathIn(indexDir: string, version: string, identity: string, maxBytes?: number): string | null;
/** The file with a server's pid. Who has it as a lock has the name of the socket, for as long as it serves. */
export declare const sharedPidPath: (socketPath: string) => string;
/** The lock of the relay that starts a server. */
export declare const sharedLockPath: (socketPath: string) => string;
/** Marks a shared server on its command line: a pid from a file is checked before it gets a signal. */
export declare const sharedServerArg: (identity: string) => string;
