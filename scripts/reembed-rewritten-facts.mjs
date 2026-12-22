#!/usr/bin/env node
/**
 * Give facts whose sentence a consolidation rewrote (up to 1.7.9) the vector of the sentence they hold now. Which
 * they are is measured with the local model (src/reembed-rewritten.ts).
 *
 *   node scripts/reembed-rewritten-facts.mjs [--db PATH] [--dry-run]
 *       Count them.
 *   node scripts/reembed-rewritten-facts.mjs [--db PATH] --apply --fact-kr keep|clear
 *       Repair. Their Korean sentence is of the old one. keep: it stays, and Korean queries still find the fact. clear:
 *       it goes, for when scripts/translate-facts.mjs (model calls) is run next; without that few of them come back.
 *   node scripts/reembed-rewritten-facts.mjs [--db PATH] --restore TABLE
 *       Undo a run from its table (reembed_rewritten_backup_<UTC time>).
 */
import { generateEmbedding } from '../dist/embeddings.js';
import { restoreKoreanFromMergedFacts } from '../dist/fact-kr-restore.js';
import { applyRewrittenFacts, checkRewrittenFacts, restoreRewrittenFacts } from '../dist/reembed-rewritten.js';
import { messageOf } from '../dist/text.js';
import { fail, repairArgs, withRepairDb } from './lib/repair.mjs';

const args = repairArgs({ values: ['--db', '--fact-kr', '--restore'], flags: ['--apply', '--dry-run'] }, [
  { flag: '--restore', label: '--restore (it has no preview)' },
  { flag: '--apply', allow: ['--fact-kr'] },
  { allow: ['--dry-run'], label: 'a dry run' },
]);
const { mode, values } = args;
const factKr = values['--fact-kr'];
if (mode === '--apply' && factKr !== 'clear' && factKr !== 'keep') {
  fail('--apply needs --fact-kr clear|keep (what to do with the Korean sentence of a repaired fact): '
    + 'keep leaves it and is the one to use unless you run scripts/translate-facts.mjs next; '
    + 'clear removes it, and only part of the removed sentences comes back without that translation run — see the header');
}

/** From the merged facts that still hold it. The worker does this too, but once per version, which is usually over by now. */
async function restoreKorean(db) {
  try {
    const { restored, candidates } = await restoreKoreanFromMergedFacts(db, generateEmbedding, { limit: Infinity });
    console.log(`fact_kr restored on ${restored} of ${candidates} rewritten facts without a Korean sentence `
      + `(from the merged fact that holds the same sentence, no LLM); the other ${candidates - restored} have none until scripts/translate-facts.mjs translates them`);
  } catch (error) {
    throw new Error(`fact_kr restore failed (${messageOf(error)}) — what is reported above is written; run the same command again to repeat the restore`);
  }
}

await withRepairDb('reembed-rewritten-facts', args, { write: mode !== undefined }, async (db) => {
  if (mode === '--restore') {
    const table = values['--restore'];
    const { restored, skippedChanged } = restoreRewrittenFacts(db, table);
    console.log(`restored ${restored} facts from ${table} (${skippedChanged} left alone: their sentence changed since the backup)`);
    return;
  }
  const { candidates, current, stale, skippedNoEmbedding, skippedOldVersion } = await checkRewrittenFacts(db, generateEmbedding);
  console.log(`candidates (active facts holding a revision's sentence): ${candidates}`);
  console.log(`  vector matches the sentence: ${current}`);
  console.log(`  stale (vector is another sentence's): ${stale.length} — ${stale.filter((fact) => fact.hasFactKr).length} of them have a fact_kr`);
  console.log(`  not checked: ${skippedNoEmbedding} without a stored embedding, ${skippedOldVersion} on an older embedding version (the re-embed worker rebuilds those)`);
  if (mode !== '--apply') {
    console.log('dry run — nothing written. Re-run with --apply --fact-kr keep to repair (keep: the Korean sentences stay as they are).');
    console.log('--fact-kr clear removes them instead; use it only when scripts/translate-facts.mjs (LLM calls, run by hand) is run next — '
      + 'without it only part of them comes back (the run ends by restoring those a merged fact still holds), see the header.');
    return;
  }
  const { reembedded, factKrCleared, changedSinceCheck, backupTable } = applyRewrittenFacts(db, stale, { factKr });
  console.log(`re-embedded ${reembedded} facts; fact_kr removed on ${factKrCleared}; ${changedSinceCheck} changed during the run and were left for the next one`);
  console.log(backupTable ? `backup table: ${backupTable} (undo: --restore ${backupTable})` : 'nothing changed — no backup table');
  if (factKr === 'clear') await restoreKorean(db);
});
