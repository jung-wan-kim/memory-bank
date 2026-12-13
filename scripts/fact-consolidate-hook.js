#!/usr/bin/env node

/**
 * SessionStart Hook: Consolidate facts and inject context.
 *
 * Claude Code passes hook input as JSON on stdin:
 *   { "session_id": "...", "cwd": "...", "hook_event_name": "SessionStart", ... }
 *
 * Env vars (CWD / PROJECT_DIR / LAST_CONSOLIDATED_AT) remain as fallback
 * for manual invocation.
 *
 * The hook is registered WITHOUT `async` (hooks/hooks.json). Claude Code adds a
 * SessionStart hook's plain stdout to the session only when the hook runs
 * synchronously — while it was `async: true` the key-facts block reached Codex
 * (whose wrapper reads stdout) but never Claude Code (verified 2026-10-03).
 * Synchronous means Claude's first response waits for this process, so:
 *  - it reads through a READ-ONLY handle (openReadOnlyDatabase): no migrations,
 *    no write lock, never queued behind the workers below;
 *  - its imports stay light — no embedding model (embedding-version.ts split);
 *  - it reads and prints FIRST, then starts every slow step as a detached child
 *    it never waits for:
 *     - fact-consolidate-worker.js — LLM-based consolidation. Started only
 *       when it has something to do: the read-only handle that reads the key
 *       facts also asks whether an active fact lies after the consolidation
 *       cursor and whether a failure backoff is running
 *       (consolidate-health.ts). While consolidation was stuck the worker was
 *       started up to 839 times a day to fail on the same fact.
 *     - session-start-maintenance.js — pending-work probes (~3.9s) that decide
 *       whether to resume the re-embed / ontology / extraction backfill workers
 * Measured 2026-10-03: ~0.17s wall per run (fresh node process, warm cache).
 * hooks.json caps it at 5s (~30x that) — a bound on how long a cold or wedged
 * start can hold the first response, at the cost of that session's key facts.
 *
 * The printed facts are recorded in the session's injection ledger, so the
 * per-prompt injection does not repeat a fact this block already showed.
 * Each run appends one `via:'session-start'` line to the injection log (status,
 * count, chars, ids, session_key, source) — the block was invisible before.
 *
 * Session continuity and the intent profile are opt-in
 * (MEMORY_BANK_SESSION_CONTINUITY=1, MEMORY_BANK_INTENT_PROFILE=1). They compared
 * the absolute cwd against exchanges' slug column and so never printed anything;
 * with that fixed, the intent profile costs ~3s on large projects and its
 * "frequent tools" are historical (a since-banned browser plugin topped the list),
 * so neither turns on until its value is measured.
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { openReadOnlyDatabase } from '../dist/db.js';
import { getTopFacts, topFactsGlobalMax } from '../dist/fact-db.js';
import { factTextKey, truncateFact } from '../dist/fact-text.js';
import { categoryLabel } from '../dist/fact-validity.js';
import { loadLedger, appendLedger } from '../dist/inject-ledger.js';
import { appendInjectLog, pluginVersion, sessionKey, shortId } from '../dist/inject-log.js';
import { readHookInput } from '../dist/hook-stdin.js';
import { ensureNativeAbi } from '../dist/node-abi.js';
import { consolidateWorkerGate } from '../dist/consolidate-health.js';

/** Upper bound for the whole block (10 facts × 160 chars cap ≈ 1,700 worst case). */
const BLOCK_CHAR_BUDGET = 1500; // Fixed SessionStart context budget. // configurable-ok

/**
 * Write to stdout; resolves true once the write has gone through, false when it
 * failed (the host already left — EPIPE). The facts printed here are recorded
 * in the session ledger only on true: recorded but never delivered, the key
 * facts would be filtered out of every prompt for the rest of the session.
 * Same rule as deliver() in inject-context.js.
 */
function writeOut(text) {
  return new Promise((resolve) => {
    process.stdout.on('error', () => { /* host gone — the write callback sees it */ });
    process.stdout.write(text, (err) => resolve(!err));
  });
}

/**
 * Whether the consolidate worker has anything to do, asked on the hook's
 * read-only handle. A check that fails starts the worker as before — it does
 * its own checks, and its failures reach its log; not starting it on a failed
 * check would stop consolidation without a trace.
 */
function consolidateGate(db) {
  try {
    return consolidateWorkerGate(db, new Date(), pluginVersion() ?? null);
  } catch (error) {
    return { start: true, reason: `check failed: ${error instanceof Error ? error.message : error}` };
  }
}

