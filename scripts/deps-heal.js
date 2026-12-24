#!/usr/bin/env node
// Have npm install what is missing in the given folder, or compile its native modules anew. The wrapper of the server and
// src/deps-heal.ts start it, and both may be gone before it is done; the lock keeps two of it apart.
import fs from 'node:fs';
import { reasonNotToSync } from '../dist/due.js';
import { compatibleNode } from '../dist/node-abi.js';
import { npm } from '../dist/npm.js';
import { INSTALL_DIR, startDetached } from '../dist/proc.js';

// 'exit' does not come when a signal ends the process, and npm ends at that: it would go on beside the next one.
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(143));

const [folder, what = 'install', why = 'a dependency is missing'] = process.argv.slice(2);
const worked = await npm(folder, what, why, (text) => console.error(`[${new Date().toISOString()}] ${text}`));
// The sessions that began meanwhile could not index anything, and nobody knows when another one begins.
if (worked && fs.realpathSync(folder) === fs.realpathSync(INSTALL_DIR) && !reasonNotToSync()) {
  const node = compatibleNode('deps-heal');
  if (node) startDetached('dist/sync-cli.js', ['--index-only'], { by: node });
}
process.exit(worked === false ? 1 : 0); // the time limit of an npm that could not be started would keep it here
