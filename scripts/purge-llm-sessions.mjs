#!/usr/bin/env node
/**
 * Delete exchanges that indexing refuses today and that were indexed before it did: they come up in every search.
 *
 *   node scripts/purge-llm-sessions.mjs [--legacy-prompts] [--warmup] [--observer]
 *       Count them: the sessions of the plugin's own model calls, and the families asked for (src/pollution-predicate.ts).
 *   node scripts/purge-llm-sessions.mjs … --apply
 *       Add them to <index dir>/purge-llm-backup.sqlite, then delete them.
 *
 * Facts that were drawn from them keep their ids as sources, and trace_fact finds nothing for those.
 */
import path from 'node:path';
import { getIndexDir } from '../dist/paths.js';
import { countPollution, pollutedExchanges } from '../dist/pollution-predicate.js';
import { addToBackup, deleteBackedUp } from '../dist/row-backup.js';
import { repairArgs, withRepairDb } from './lib/repair.mjs';

const NAME = 'purge-llm-sessions';
const FAMILIES = ['--legacy-prompts', '--warmup', '--observer'];
const { flags, mode } = repairArgs({ flags: ['--apply', ...FAMILIES] }, [{ flag: '--apply', allow: FAMILIES }, { allow: FAMILIES }], {
  prefix: `${NAME}: `, usage: ['usage: purge-llm-sessions.mjs [--legacy-prompts] [--warmup] [--observer] [--apply]', '       (no --apply = dry run)'],
});

await withRepairDb(NAME, null, { write: mode === '--apply', migrate: true, none: 'no database yet — nothing to purge.' }, (db) => {
  const [legacyPrompts, warmup, observer] = FAMILIES.map((flag) => flags.has(flag));
  const ids = pollutedExchanges(db, { legacyPrompts, warmup, observer });
  const counts = countPollution(db, ids);
  console.log(`families: ${['slug', ...FAMILIES.filter((flag) => flags.has(flag)).map((flag) => flag.slice(2))].join(' + ')}`);
  console.log(`polluted exchanges: ${counts.exchanges}`);
  console.log(`polluted tool_calls: ${counts.toolCalls}`);
  console.log(`polluted vectors:    ${counts.vectors}`);
  if (ids.length === 0) return console.log('nothing to purge — index is clean.');
  if (mode !== '--apply') return console.log('\nDRY-RUN (no changes made). Re-run with --apply to backup + delete.');

  const file = path.join(getIndexDir(), 'purge-llm-backup.sqlite');
  addToBackup(db, ids, file);
  console.log(`backed up ${ids.length} exchanges to ${file}`);
  let said = 0;
  deleteBackedUp(db, ids, file, {
    onBatch: (done) => {
      if (done < ids.length && done - said < 10_000) return;
      console.log(`  deleted ${done}/${ids.length}`);
      said = done;
    },
  });

  const left = countPollution(db, ids);
  console.log(`\npurged. left of the ${ids.length} worklist ids — exchanges: ${left.exchanges}, tool_calls: ${left.toolCalls}, vectors: ${left.vectors}`);
  console.log(`backup: ${file}`);
  if (left.exchanges + left.toolCalls + left.vectors > 0) throw new Error('WARNING: purge incomplete — inspect manually.');
});
