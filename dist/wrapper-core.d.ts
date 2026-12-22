import type { Readable } from 'node:stream';
/** Newline-delimited JSON-RPC (MCP over stdio or a socket), cut out of chunks. */
export declare class LineSplitter {
    private readonly max;
    private line;
    /** A line was longer than `max`: nothing of it came out, and nothing after it will. */
    tooLong: boolean;
    constructor(max?: number);
    /** The lines this chunk ends. */
    push(chunk: string): string[];
}
/** Every line of a stream, decoded as a whole: a chunk may end inside a character. A line over `max` ends the stream. */
export declare function onLines(stream: Readable, handle: (line: string) => void, max?: number): void;
/**
 * One client over servers that come and go. The client notices none of it: a server after the first gets the client's
 * handshake again, a request waits while there is no server, and one that was lost with its server is answered with an
 * error. Whatever happens, a request gets one answer, and one that was answered with an error is given to no server
 * after that. test/wrapper.test.ts goes through every order of events.
 */
export declare class LastingSession {
    private readonly toClient;
    /** The client has an answer to its `initialize`. */
    greeted: boolean;
    /** The server is being given the handshake again; the client's own lines wait. */
    replaying: boolean;
    private send;
    private initialize;
    private initialized;
    /** Requests the server has and still owes an answer. */
    private readonly owed;
    /** Lines no server has got. */
    private held;
    /** Why there is no server, once that is known. */
    private why;
    private quietSince;
    private onRefused;
    constructor(toClient: (line: string) => void);
    fromClient(line: string): void;
    /** There is a server: `send` gives it a line. */
    connected(send: (line: string) => void): void;
    /** A line of the server. False when the server did not take the handshake it was given again. */
    fromServer(line: string): boolean;
    /** The handshake is over, as far as this server goes. */
    goOn(): void;
    /** The server is gone. What it did not get waits for the next one, the client's first `initialize` too. */
    lost(): void;
    /** No server can be had for now: what waits is answered, and so is what comes until there is one. */
    unavailable(why: string): void;
    /** Leave it without a server for a while, longer each time; after many times until somebody asks. */
    rest(why: string, times: number): Promise<void>;
    idle(): boolean;
    /** How long the server has said nothing while it owed an answer. */
    silentFor(now: number): number;
    heard(): void;
    private release;
    private pass;
}
