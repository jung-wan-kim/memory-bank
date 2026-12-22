import { selfHealDeps } from './deps-heal.js';
import { appendLedger } from './inject-ledger.js';
import { appendInjectLog, pluginVersion, sessionKey, type InjectLogEntry } from './inject-log.js';
import { HOOK_BUDGET_MS, LOG_MARGIN_MS, millisecondsOf, MIN_COMPUTE_MS, type HookInput } from './inject-protocol.js';
import { logSkipped, readRequest } from './inject-request.js';
import { compatibleNode, nativeAbiMismatch, rerunWithInput } from './node-abi.js';
import { INSTALL_DIR } from './proc.js';
import { messageOf } from './text.js';

/**
 * The block of a prompt that no daemon answers (`reason`), computed in the hook's own process: `script` is that hook,
 * `print` hands a block to the host and says whether it got there. The host drops the output of a hook that takes too
 * long and lets it write nothing any more, so what cannot be finished in time is not begun, and what is not finished
 * is given up while there is time to say so.
 */
export async function computeHere(input: HookInput, reason: string, script: string, print: (block: string) => Promise<boolean>): Promise<void> {
  const request = readRequest(input);
  if (request.skip !== null) return logSkipped(request, input);
  const { prompt, project, sessionId, client, entrypoint } = request;
  const { req_id, client_impl } = input;
  const meta = { client, entrypoint, req_id, client_impl, fallback_reason: reason };
  const log = (status: 'skipped' | 'error', entry: Partial<InjectLogEntry>): void => appendInjectLog({
    status, project, prompt_len: prompt.length, via: 'fallback', has_session: sessionId !== '', session_key: sessionKey(sessionId),
    plugin_version: pluginVersion(), ...meta, ...entry,
  });
  // Without a project the search would be about all of them.
  if (project === '') return log('error', { error: 'the prompt came without a working directory, and that of the hook is gone' });
  // The daemon is there but busy. Its answer may still be on the way, and the same work once more takes longer.
  if (reason === 'daemon-timeout' && process.env.MEMORY_BANK_INJECT_COLD_ON_TIMEOUT === '0') return log('skipped', { reason });

  const budget = millisecondsOf(process.env.MEMORY_BANK_INJECT_HOOK_BUDGET_MS, HOOK_BUDGET_MS);
  const spent = Math.round(process.uptime() * 1000);
  const left = budget - LOG_MARGIN_MS - spent;
  if (left < MIN_COMPUTE_MS) return log('skipped', { reason: 'hook-budget', duration_ms: spent });
  const began = Date.now();

  if (!process.env.MEMORY_BANK_INJECT_FALLBACK_REASON && nativeAbiMismatch() !== null) {
    const node = compatibleNode('inject-context');
    if (node && node !== process.execPath) {
      const failure = rerunWithInput(node, script, input.stdin, { MEMORY_BANK_INJECT_FALLBACK_REASON: reason, MEMORY_BANK_INJECT_REQ_ID: req_id }, left);
      if (failure) log('error', { error: `native-ABI re-run under ${node} failed: ${failure}`, duration_ms: Date.now() - began });
      return;
    }
  }

  const timer = setTimeout(() => {
    log('error', { duration_ms: left, error: `cold fallback not finished after ${left}ms — stopped inside the ${budget}ms hook budget, nothing injected` });
    process.exit(0);
  }, left);
  try {
    const { computeInjectResult } = await import('./inject-core.js');
    const { context, ledgerKeys } = await computeInjectResult(prompt, project, 'fallback', sessionId || undefined, meta);
    if (context && await print(context)) appendLedger(sessionId, new Set(), ledgerKeys);
  } catch (error) {
    // The computation logs what goes wrong in it. This is a module that does not load.
    const message = messageOf(error);
    console.error(`[${new Date().toISOString()} v${pluginVersion() ?? '?'}] inject-context: error: ${message}`);
    log('error', { error: message.slice(0, 300), duration_ms: Date.now() - began });
    if (/Cannot find (package|module)|ERR_MODULE_NOT_FOUND/.test(message)) selfHealDeps(INSTALL_DIR, 'inject-context');
  } finally {
    clearTimeout(timer);
  }
}
