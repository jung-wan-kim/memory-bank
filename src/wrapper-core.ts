import type { Readable } from 'node:stream';

/** Newline-delimited JSON-RPC (MCP over stdio or a socket), cut out of chunks. */
export class LineSplitter {
  private line = '';
  /** A line was longer than `max`: nothing of it came out, and nothing after it will. */
  tooLong = false;

  constructor(private readonly max = Infinity) {}

  /** The lines this chunk ends. */
  push(chunk: string): string[] {
    const lines: string[] = [];
    const parts = chunk.split('\n');
    for (const [i, part] of parts.entries()) {
      this.tooLong ||= this.line.length + part.length > this.max;
      if (this.tooLong) return lines;
      this.line += part;
      if (i === parts.length - 1) return lines;
      lines.push(this.line);
      this.line = '';
    }
    return lines;
  }
}

/** Every line of a stream, decoded as a whole: a chunk may end inside a character. A line over `max` ends the stream. */
export function onLines(stream: Readable, handle: (line: string) => void, max?: number): void {
  const splitter = new LineSplitter(max);
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    for (const line of splitter.push(chunk)) if (line !== '') handle(line);
    if (splitter.tooLong) stream.destroy();
  });
}

type Id = string | number;
interface Message {
  id?: unknown;
  method?: unknown;
  params?: { requestId?: unknown };
  result?: { protocolVersion?: unknown; capabilities?: unknown; serverInfo?: { name?: unknown; version?: unknown } };
}

function parse(line: string): Message {
  try {
    return (JSON.parse(line) as Message | null) ?? {};
  } catch {
    return {};
  }
}

const isId = (id: unknown): id is Id => typeof id === 'string' || typeof id === 'number';

/** An error response has the id of the request too: only this shape is a server that is ready. */
const isInitialized = ({ result }: Message): boolean =>
  typeof result?.protocolVersion === 'string' && typeof result.serverInfo?.name === 'string' && typeof result.serverInfo.version === 'string'
  && typeof result.capabilities === 'object' && result.capabilities !== null && !Array.isArray(result.capabilities);

const failure = (id: Id, code: number, message: string): string => JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });

/**
 * One client over servers that come and go. The client notices none of it: a server after the first gets the client's
 * handshake again, a request waits while there is no server, and one that was lost with its server is answered with an
 * error. Whatever happens, a request gets one answer, and one that was answered with an error is given to no server
 * after that. test/wrapper.test.ts goes through every order of events.
 */
export class LastingSession {
  /** The client has an answer to its `initialize`. */
  greeted = false;
  /** The server is being given the handshake again; the client's own lines wait. */
  replaying = false;
  private send: ((line: string) => void) | null = null;
  private initialize: { id: Id; line: string } | null = null;
  private initialized: string | null = null;
  /** Requests the server has and still owes an answer. */
  private readonly owed = new Set<Id>();
  /** Lines no server has got. */
  private held: Array<{ id?: Id; line: string }> = [];
  /** Why there is no server, once that is known. */
  private why: string | null = null;
  private quietSince = 0;
  private onRefused: (() => void) | null = null;

  constructor(private readonly toClient: (line: string) => void) {}

  fromClient(line: string): void {
    const { id, method, params } = parse(line);
    const item = isId(id) && method !== undefined ? { id, line } : { line };
    if (method === 'initialize' && item.id !== undefined) {
      this.initialize = { id: item.id, line };
      this.initialized = null;
      this.greeted = false;
    }
    const ready = this.send !== null && !this.replaying;
    if (method === 'notifications/initialized') {
      this.initialized = line;
      if (this.greeted && !ready) return; // the replay ends with it
    }
    if (method === 'notifications/cancelled') { // nobody answers a cancelled request
      this.owed.delete(params?.requestId as Id);
      this.held = this.held.filter((h) => h.id === undefined || h.id !== params?.requestId);
    }
    if (ready) return this.pass(item);
    this.held.push(item);
    if (this.why === null) return;
    this.unavailable(this.why);
    if (item.id !== undefined) this.onRefused?.();
  }

  /** There is a server: `send` gives it a line. */
  connected(send: (line: string) => void): void {
    this.send = send;
    this.why = null;
    this.heard();
    this.replaying = this.greeted;
    if (this.replaying) send(this.initialize!.line);
    else this.release();
  }

  /** A line of the server. False when the server did not take the handshake it was given again. */
  fromServer(line: string): boolean {
    this.heard();
    const message = parse(line);
    const isAnswer = isId(message.id) && message.method === undefined;
    if (this.replaying) {
      if (!isAnswer || message.id !== this.initialize!.id) return true;
      if (!isInitialized(message)) return false;
      this.goOn();
      return true;
    }
    if (isAnswer) {
      if (!this.owed.delete(message.id as Id)) return true; // nobody waits for it
      if (message.id === this.initialize?.id) this.greeted = true;
    }
    this.toClient(line);
    return true;
  }

  /** The handshake is over, as far as this server goes. */
  goOn(): void {
    this.replaying = false;
    if (this.initialized !== null) this.send!(this.initialized);
    this.release();
  }

  /** The server is gone. What it did not get waits for the next one, the client's first `initialize` too. */
  lost(): void {
    this.send = null;
    this.replaying = false;
    for (const id of this.owed) {
      if (id === this.initialize?.id) this.held.unshift(this.initialize);
      else this.toClient(failure(id, -32001, 'memory-bank server restarted; in-flight request aborted — please retry'));
    }
    this.owed.clear();
  }

  /** No server can be had for now: what waits is answered, and so is what comes until there is one. */
  unavailable(why: string): void {
    this.why = why;
    for (const { id } of this.held.splice(0)) {
      if (id === undefined) continue;
      if (id === this.initialize?.id) this.greeted = true;
      this.toClient(failure(id, -32003, `memory-bank: the shared server is not available (${why}) — the call was not run; retry shortly`));
    }
  }

  /** Leave it without a server for a while, longer each time; after many times until somebody asks. */
  async rest(why: string, times: number): Promise<void> {
    this.unavailable(why);
    const asked = new Promise<void>((resolve) => { this.onRefused = resolve; });
    await new Promise((resolve) => { setTimeout(resolve, Math.min(30_000, 1_000 * 2 ** (times - 1))); });
    if (times > 10) await asked;
  }

  idle(): boolean {
    return this.owed.size === 0 && this.held.length === 0 && !this.replaying;
  }

  /** How long the server has said nothing while it owed an answer. */
  silentFor(now: number): number {
    return this.owed.size === 0 ? 0 : now - this.quietSince;
  }

  heard(): void {
    this.quietSince = Date.now();
  }

  private release(): void {
    for (const item of this.held.splice(0)) this.pass(item);
  }

  private pass({ id, line }: { id?: Id; line: string }): void {
    if (id !== undefined) {
      if (this.owed.size === 0) this.heard(); // a server that owed nothing was not silent
      this.owed.add(id);
    }
    this.send!(line);
  }
}
