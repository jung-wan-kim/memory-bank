#!/usr/bin/env node
/**
 * Remove the shorter rows of turns that are indexed more than once (src/snapshot-dedupe.ts).
 *
 *   node scripts/dedupe-exchange-snapshots.mjs
 *       Count them.
 *   node scripts/dedupe-exchange-snapshots.mjs --apply
 *       Copy them, and the sources of the facts that name them, into <index dir>/backups/dedupe-snapshots-<time>.sqlite,
 *       point those facts at the rows that stay, and delete. Run again, it finishes what was interrupted.
 *   node scripts/dedupe-exchange-snapshots.mjs --apply --create-index
 *       Also build the index that new databases have. It takes minutes of the write lock for a large one.
 */
import { createExchangeTurnIndex, EXCHANGE_TURN_INDEX } from '../dist/db.js';
import { newBackupPath } from '../dist/row-backup.js';
import { applySnapshotDedupe, planSnapshotDedupe } from '../dist/snapshot-dedupe.js';
import { repairArgs, withRepairDb } from './lib/repair.mjs';

const NAME = 'dedupe-exchange-snapshots';
const USAGE = ['usage: dedupe-exchange-snapshots.mjs [--apply [--create-index]]',
  '       (no --apply = dry run; close the other Claude Code sessions before --apply)'];
const { flags, mode } = repairArgs({ flags: ['--apply', '--create-index'] }, [{ flag: '--apply', allow: ['--create-index'] }, { allow: ['--create-index'] }], {
  prefix: `${NAME}: `, usage: USAGE, check: (args) => {
    if (args.flags.has('--create-index') && !args.flags.has('--apply')) throw new Error('--create-index changes the database — it needs --apply');
  },
});

function printPlan(plan) {
  console.log(`turns with more than one row: ${plan.turns} (in ${plan.files} files, up to ${plan.maxRowsPerTurn} rows for one turn)`);
  console.log(`rows to remove: ${plan.extraRows}`);
  console.log(`facts to re-point at the remaining row: ${plan.factsToRewrite}`);
  if (plan.factsWithInvalidSources > 0) console.log(`facts whose source_exchange_ids is not valid JSON (left alone): ${plan.factsWithInvalidSources}`);
}

await withRepairDb(NAME, null, { write: mode === '--apply', migrate: true, none: 'no database yet — nothing to do.' }, (db) => {
  const hasIndex = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`).get(EXCHANGE_TURN_INDEX) !== undefined;
  if (mode !== '--apply') {
    printPlan(planSnapshotDedupe(db));
    console.log(`${EXCHANGE_TURN_INDEX}: ${hasIndex ? 'present' : 'absent (--apply --create-index builds it)'}`);
    console.log('\nDRY-RUN (no changes made). Re-run with --apply to backup + re-point facts + delete.');
    console.log('Close the other Claude Code sessions before --apply: a session that indexes meanwhile can leave duplicate rows this run does not see (it then asks to be run again).');
    return;
  }
  const { plan, backupPath, rewrittenFacts, deletedRows, remainingExtraRows } = applySnapshotDedupe(db, newBackupPath('dedupe-snapshots'));
  printPlan(plan);
  if (backupPath) {
    console.log(`\nbackup: ${backupPath}`);
    console.log(`re-pointed ${rewrittenFacts} facts, deleted ${deletedRows} rows; duplicate rows left: ${remainingExtraRows}`);
  } else {
    console.log('\nnothing to remove — every turn has one row.');
  }
  if (flags.has('--create-index') && hasIndex) console.log(`${EXCHANGE_TURN_INDEX}: already present`);
  else if (flags.has('--create-index')) {
    const started = Date.now();
    createExchangeTurnIndex(db);
    console.log(`${EXCHANGE_TURN_INDEX}: built in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
  if (remainingExtraRows > 0) throw new Error('WARNING: duplicate rows remain (written by another process meanwhile?) — run again.');
});
