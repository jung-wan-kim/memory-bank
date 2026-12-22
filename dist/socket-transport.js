import { ErrorCode, JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
/** MCP over one connection of the shared server's socket. Its owner reads the lines and hands them to receive(). */
export class SocketTransport {
    socket;
    onclose;
    onerror;
    onmessage;
    constructor(socket) {
        this.socket = socket;
    }
    async start() { }
    receive(line) {
        let given = null;
        try {
            given = JSON.parse(line);
        }
        catch { /* not a message, so there is nobody to answer */ }
        const { success, data } = JSONRPCMessageSchema.safeParse(given);
        if (success)
            return this.onmessage?.(data);
        const id = given?.id;
        if (typeof id !== 'string' && typeof id !== 'number')
            return;
        this.write({ jsonrpc: '2.0', id, error: { code: ErrorCode.InvalidRequest, message: 'not a valid request' } });
    }
    async send(message) {
        this.write(message);
    }
    async close() {
        this.socket.destroySoon();
        this.onclose?.();
    }
    /** A session may leave while its call runs: then nobody waits for the answer. */
    write(message) {
        if (!this.socket.destroyed)
            this.socket.write(`${JSON.stringify(message)}\n`);
    }
}