async function main() {
  // Before stdin: re-runs under a node that can load better-sqlite3 (node-abi.ts).
  ensureNativeAbi('fact-consolidate');
  const raw = await readHookInput(process.stdin, 3000);
  let input = {};
  try { input = JSON.parse(raw); } catch { /* not JSON — fall back to env */ }

  const project = input.cwd || process.env.CWD || process.env.PROJECT_DIR || process.cwd();
  const t0 = Date.now();
  const logBase = {
    via: 'session-start',
    project,
    has_session: Boolean(input.session_id),
    session_key: sessionKey(input.session_id),
    source: typeof input.source === 'string' ? input.source : undefined,
    plugin_version: pluginVersion(),
  };

  try {
    // 1. Key facts — read-only, before any worker is started (header). A read
    //    failure is reported on stderr and must not stop the workers below.
    //    (delivery state lives outside the try so an error after delivery still logs it)
    const shown = [];
    let delivered = false;
    let block = '';
    // Decided on the same read-only handle (below); stays "start" when the
    // handle cannot be opened or the key-facts read throws before the check.
    let gate = { start: true, reason: 'not checked' };
    try {
      const db = openReadOnlyDatabase();
      if (!db) gate = { start: false, reason: 'no database' };
      if (db) try {
        gate = consolidateGate(db);
        const lines = [];
        let chars = 0;
        // Project facts first, then at most MEMORY_BANK_KEY_FACTS_GLOBAL_MAX (default 3) global ones.
        const globalMax = topFactsGlobalMax(process.env.MEMORY_BANK_KEY_FACTS_GLOBAL_MAX);
        for (const fact of getTopFacts(db, project, 10, { globalMax })) {
          // categoryLabel, not the stored value: a row stored before the writers folded
          // categories (an older version's sync import) can hold a newline or any length.
          const line = `- [${categoryLabel(fact.category)}] ${truncateFact(fact.fact)} (consolidated count: ${fact.consolidated_count})`;
          if (chars + line.length > BLOCK_CHAR_BUDGET) break;
          lines.push(line);
          shown.push(fact);
          chars += line.length + 1;
        }
        if (lines.length > 0) {
          block = ['', '# Project Key Facts (auto-recalled)', ...lines].join('\n') + '\n';
          delivered = await writeOut(block);
        }
      } finally {
        db.close();
      }
      // Same keys the per-prompt injection dedups on (id + text) — see header.
      if (delivered && shown.length > 0 && input.session_id) {
        appendLedger(input.session_id, loadLedger(input.session_id),
          shown.flatMap((f) => [f.id, factTextKey(f)]));
      }
      const ids = shown.map((f) => shortId(f.id));
      if (!db) appendInjectLog({ ...logBase, status: 'skipped', reason: 'no-db', duration_ms: Date.now() - t0 });
      else if (shown.length === 0) appendInjectLog({ ...logBase, status: 'no-match', injected: 0, duration_ms: Date.now() - t0 });
      else if (delivered) appendInjectLog({ ...logBase, status: 'injected', injected: shown.length, chars: block.length, injected_ids: ids, duration_ms: Date.now() - t0 });
      else appendInjectLog({ ...logBase, status: 'error', injected: 0, error: 'stdout write failed', gated_ids: ids, duration_ms: Date.now() - t0 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('fact-consolidate: key facts unavailable:', message);
      appendInjectLog({
        ...logBase, status: 'error', error: message.slice(0, 300), injected: delivered ? shown.length : 0,
        ...(delivered ? { chars: block.length, injected_ids: shown.map((f) => shortId(f.id)) } : {}),
        duration_ms: Date.now() - t0,
      });
    }

    // 2. Offload slow work to detached children this hook never waits for:
    //    LLM consolidation, and the pending-work probes for backfill workers.
    //    MEMORY_BANK_SESSION_START_SPAWN=0 skips them (tests run this hook for
    //    its output and must not start LLM workers against a fixture DB).
    const here = path.dirname(fileURLToPath(import.meta.url));
    const spawnWorkers = process.env.MEMORY_BANK_SESSION_START_SPAWN !== '0';
    // Tests run with spawning off: say what would have happened (stderr is not session context).
    if (!spawnWorkers) console.error(`fact-consolidate: would ${gate.start ? 'start' : 'skip'} fact-consolidate-worker.js (${gate.reason})`);
    for (const [script, env] of !spawnWorkers ? [] : [
      ...(gate.start ? [['fact-consolidate-worker.js', { ...process.env, CWD: project }]] : []),
      ['session-start-maintenance.js', { ...process.env }],
    ]) {
      try {
        const child = spawn(process.execPath, [path.join(here, script)], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env,
        });
        child.unref();
      } catch {
        // Non-fatal: background work resumes on a later session
      }
    }

    // 3. Last session context (for continuity) — opt-in, see header
    if (process.env.MEMORY_BANK_SESSION_CONTINUITY === '1') try {
      const { getLastSessionContext, formatSessionContinuity } = await import('../dist/session-continuity.js');
      const lastSession = getLastSessionContext(project);
      if (lastSession) {
        console.log('');
        console.log(formatSessionContinuity(lastSession));
      }
    } catch {
      // Non-fatal: session continuity is best-effort
    }

    // 4. Project intent profile — opt-in, see header
    if (process.env.MEMORY_BANK_INTENT_PROFILE === '1') try {
      const { predictIntent, formatIntentContext } = await import('../dist/intent-predictor.js');
      const intent = predictIntent(project);
      const intentCtx = formatIntentContext(intent);
      if (intentCtx) {
        console.log('');
        console.log(intentCtx);
      }
    } catch {
      // Non-fatal: intent prediction is best-effort
    }
  } catch (error) {
    console.error('fact-consolidate: Error:', error instanceof Error ? error.message : error);
    // Don't block session start on consolidation failure
    process.exit(0);
  }
}

main();
