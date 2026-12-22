#!/usr/bin/env node
// For programs that end sessions of other agents: write what is new into sync/ (src/sync-export.ts). Claude Code does not
// run it: there the worker of the extraction does this when it is done (fact-extract-worker.js).
import { ensureNativeAbi } from '../dist/node-abi.js';
import { describeExport, exportForSync } from '../dist/sync-export.js';
import { messageOf } from '../dist/text.js';

ensureNativeAbi('sync-export');
try {
  console.log(`sync-export: ${describeExport(exportForSync())}`);
} catch (error) {
  console.error('sync-export: Error:', messageOf(error)); // the session has ended, nobody waits for this
}
