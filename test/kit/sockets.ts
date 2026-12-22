/**
 * Unix sockets in memory, for code that runs on the clock of a test (clock.ts):
 * vi.mock('node:net', async () => (await import('./kit/sockets.js')).netModule);
 */
import { EventEmitter } from 'node:events';

type Accept = (socket: FakeSocket) => void;
/** What is at a path: who takes its connections, or null for a file nobody listens on. */
export const sockets = new Map<string, Accept | null>();
/** Told of every attempt to connect. */
export const onConnect: { call: (path: string) => void } = { call: () => {} };

export class FakeSocket extends EventEmitter {
  destroyed = false;
  peer: FakeSocket | null = null;
  setEncoding(): this { return this; }
  setTimeout(): this { return this; }
  write(text: string): boolean {
    if (!this.destroyed) queueMicrotask(() => { if (this.peer && !this.peer.destroyed) this.peer.emit('data', text); });
    return true;
  }
  destroySoon(): void { queueMicrotask(() => this.destroy()); }
  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => { this.emit('close'); this.peer?.destroy(); });
    return this;
  }
}

export function connect(path: string): FakeSocket {
  const here = new FakeSocket();
  onConnect.call(path);
  queueMicrotask(() => {
    if (here.destroyed) return;
    const accept = sockets.get(path);
    if (!accept) {
      here.emit('error', Object.assign(new Error('connect'), { code: accept === null ? 'ECONNREFUSED' : 'ENOENT' }));
      here.destroy();
      return;
    }
    const there = new FakeSocket();
    here.peer = there;
    there.peer = here;
    here.emit('connect');
    accept(there);
  });
  return here;
}

class FakeListener extends EventEmitter {
  private path = '';
  constructor(private readonly accept: Accept) { super(); }
  listen(path: string, done: () => void): void {
    queueMicrotask(() => {
      if (sockets.has(path)) return this.emit('error', Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' }));
      this.path = path;
      sockets.set(path, this.accept);
      done();
    });
  }
  /** Like libuv: whatever has the name now loses it. */
  close(): void { sockets.delete(this.path); }
  unref(): void {}
}

const netModuleParts = { connect, createServer: (accept: Accept) => new FakeListener(accept) };
export const netModule = { default: netModuleParts, ...netModuleParts };
