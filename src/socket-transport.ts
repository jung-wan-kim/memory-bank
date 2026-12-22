import type net from 'node:net';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/** MCP over one connection of the shared server's socket. Its owner reads the lines and hands them to receive(). */
export class SocketTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(private readonly socket: net.Socket) {}

  async start(): Promise<void> {}

  receive(line: string): void {
    let given: { id?: unknown } | null = null;
    try { given = JSON.parse(line); } catch { /* not a message, so there is nobody to answer */ }
    const { success, data } = JSONRPCMessageSchema.safeParse(given);
    if (success) return this.onmessage?.(data);
    const id = given?.id;
    if (typeof id !== 'string' && typeof id !== 'number') return;
    this.write({ jsonrpc: '2.0', id, error: { code: ErrorCode.InvalidRequest, message: 'not a valid request' } });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.write(message);
  }

  async close(): Promise<void> {
    this.socket.destroySoon();
    this.onclose?.();
  }

  /** A session may leave while its call runs: then nobody waits for the answer. */
  private write(message: object): void {
    if (!this.socket.destroyed) this.socket.write(`${JSON.stringify(message)}\n`);
  }
}
