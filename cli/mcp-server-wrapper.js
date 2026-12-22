#!/usr/bin/env node
/**
 * What the plugin starts for a session. Claude Code does not start an MCP server again that ended, so this process stays
 * for as long as the session and keeps a server behind it (src/supervisor.ts).
 *
 * While the code on disk is the code this process runs, that is the relay to the shared server, in this process. After an
 * update, and for a session that does not share, it is a child: dist/mcp-server.js as it is on disk then.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  INSTALL_DIR, LastingSession, Supervisor, answersWithinMs, compatibleNodeFor, joinSharedServer, modeOfThisSession, onLines, packageAt, positiveMs,
  relayTimes, takeLock,
} from '../dist/mcp-server.js';

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || INSTALL_DIR;
const SERVER_PATH = path.join(PLUGIN_ROOT, 'dist', 'mcp-server.js');
const NPM_LOCK = path.join(PLUGIN_ROOT, '.npm.lock');
const NPM = {
  install: ['install', '--prefer-offline', '--no-audit', '--no-fund'],
  rebuild: ['rebuild'], // compiles anew the native modules an install left broken
};
if (!fs.existsSync(SERVER_PATH)) {
  console.error(`ERROR: MCP server not found at ${SERVER_PATH}\nPlease run: npm run build`);
  process.exit(1);
}
const isOwnInstall = fs.realpathSync(PLUGIN_ROOT) === fs.realpathSync(INSTALL_DIR);
const say = (text) => console.error(`memory-bank wrapper: ${text}`);

/** One npm at a time in this folder: a session that comes second waits for the first. Whether it worked. */
async function npm(what, why) {
  if (process.env.MEMORY_BANK_WRAPPER_NO_NPM === '1') return false;
  let lock = takeLock(NPM_LOCK);
  const second = !lock.acquired && !lock.problem;
  while (!lock.acquired && !lock.problem) {
    await new Promise((resolve) => { setTimeout(resolve, 250); });
    lock = takeLock(NPM_LOCK);
  }
  if (!lock.acquired || second) {
    lock.release?.();
    return second;
  }
  say(`running npm ${what} (${why})...`);
  const windows = process.platform === 'win32';
  const child = spawn(windows ? 'npm.cmd' : 'npm', NPM[what], { cwd: PLUGIN_ROOT, stdio: ['ignore', 'ignore', 'inherit'], shell: windows, timeout: 300_000 });
  const stop = () => child.kill();
  process.on('exit', stop);
  child.on('error', () => { /* 'close' follows */ });
  const code = await new Promise((resolve) => { child.on('close', resolve); });
  process.off('exit', stop);
  lock.release();
  say(code === 0 ? `npm ${what} done.` : `npm ${what} FAILED.`);
  return code === 0;
}

const session = new LastingSession((line) => { process.stdout.write(`${line}\n`); });
let ownIdentity;
const supervisor = new Supervisor(session, {
  versionOnDisk: () => packageAt(PLUGIN_ROOT)?.version ?? null,
  join(ended) {
    let mode = null;
    try { if (isOwnInstall) mode = modeOfThisSession(); } catch { /* it is being replaced: a child finds out for itself */ }
    if (mode?.kind !== 'shared') return null;
    ownIdentity ??= mode.identity;
    return mode.identity === ownIdentity ? joinSharedServer(mode, session, ended) : null;
  },
  // Under a node whose ABI matches the installed addon, checked per start and in another process: this one must not map it.
  spawnServer: () => spawn(compatibleNodeFor(PLUGIN_ROOT, 'memory-bank wrapper') ?? process.execPath, [SERVER_PATH], { stdio: ['pipe', 'pipe', 'inherit'] }),
  npm,
  exit(code) {
    process.stdout.write('', () => process.exit(code)); // once the last answers are out
    setTimeout(() => process.exit(code), 1_000);
  },
  say,
  replayWithinMs: answersWithinMs(relayTimes(process.env)) + 10_000,
});

onLines(process.stdin, (line) => session.fromClient(line));
process.stdin.on('end', () => supervisor.leave(0));
process.stdout.on('error', () => process.exit(0)); // the client is gone
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => supervisor.leave(128 + os.constants.signals[signal]));

const isInstalled = fs.existsSync(path.join(PLUGIN_ROOT, 'node_modules')) && !fs.existsSync(NPM_LOCK);
if (!isInstalled && !(await npm('install', 'first run')) && process.env.MEMORY_BANK_WRAPPER_NO_NPM !== '1') {
  console.error(`Please run manually: cd "${PLUGIN_ROOT}" && npm install`);
  process.exit(1);
}
supervisor.start();
setInterval(() => supervisor.changeToUpdate(), positiveMs(process.env.MEMORY_BANK_WRAPPER_POLL_MS, 45_000)).unref();
