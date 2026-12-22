#!/usr/bin/env node
/**
 * The MCP server of one session over stdio (dist/mcp-server.js, a bundle), and how the wrapper in cli/ joins a session to
 * the shared server without starting this file. It loads no database and no model: the servers that do are reached by
 * a path worked out at run time, which keeps them out of the bundle.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownCwd, ownLocale } from './own-cwd.js';
import { Relay, type Shared } from './relay.js';
import { childEnvFor } from './shared-identity.js';
import { sharedMode, type BrokenReason, type SessionLocalReason, type SharedMode } from './shared-mode.js';
import { EXIT_CANNOT_RUN, EXIT_INSTALL } from './shared-protocol.js';
import { LastingSession, onLines } from './wrapper-core.js';

// All the wrapper needs besides, in this one file.
export { compatibleNodeFor } from './node-abi.js';
export { takeLock } from './pid-lock.js';
export { INSTALL_DIR, packageAt } from './proc.js';
export { answersWithinMs, relayTimes } from './relay.js';
export { positiveMs } from './shared-protocol.js';
export { Supervisor } from './supervisor.js';
export { LastingSession, onLines };

const WHY_SESSION_LOCAL: Record<SessionLocalReason, string> = {
  'switch-off': 'MEMORY_BANK_SHARED_SERVER is off',
  'switch-off-file': 'shared-server.off is present in the index dir',
  windows: 'not available on Windows',
  'source-run': 'running from source — there is no compiled server to start',
  'relative-path': 'a path setting is relative and this process has no working directory to resolve it against',
  'socket-path-too-long': 'the index dir path is too long for a unix socket — a shorter MEMORY_BANK_CONFIG_DIR / XDG_CONFIG_HOME turns it on',
};
const WHY_BROKEN: Record<BrokenReason, string> = {
  'server-file-missing': 'dist/shared-server.js is missing next to dist/mcp-server.js',
  'no-version': 'the plugin version (package.json next to dist/) cannot be read',
};

export const modeOfThisSession = (): SharedMode => sharedMode({ entryUrl: import.meta.url, env: process.env, cwd: ownCwd() });

/** Pass the session on to the shared server, with what is this session's alone. */
export function joinSharedServer(mode: Shared, session: LastingSession, ended: (code: number) => void): Relay {
  const cwd = ownCwd();
  const child = childEnvFor(process.env, cwd);
  if (child.dropped.length > 0) {
    console.error('[memory-bank] these LLM settings of this session cannot be passed to the shared server (a relative path and no working '
      + `directory): ${child.dropped.join(', ')}. ask_avatar answers with an error in this session until they are absolute or unset; `
      + 'the other tools work. Set MEMORY_BANK_SHARED_SERVER=0 to run a server per session instead.');
  }
  return new Relay(mode, { cwd, env: child.env, envMissing: child.dropped, locale: ownLocale() }, session, ended);
}

async function main(): Promise<void> {
  const mode = modeOfThisSession();
  if (mode.kind === 'broken') {
    console.error(`[memory-bank] this install is incomplete: ${WHY_BROKEN[mode.reason]}. This session has no memory-bank tools until it is `
      + 'repaired (reinstall or update the plugin); set MEMORY_BANK_SHARED_SERVER=0 to run a server per session instead.');
    process.exit(EXIT_CANNOT_RUN);
  }
  if (mode.kind === 'shared') {
    const session = new LastingSession((line) => { process.stdout.write(`${line}\n`); });
    joinSharedServer(mode, session, (code) => process.exit(code));
    onLines(process.stdin, (line) => session.fromClient(line));
    process.stdin.on('end', () => process.exit(0));
    process.stdout.on('error', () => process.exit(0)); // the client is gone
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
    return;
  }
  console.error(`[memory-bank] shared server off: ${WHY_SESSION_LOCAL[mode.reason]} — this session runs its own server`);
  const entry = fileURLToPath(import.meta.url);
  const sessionLocal = pathToFileURL(path.join(path.dirname(entry), `stdio-server${path.extname(entry)}`));
  const { runStdioServer } = await import(sessionLocal.href) as typeof import('./stdio-server.js');
  await runStdioServer();
}

const program = process.argv[1];
if (program && fs.existsSync(program) && fs.realpathSync(program) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error('Server error:', error);
    process.exit(EXIT_INSTALL);
  });
}
