#!/usr/bin/env node
// SessionStart hook: take over what other devices put into sync/ (src/sync-import.ts, which says what it passed over).
import { appendJsonLog } from '../dist/files.js';
import { ensureNativeAbi } from '../dist/node-abi.js';
import { importFromSync } from '../dist/sync-import.js';
import { messageOf } from '../dist/text.js';

ensureNativeAbi('sync-import');
try {
  const { newFacts, newDomains, newRelations } = await importFromSync();
  if (newFacts + newDomains > 0) console.log(`sync-import: +${newFacts} facts, +${newDomains} domains, +${newRelations} relations`);
} catch (error) {
  console.error('sync-import: Error:', messageOf(error)); // the session goes on, and nobody sees this
  appendJsonLog('sync-import', { action: 'failed', error: messageOf(error) });
}
