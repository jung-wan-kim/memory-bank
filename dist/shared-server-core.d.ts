import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { type SessionContext } from './session-context.js';
import { type HelloError } from './shared-protocol.js';
/**
 * One server for every session with the same identity. A connection says which session it is in its first line and gets
 * an MCP server of its own, made for that session. The caller has the lock on the socket's name for as long as this
 * server has the name, so a file nobody listens on is always a dead server's.
 */
/** Check the first line of a connection. Everything it is to say has to be there: a server has no setting to lend. */
export declare function readHello(line: string, own: {
    identity: string;
    version: string;
}): {
    ctx: SessionContext;
} | {
    error: HelloError;
};
export interface SharedServerOptions {
    socketPath: string;
    identity: string;
    version: string;
    createServer: (ctx: SessionContext) => Server;
    /** The server ends when it had no session for this long. Prompt hooks are no sessions: they must not keep it alive. */
    idleMs: number;
    /** How often it looks whether its code is still the one on disk. */
    tickMs: number;
    /** A server that is to end waits this long for a session that is between two connections. */
    retireGraceMs: number;
    helloTimeoutMs?: number;
    /** Why this server should end once its sessions have left, or null. */
    staleReason: () => string | null;
    /** The name of the socket is not this server's any more. */
    releaseName: () => void;
    onStop: (reason: string) => void;
    log: (line: string) => void;
}
/** Serve on the socket until nobody needs it. Null when another process answers there; throws when it cannot listen. */
export declare function startSharedServer(o: SharedServerOptions): Promise<{
    close(): void;
} | null>;
