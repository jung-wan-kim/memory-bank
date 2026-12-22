/**
 * What a server knows about the session a call belongs to. A shared server serves many sessions, so nothing of this
 * comes from its own process: the session's process says it when it connects.
 */
export interface SessionContext {
    /** Null when the session could not read its working directory (it was removed). */
    readonly cwd: string | null;
    /** The session's settings for the LLM child of its calls. None when this process is the session's own: the child inherits it. */
    readonly childEnv?: Readonly<Record<string, string>> | null;
    /** Names of such settings that could not be passed on. */
    readonly childEnvMissing?: readonly string[];
    /** How the session writes dates and numbers and orders names (a BCP 47 tag). None: the default of this process. */
    readonly locale?: string;
}
export declare const validSessionCwd: (value: unknown) => value is string;
/** A locale this runtime has: for another one Intl would quietly use the default of the process. */
export declare function validSessionLocale(value: unknown): value is string;
/** The settings the LLM child of this session's call gets (null: it inherits this process). Server code reads them only here. */
export declare function sessionLlmEnv(ctx: SessionContext): Readonly<Record<string, string>> | null;
/**
 * The project a call is about: the one it names, else the session's working directory. Never an empty one, which
 * the scope filters would read as "every project".
 */
export declare function sessionProject(ctx: SessionContext, explicit: unknown, argument?: string): string;
