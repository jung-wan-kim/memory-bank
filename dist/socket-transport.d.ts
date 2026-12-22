import type net from 'node:net';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
/** MCP over one connection of the shared server's socket. Its owner reads the lines and hands them to receive(). */
export declare class SocketTransport implements Transport {
    private readonly socket;
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;
    constructor(socket: net.Socket);
    start(): Promise<void>;
    receive(line: string): void;
    send(message: JSONRPCMessage): Promise<void>;
    close(): Promise<void>;
    /** A session may leave while its call runs: then nobody waits for the answer. */
    private write;
}
