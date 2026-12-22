#!/usr/bin/env node
/**
 * SessionEnd hook. Extraction takes longer than a hook may, so a detached worker does it and this process ends at once.
 * Input: JSON on stdin ({ session_id, cwd, reason }), or SESSION_ID and CWD when it is run by hand.
 */
import { readHookInput } from '../dist/hook-stdin.js';
import { ensureNativeAbi } from '../dist/node-abi.js';
import { startDetached } from '../dist/proc.js';

ensureNativeAbi('fact-extract'); // first, for it may start this script again under another node, which the worker then inherits
let input = {};
try { input = JSON.parse(await readHookInput(process.stdin, 3000)) ?? {}; } catch { /* run by hand */ }

const sessionId = input.session_id || process.env.SESSION_ID;
if (!sessionId) {
  console.log('fact-extract: session_id not found in stdin/env, skipping');
  process.exit(0);
}
startDetached('scripts/fact-extract-worker.js', [], {
  env: {
    ...process.env, SESSION_ID: sessionId,
    CWD: input.cwd || process.env.CWD || process.env.PROJECT_DIR || process.cwd(),
    SESSION_END_REASON: typeof input.reason === 'string' ? input.reason : '',
  },
});
console.log(`fact-extract: queued session ${sessionId}`);
process.exit(0);
