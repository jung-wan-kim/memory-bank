import net from 'node:net';
import path from 'node:path';
import { embeddingsReady, initEmbeddings } from './embeddings.js';
import { computeInjectResult, type InjectResult } from './inject-core.js';
import { appendLedger } from './inject-ledger.js';
import { millisecondsOf, type HookInput } from './inject-protocol.js';
import { logSkipped, readRequest } from './inject-request.js';
import { startLiveIndexOfServer, type LiveIndex } from './live-index.js';
import { getIndexDir } from './paths.js';
import { ownVersion } from './proc.js';
import { validSessionCwd } from './session-context.js';
import { keepName, removeLeftovers, type NameKeeper } from './socket-name.js';
import { injectSocketPathIn, MAX_UNIX_SOCKET_PATH_BYTES } from './version-guard.js';

/**
 * The inject daemon: a unix socket in an MCP server that answers the prompt hook (inject-protocol.ts) with the model
 * the server has loaded anyway. A hook that has to load one itself takes seconds.
 *
 * There is one socket per index folder and version, and one server that has it (socket-name.ts).
 */
const IDLE_MS = millisecondsOf(process.env.MEMORY_BANK_INJECT_IDLE_MS, 10_000);
const LOOK_EVERY_MS = millisecondsOf(process.env.MEMORY_BANK_INJECT_RECLAIM_MS, 45_000);
const LONGEST_REQUEST_CHARS = 4_000_000; // configurable-ok: no prompt is that long
/** This version's socket, or null when no name for it is short enough for a socket. */
export const injectSocketPath = (): string | null => injectSocketPathIn(getIndexDir(), ownVersion());

type Answer = InjectResult & { sessionId?: string } | { error: string };

async function answerTo(line: string, sayWarming: () => void, live: LiveIndex | undefined): Promise<Answer> {
  const req = JSON.parse(line) as HookInput;
  const theirs = req.env.MEMORY_BANK_DB_PATH || req.env.TEST_DB_PATH || '';
  const own = process.env.MEMORY_BANK_DB_PATH || process.env.TEST_DB_PATH || '';
  const run = {
    req_id: String(req.req_id ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 40) || undefined,
    client_impl: req.client_impl === 'native' || req.client_impl === 'node' ? req.client_impl : undefined,
  };
  const request = readRequest(req);
  if (theirs === own) live?.follow(request.transcript);
  if (request.skip !== null) {
    logSkipped(request, run);
    return { context: '', ledgerKeys: [] };
  }
  // A folder or a database of this process may be another session's: the client computes the block in its own.
  const { prompt, project, sessionId, client, entrypoint } = request;
  if (!validSessionCwd(project)) return { error: 'bad-cwd' };
  if (theirs !== own || (own && !path.isAbsolute(own))) return { error: 'other-database' };
  if (!embeddingsReady()) sayWarming();
  const result = await computeInjectResult(prompt, project, 'daemon', sessionId || undefined, { client, entrypoint, ...run });
  return result.failed ? { error: 'failed' } : { ...result, sessionId };
}

/** One request per connection. Until it is there and after the answer nobody waits long; in between the client decides. */
function serve(conn: net.Socket, live: LiveIndex | undefined): void {
  const heard: string[] = [];
  let length = 0;
  const read = (chunk: string): void => {
    const end = chunk.indexOf('\n');
    heard.push(end < 0 ? chunk : chunk.slice(0, end));
    length += chunk.length;
    if (end < 0) {
      if (length > LONGEST_REQUEST_CHARS) conn.destroy();
      return;
    }
    conn.off('data', read);
    conn.setTimeout(0);
    void answerTo(heard.join(''), () => conn.write('warming\n'), live).catch((): Answer => ({ error: 'failed' })).then((answer) => {
      if ('error' in answer) {
        conn.end(`error ${answer.error}\n`);
      } else {
        const { context, ledgerKeys, sessionId } = answer;
        conn.once('data', (said: string) => { if (said === 'delivered\n') appendLedger(sessionId, new Set(), ledgerKeys); });
        conn.end(`ok ${Buffer.byteLength(context)}\n${context}`);
      }
      conn.setTimeout(IDLE_MS);
    });
  };
  conn.setEncoding('utf8');
  conn.on('data', read);
  conn.on('error', () => { /* the client is gone */ });
  conn.on('timeout', () => conn.destroy());
  conn.setTimeout(IDLE_MS);
}

/** Start answering prompt hooks from this process, or stand by for the server that does. It keeps no process alive. */
export function startInjectDaemon(): Pick<NameKeeper, 'owning' | 'close'> {
  const socket = injectSocketPath();
  if (socket === null) {
    console.error(`[memory-bank] inject daemon off: the socket path under ${getIndexDir()} is longer than a unix socket allows `
      + `(${MAX_UNIX_SOCKET_PATH_BYTES} bytes) — prompts are answered by the hook's own, slower computation. `
      + 'A shorter MEMORY_BANK_CONFIG_DIR / XDG_CONFIG_HOME turns the fast path back on.');
    return { owning: () => false, close: async () => {} };
  }
  let live: LiveIndex | undefined;
  const server = net.createServer((conn) => serve(conn, live));
  server.unref();
  server.on('error', () => { /* the name is looked at again */ });
  const keeper = keepName(server, socket, () => {
    // Only the server that answers loads the model, before the first prompt asks for it.
    initEmbeddings().catch(() => { /* the first request tries again */ });
    live?.stop();
    live = startLiveIndexOfServer();
    removeLeftovers(path.dirname(socket), socket).then((removed) => {
      if (removed > 0) console.error(`[memory-bank] removed ${removed} dead inject-daemon socket file(s)`);
    }, () => { /* another server does it */ });
  });
  const look = (): void => { keeper.look().catch(() => { /* the folder is gone: looked at again */ }); };
  const timer = setInterval(look, LOOK_EVERY_MS).unref();
  look();
  return { owning: keeper.owning, close: () => { clearInterval(timer); live?.stop(); return keeper.close(); } };
}
