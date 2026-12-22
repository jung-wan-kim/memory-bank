/**
 * What a relay and the shared server say to each other.
 *
 * A connection starts with one line each way, a hello and its answer, and then carries MCP. A line that starts with
 * CONTROL_PREFIX is between the two: {"mb_relay":1,"ping":7} is answered with {"mb_relay":1,"pong":7}.
 */
export interface RelayHello {
    mb_relay: 1;
    identity: string;
    version: string;
    pid: number;
    /** The session's working directory, or null when it could not be read. */
    cwd: string | null;
    /** The session's settings for the LLM child of its own calls (shared-identity.ts, 'child'). */
    env: Record<string, string>;
    /** Names of such settings that could not be put in `env`. When there are any, no LLM call is made for the session. */
    envMissing: string[];
    /** The locale the session's output is written in (a BCP 47 tag), or null when the session could not tell. */
    locale: string | null;
}
/** What of a hello is the session's own. */
export type SessionHello = Pick<RelayHello, 'cwd' | 'env' | 'envMissing' | 'locale'>;
export type HelloError = 'bad-hello' | 'bad-cwd' | 'bad-env' | 'identity-mismatch';
export type HelloReply = {
    mb_relay: 1;
    ok: true;
    pid: number;
    version: string;
} | {
    mb_relay: 1;
    ok: false;
    error: HelloError;
};
export declare const CONTROL_PREFIX = "{\"mb_relay\":";
/**
 * How a server that does not get to serve ends, and a relay that gets no server. npm can only repair an EXIT_INSTALL.
 * Everybody else that meets one of these codes, an older relay included, takes it for a failed start.
 */
export declare const EXIT_CANNOT_RUN = 69;
export declare const EXIT_INSTALL = 70;
/** Another server has the name, or is about to: look again. */
export declare const EXIT_NAME_TAKEN = 76;
/** The code on disk is not the code that was asked for: whoever asked has to start again from what is there now. */
export declare const EXIT_OTHER_CODE = 77;
/** This node cannot load the native addon, another one may. */
export declare const EXIT_OTHER_NODE = 78;
/** A time from the environment: a positive number of milliseconds, else the default. */
export declare function positiveMs(raw: string | undefined, fallback: number): number;
