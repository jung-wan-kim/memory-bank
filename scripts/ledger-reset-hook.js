#!/usr/bin/env node
/**
 * SessionStart hook, registered for `compact` only: forget what the session was shown. A compaction puts a summary in
 * the place of the conversation and keeps the session id: without this, the facts that went with the conversation
 * would never be shown again. It must not be `async`, the next prompt reads the ledger.
 *
 * After any other start the session still holds what it was shown, so the source is checked here as well. Nothing is
 * printed: what a SessionStart hook prints goes into the session.
 */
import { readHookInput } from '../dist/hook-stdin.js';
import { resetLedger } from '../dist/inject-ledger.js';
import { appendInjectLog, pluginVersion, sessionKey } from '../dist/inject-log.js';

async function main() {
  let input = null;
  try { input = JSON.parse(await readHookInput(process.stdin, 3000)); } catch { /* nothing to act on */ }
  if (!input || typeof input !== 'object' || input.source !== 'compact') return;

  const began = Date.now();
  const log = (entry) => appendInjectLog({
    via: 'session-start', source: 'compact', project: typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd(),
    has_session: Boolean(input.session_id), session_key: sessionKey(input.session_id), plugin_version: pluginVersion(),
    ...entry, duration_ms: Date.now() - began,
  });
  try {
    const cleared = resetLedger(input.session_id);
    if (cleared === null) log({ status: 'error', error: 'no usable session id — ledger not reset' });
    else log({ status: 'ledger-reset', ledger_cleared: cleared });
  } catch (error) {
    console.error('ledger-reset: could not clear the session ledger:', error.message);
    log({ status: 'error', error: `ledger not reset: ${error.message}`.slice(0, 300) });
  }
}

main();
