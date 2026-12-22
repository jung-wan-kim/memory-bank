#!/usr/bin/env node

/**
 * SessionStart hook: prints the key facts of the project and starts the background work of a session.
 * Input: JSON on stdin ({ session_id, cwd, source, … }); CWD or PROJECT_DIR stand in for it when it is run by hand.
 *
 * The output reaches the session only while the hook is registered without `async`, so Claude's first answer waits
 * for this process (hooks.json allows 5 s). It reads through a read-only handle, which waits for no lock, imports
 * neither the model nor src/db.ts with everything that writes, prints first, and leaves what is slow to children it
 * does not wait for. The printed facts go into the ledger of the session, which keeps the prompt hook from showing
 * them again.
 *
 * MEMORY_BANK_SESSION_CONTINUITY=1 adds what the last session was about, MEMORY_BANK_INTENT_PROFILE=1 which tools the
 * project uses. MEMORY_BANK_SESSION_START_SPAWN=0: say what would be started instead of starting it (tests).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { reasonToSkipConsolidation } from '../dist/consolidate-health.js';
import { factTextKey, truncateFact } from '../dist/fact-text.js';
import { categoryLabel } from '../dist/fact-validity.js';
import { readHookInput } from '../dist/hook-stdin.js';
import { appendLedger, loadLedger } from '../dist/inject-ledger.js';
import { appendInjectLog, pluginVersion, sessionKey, shortId } from '../dist/inject-log.js';
import { ensureNativeAbi } from '../dist/node-abi.js';
import { getDbPath } from '../dist/paths.js';
import { head, messageOf } from '../dist/text.js';
import { getTopFacts, topFactsGlobalMax } from '../dist/top-facts.js';

const FACTS = 10;
const BLOCK_CHAR_BUDGET = 1500; // configurable-ok: the established size of the block

/** Resolves to whether the text went through. The host may be gone; what it never got must not count as shown. */
const deliver = (text) => new Promise((resolve) => {
  process.stdout.on('error', () => { /* the callback hears of it too */ });
  process.stdout.write(text, (error) => resolve(!error));
});

/** The facts that fit, the project's own first, and their block. */
function keyFacts(db, project) {
  const shown = [];
  let block = '\n# Project Key Facts (auto-recalled)\n';
  let room = BLOCK_CHAR_BUDGET;
  const globalMax = topFactsGlobalMax(process.env.MEMORY_BANK_KEY_FACTS_GLOBAL_MAX);
  for (const fact of getTopFacts(db, project, FACTS, { globalMax })) {
    const line = `- [${categoryLabel(fact.category)}] ${truncateFact(fact.fact)} (consolidated count: ${fact.consolidated_count})\n`;
    if (line.length > room) break;
    room -= line.length;
    block += line;
    shown.push(fact);
  }
  return { shown, block };
}

/** Why the consolidation worker need not run. When that cannot be told it is started: it looks again, and has a log. */
function reasonToSkip(db) {
  try {
    return reasonToSkipConsolidation(db, new Date(), pluginVersion() ?? null);
  } catch {
    return null;
  }
}

function start(script) {
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), script);
    spawn(process.execPath, [file], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* the next session starts it */ }
}

// Before stdin is read: goes on under another node when this one cannot load better-sqlite3.
ensureNativeAbi('fact-consolidate');
let input = {};
try { input = JSON.parse(await readHookInput(process.stdin, 3000)) ?? {}; } catch { /* not JSON: run by hand */ }
const project = input.cwd || process.env.CWD || process.env.PROJECT_DIR || process.cwd();
const startedAt = Date.now();

let skipConsolidation = null;
let outcome = { status: 'skipped', reason: 'no-db' };
try {
  const db = fs.existsSync(getDbPath()) ? new Database(getDbPath(), { readonly: true, fileMustExist: true }) : null;
  if (!db) skipConsolidation = 'no database';
  else try {
    skipConsolidation = reasonToSkip(db);
    const { shown, block } = keyFacts(db, project);
    const ids = shown.map(({ id }) => shortId(id));
    const delivered = shown.length > 0 && await deliver(block);
    if (delivered) outcome = { status: 'injected', injected: shown.length, chars: block.length, injected_ids: ids };
    else if (shown.length > 0) outcome = { status: 'error', injected: 0, error: 'stdout write failed', gated_ids: ids };
    else outcome = { status: 'no-match', injected: 0 };
    if (delivered && input.session_id) {
      appendLedger(input.session_id, loadLedger(input.session_id), shown.flatMap((fact) => [fact.id, factTextKey(fact)]));
    }
  } finally {
    db.close();
  }
} catch (error) {
  console.error('fact-consolidate: key facts unavailable:', messageOf(error));
  // What was delivered before the failure was delivered.
  outcome = { injected: 0, ...outcome, status: 'error', reason: undefined, error: head(messageOf(error), 300) };
}
appendInjectLog({
  via: 'session-start', project, has_session: Boolean(input.session_id), session_key: sessionKey(input.session_id),
  source: typeof input.source === 'string' ? input.source : undefined, plugin_version: pluginVersion(),
  ...outcome, duration_ms: Date.now() - startedAt,
});

if (process.env.MEMORY_BANK_SESSION_START_SPAWN === '0') {
  console.error(`fact-consolidate: would ${skipConsolidation ? 'skip' : 'start'} fact-consolidate-worker.js (${skipConsolidation ?? 'pending facts'})`);
} else {
  if (!skipConsolidation) start('fact-consolidate-worker.js');
  start('session-start-maintenance.js');
}

const extras = {
  MEMORY_BANK_SESSION_CONTINUITY: async () => {
    const { getLastSessionContext, formatSessionContinuity } = await import('../dist/session-continuity.js');
    const last = getLastSessionContext(project, input.session_id);
    return last ? formatSessionContinuity(last) : '';
  },
  MEMORY_BANK_INTENT_PROFILE: async () => {
    const { predictIntent, formatIntentContext } = await import('../dist/intent-predictor.js');
    return formatIntentContext(predictIntent(project));
  },
};
for (const [setting, describe] of Object.entries(extras)) {
  if (process.env[setting] !== '1') continue;
  const text = await describe().catch((error) => { console.error(`fact-consolidate: ${setting}:`, messageOf(error)); });
  if (text) console.log(`\n${text}`);
}
