import fs from 'node:fs';
import path from 'node:path';
import { INSTALL_DIR, startDetached } from './proc.js';
import { messageOf } from './text.js';

/**
 * An install can be there without its dependencies: an update that left out `npm install`, a copy of the plugin cache
 * from another computer, optional packages that were not fetched. Whoever finds that out first has them installed.
 * This module loads nothing but node's own ones, so it works in such an install.
 */

/** Install the dependencies in the background, once per install: what failed then would fail again. Whether this call began it. */
export function selfHealDeps(label: string, root = INSTALL_DIR): boolean {
  try {
    fs.writeFileSync(path.join(root, '.deps-heal-attempted'), new Date().toISOString(), { flag: 'wx' });
  } catch {
    return false;
  }
  startDetached('scripts/deps-heal.js', [root]);
  console.error(`${label}: dependencies are missing — npm install runs in the background (it is tried once)`);
  return true;
}

/**
 * Call it when the Agent SDK fails: its program is an optional package for each platform. The error itself counts as one
 * that passes (llm-error-class.ts), so the work waits for the install and is not left out.
 */
export function noteSdkFailure(error: unknown, label: string, root?: string): void {
  if (!/native cli binary for \S+ not found/i.test(messageOf(error))) return;
  const next = selfHealDeps(label, root) ? 'the work is held until the install is done'
    : 'an install was tried before; reinstall the plugin (claude plugin update memory-bank@memory-bank-dev)';
  console.error(`${label}: the program of the Agent SDK for ${process.platform}-${process.arch} is missing — ${next}`);
}
