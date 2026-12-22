#!/usr/bin/env node
/**
 * SessionEnd hook. Extraction takes longer than a hook may, so a detached worker does it and this process ends at once.
 * Input: JSON on stdin ({ session_id, cwd, reason }), or SESSION_ID and CWD when it is run by hand.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readHookInput } from '../dist/hook-stdin.js';
import { ensureNativeAbi } from '../dist/node-abi.js';

const readStdin = () => readHookInput(process.stdin, 3000);

ensureNativeAbi('fact-extract'); // first, for it may start this script again under another node, which the worker then inherits
let input = {};
try { input = JSON.parse(await readStdin()) ?? {}; } catch { /* run by hand */ }

const sessionId = input.session_id || process.env.SESSION_ID;
if (!sessionId) {
  console.log('fact-extract: session_id not found in stdin/env, skipping');
  process.exit(0);
}
const worker = spawn(process.execPath, [fileURLToPath(new URL('fact-extract-worker.js', import.meta.url))], {
  detached: true, stdio: 'ignore', windowsHide: true,
  env: {
    ...process.env, SESSION_ID: sessionId,
    CWD: input.cwd || process.env.CWD || process.env.PROJECT_DIR || process.cwd(),
    SESSION_END_REASON: typeof input.reason === 'string' ? input.reason : '',
  },
});
worker.unref();
console.log(`fact-extract: queued session ${sessionId} (worker pid ${worker.pid})`);
process.exit(0);
