import { type SharedMode } from './shared-mode.js';
import type { SessionHello } from './shared-protocol.js';
import { type LastingSession } from './wrapper-core.js';
export type Shared = Extract<SharedMode, {
    kind: 'shared';
}>;
/** Times after which something is not slow but stuck. A hello takes milliseconds, a server is up in one or two seconds. */
export declare const relayTimes: (env: NodeJS.ProcessEnv) => {
    /** A relay younger than this that gets no server gives up. An older one goes on trying, unless npm or other code can help. */
    youngMs: number;
    helloMs: number;
    startWaitMs: number;
    /** A server that owes an answer and says nothing for this long is pinged, and ended when it is silent for as long again. */
    pingAfterMs: number;
    /** A connection that ends sooner counts as a server that ended right after it started. */
    stableMs: number;
};
type Times = ReturnType<typeof relayTimes>;
/** By then a relay has a server or says why not: twice the wait for a server, and the longest last step (see connect). */
export declare const answersWithinMs: (t: Times) => number;
/**
 * Passes the lines of a session to the shared server and back. It has no database and no model. It finds the server of
 * its own code, starts it when there is none, and finds the next one when that is gone; it never becomes a server.
 */
export declare class Relay {
    private readonly mode;
    private readonly hello;
    private readonly session;
    /** This relay is done: with one of the codes of shared-protocol.ts. */
    private readonly ended;
    private readonly t;
    private readonly began;
    private readonly log;
    private readonly debug;
    private node;
    private socket;
    private stopped;
    constructor(mode: Shared, hello: SessionHello, session: LastingSession, 
    /** This relay is done: with one of the codes of shared-protocol.ts. */
    ended: (code: number) => void);
    stop(): void;
    private run;
    /** A relay talks to the server of its own code only. When other code is on disk, whoever started this one starts that. */
    private codeChanged;
    private rest;
    private connect;
    /** Connect and say which session this is. Nothing of the client's goes out before the server took that. */
    private greet;
    /** The pid of the server that took the hello, or why there is no point in asking again. */
    private pidIn;
    private fromServer;
    /** Until the connection ends. A server that hangs still holds it: only its silence shows. */
    private serve;
    private pidOnFile;
    /** End a server that does not answer. False when that pid is not this server: it may have been given to anything. */
    private endServer;
    /** Start a server, unless another relay is at it, and wait until it answers. */
    private startServer;
    private whyEnded;
    /** Detached, in the index dir and with the settings of a server only: nothing of it belongs to this session. */
    private spawnServer;
}
export {};
