#!/usr/bin/env node
/**
 * Merge active facts of one scope that say the same sentence into the oldest of them (src/dedupe-exact-facts.ts).
 *
 *   node scripts/dedupe-exact-facts.mjs [--db PATH] [--dry-run] [--list]
 *       Count them, and list the groups.
 *   node scripts/dedupe-exact-facts.mjs [--db PATH] --apply --counts sum|keep
 *       Merge. sum: the fact that stays takes the confirmations of the others, which is what a consolidation does. The
 *       largest groups are boilerplate of sessions, and exactly those rise to the top of a session start then.
 *   node scripts/dedupe-exact-facts.mjs [--db PATH] --restore TABLE
 *       Undo a run from its table (dedupe_exact_backup_<UTC time>).
 */
import { applyExactDedupe, findExactDuplicateGroups, restoreExactDedupe } from '../dist/dedupe-exact-facts.js';
import { sentenceKey } from '../dist/text.js';
import { fail, repairArgs, withRepairDb } from './lib/repair.mjs';

const args = repairArgs({ values: ['--db', '--counts', '--restore'], flags: ['--apply', '--dry-run', '--list'] }, [
  { flag: '--restore', label: '--restore (it has no preview)' },
  { flag: '--apply', allow: ['--counts'] },
  { allow: ['--dry-run', '--list'], label: 'a dry run' },
]);
const { mode, flags, values } = args;
const counts = values['--counts'];
if (mode === '--apply' && counts !== 'sum' && counts !== 'keep') {
  fail('--apply needs --counts sum|keep (whether the surviving fact takes the removed facts\' confirmations — see the header)');
}

await withRepairDb('dedupe-exact-facts', args, { write: mode !== undefined, migrate: mode === '--apply' }, (db) => {
  if (mode === '--restore') {
    const table = values['--restore'];
    const { reactivated, survivorsRestored, skippedChanged } = restoreExactDedupe(db, table);
    return console.log(`reactivated ${reactivated} facts, restored ${survivorsRestored} survivors from ${table} `
      + `(${skippedChanged} left alone: changed since the cleanup)`);
  }
  const groups = findExactDuplicateGroups(db).sort((a, b) => b.length - a.length);
  const facts = groups.flat().length;
  console.log(`exact-duplicate groups (same scope, same sentence): ${groups.length}`);
  console.log(`  facts in those groups: ${facts} — ${facts - groups.length} would be deactivated, ${groups.length} stay`);
  console.log(`  largest groups: ${groups.slice(0, 10).map((group) => group.length).join(', ') || '-'}`);
  for (const group of flags.has('--list') ? groups : []) {
    const [{ id, fact, scope_type, scope_project }] = group;
    console.log(`  ${group.length}× keep ${id} [${scope_type}${scope_project ? ` ${scope_project}` : ''}] ${sentenceKey(fact).slice(0, 80)}`);
  }
  if (mode !== '--apply') return console.log('dry run — nothing written. Re-run with --apply --counts sum|keep to merge.');

  const { groups: merged, deactivated, groupsChangedSinceCheck, backupTable } = applyExactDedupe(db, groups, { counts });
  console.log(`merged ${merged} groups, deactivated ${deactivated} facts; ${groupsChangedSinceCheck} groups changed during the run and were left alone`);
  console.log(backupTable ? `backup table: ${backupTable} (undo: --restore ${backupTable})` : 'nothing changed — no backup table');
});
