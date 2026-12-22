#!/usr/bin/env node
/**
 * Find stored facts that carry a credential and take them out of circulation (src/redact-secrets.ts). New ones are
 * refused when they are saved; these are from before that. See --help.
 */
import { deactivateSecretFacts, findSecretFacts, restoreSecretFacts } from '../dist/redact-secrets.js';
import { repairArgs, runMode } from './lib/repair.mjs';

const USAGE = `Usage:
  node scripts/redact-secret-facts.mjs [--db PATH]
      Dry run (default): lists id, kind of credential, active/inactive. Changes nothing.
  node scripts/redact-secret-facts.mjs [--db PATH] --apply [--undo-file PATH]
      Deactivates the active ones (is_active = 0) and removes their rows from the vector
      index (vec_facts, vec_facts_kr). Before any row changes, the previous is_active /
      updated_at are written to the undo file (default: next to the database) and the
      removed vector bytes are kept in a table of the same database,
      redact_secret_backup_<UTC time>, which the undo file names.
  node scripts/redact-secret-facts.mjs [--db PATH] --undo FILE
      Puts back the rows that run changed where they are still as it left them, vectors
      included, and drops that run's backup table once every row of the file is back.
  node scripts/redact-secret-facts.mjs --help
      Prints this text.

A fact's text is never printed or written. Deactivation does not un-leak a credential: rotate it.`;

const NAME = 'redact-secret-facts';
const args = repairArgs({ values: ['--db', '--undo-file', '--undo'], flags: ['--apply', '--help'] }, [
  { flag: '--help' }, { flag: '--undo' }, { flag: '--apply', allow: ['--undo-file'] }, { label: 'a dry run (add --apply)' },
], { prefix: `${NAME}: ` });

function printFound({ scanned, hits }) {
  for (const { id, reason, active, field } of hits) console.log(`${id}\t${reason}\t${active ? 'active' : 'inactive'}\t${field}`);
  const active = hits.filter((hit) => hit.active).length;
  console.log(`scanned ${scanned} fact(s): ${hits.length} carry a credential-shaped string (${active} active, ${hits.length - active} inactive)`);
  return active;
}

function look(db) {
  const active = printFound(findSecretFacts(db));
  console.log(active > 0 ? `dry run: nothing changed. --apply deactivates the ${active} active fact(s) and writes an undo file first.`
    : 'dry run: nothing changed, and nothing to deactivate.');
}

function apply(db, dbPath, undoFile) {
  const { deactivated, vectorsRemoved, backupTable } = deactivateSecretFacts(db, { undoFile, dbPath, onFound: printFound });
  if (deactivated === 0) return console.log('nothing to deactivate — no row changed, no undo file written.');
  console.log(`deactivated ${deactivated} fact(s). undo file: ${undoFile}`);
  if (backupTable) console.log(`removed ${vectorsRemoved} vector row(s) of those facts from the vector index (kept in table ${backupTable} for --undo).`);
  console.log('The sync export still lists them until the next export rewrites it. Rotate the credential — deactivation does not un-leak it.');
}

function undo(db) {
  const { of, restored, already, changedSince, vectorsRestored, backupTable, hadBackup } = restoreSecretFacts(db, args.values['--undo']);
  const notes = [];
  if (already > 0) notes.push(`${already} already restored`);
  if (changedSince > 0) notes.push(`${changedSince} changed since the apply run and were left as they are`);
  console.log(`restored ${restored} of ${of} fact(s)${notes.length > 0 ? ` — ${notes.join(', ')}` : ''}`);
  if (backupTable && restored > 0) console.log(`put back ${vectorsRestored} vector row(s) from ${backupTable}.`);
  if (hadBackup) console.log(changedSince > 0 ? `kept ${backupTable}: the vectors of the ${changedSince} fact(s) left as they are exist only there.`
    : `dropped ${backupTable}: every fact of that run is back.`);
}

if (args.mode === '--help') console.log(USAGE);
else await runMode(NAME, args, { look, '--apply': apply, '--undo': undo });
