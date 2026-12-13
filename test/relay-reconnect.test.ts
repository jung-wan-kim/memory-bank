import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REPO, StdioSession, responsesOf, sharedEnv, shortTmpDir, sleep, waitFor } from './helpers/shared-harness.js';

// Use the source relay and a private socket. No real server, account or index is opened.
describe.skipIf(process.platform === 'win32')('private MCP handshake on reconnect', () => {
  let dir: string;
  let listener: net.Server;
  let client: StdioSession | undefined;
  let sockets: net.Socket[];
  let calls: number[];
  let replay: (() => void) | undefined;
  let hello: { mb_relay: number; ok: boolean; pid: number; version: string };
  const init = { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {},
    serverInfo: { name: 'memory-bank', version: '1' } } };

  beforeEach(async () => {
    dir = shortTmpDir('mbr-');
    sockets = [];
    calls = [];
    replay = undefined;
    hello = { mb_relay: 1, ok: true, pid: process.pid, version: '1' };
    listener = net.createServer(socket => {
      const connection = sockets.push(socket);
      socket.on('error', () => {});
      createInterface({ input: socket }).on('line', line => {
        const msg = JSON.parse(line);
        if (msg.mb_relay) socket.write(JSON.stringify(hello) + '\n');
        if (msg.method === 'initialize') {
          const accept = () => socket.write(JSON.stringify(init) + '\n');
          if (connection === 2) replay = accept;
          else accept();
        }
        if (msg.method === 'tools/call') {
          calls.push(connection);
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { connection } }) + '\n');
        }
      });
    });
    await new Promise<void>(resolve => listener.listen(path.join(dir, 'test.sock'), resolve));
  });

  afterEach(async () => {
    client?.kill();
    await client?.waitForExit();
    client = undefined;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => listener.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function start() {
    const mode = { socketPath: path.join(dir, 'test.sock'), indexDir: dir, identity: 'test', version: '1' };
    const entry = `import { runRelay } from "./src/relay.ts";
      runRelay(${JSON.stringify(mode)}, { cwd: null, env: {}, envMissing: [], locale: null });`;
    client = new StdioSession('--import', {
      cwd: REPO, args: ['tsx', '--input-type=module', '-e', entry],
      env: sharedEnv(dir, { MEMORY_BANK_RELAY_HELLO_MS: '750', MEMORY_BANK_RELAY_STABLE_MS: '1' }),
    });
    return client;
  }

  it.each(['wrong version', 'invalid pid'])('does not forward a client call to a peer with %s', async reason => {
    if (reason === 'wrong version') hello.version = 'other';
    else hello.pid = 0;
    const s = start();
    s.post('tools/call', { name: 'tag_fact' });
    await waitFor('rejection or unwanted call', () => s.exit || calls.length);
    expect(calls).toEqual([]);
    expect(s.exit?.code).toBe(1);
  });

  it.each(['close', 'error', 'invalid result', 'silence', 'success'])('settles queued writes exactly once on %s', async action => {
    const s = start();
    expect((await s.initialize()).result).toEqual(init.result);
    sockets[0].destroy();
    await waitFor('second initialize', () => replay);
    const id = s.post('tools/call', { name: 'tag_fact' });
    await sleep(75); // the relay receives the call while waiting for initialize
    if (action === 'close') sockets[1].destroy();
    if (action === 'error') sockets[1].write(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'failed' } }) + '\n');
    if (action === 'invalid result') sockets[1].write(JSON.stringify({ ...init, result: {} }) + '\n');
    if (action === 'success') replay!();
    const result = await s.response(id, 3000);
    if (action === 'success') {
      expect(result.result.connection).toBe(2);
      expect(calls).toEqual([2]);
    } else {
      expect(result.error).toBeDefined();
      await waitFor('a new connection', () => sockets.length >= 3);
      expect((await s.request('tools/call', { name: 'list_tags' })).result.connection).toBe(3);
      expect(calls).toEqual([3]);
    }
    expect(responsesOf(s).filter(m => m.id === id)).toHaveLength(1);
  });
});
