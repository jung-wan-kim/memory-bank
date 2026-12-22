#!/usr/bin/env node
/**
 * Put back in the extraction queue the sessions that were marked "done, 0 facts" before any of their conversation had
 * been indexed (src/zero-markers.ts says which markers can go). The backfill worker then extracts them, up to
 * MEMORY_BANK_MAX_EXTRACT_CALLS model calls each and some more for the facts it saves: use --limit.
 *
 *   node scripts/requeue-zero-markers.mjs [--db PATH]
 *       Count them.
 *   node scripts/requeue-zero-markers.mjs [--db PATH] --apply [--limit N] [--undo-file PATH]
 *       Write the markers of the newest N sessions to the undo file (default: next to the database) and remove them.
 *   node scripts/requeue-zero-markers.mjs [--db PATH] --undo FILE
 *       Put them back, except for sessions that have been claimed or extracted since.
 */
import { requeueZeroMarkers, restoreZeroMarkers, surveyZeroMarkers } from '../dist/zero-markers.js';
import { repairArgs, runMode } from './lib/repair.mjs';

const NAME = 'requeue-zero-markers';
const args = repairArgs({ values: ['--db', '--undo-file', '--undo', '--limit'], flags: ['--apply'] }, [
  { flag: '--undo' }, { flag: '--apply', allow: ['--limit', '--undo-file'] }, { label: 'a dry run (add --apply)' },
], {
  prefix: `${NAME}: `,
  check: ({ values }) => { if (!/^[1-9]\d{0,8}$/.test(values['--limit'] ?? '1')) throw new Error('--limit needs a positive integer'); },
});

function printCounts(counts) {
  console.log(`0-fact completion markers: ${counts.zeroMarkers}`);
  console.log(`  with at least one indexed main-chain exchange today: ${counts.withExchanges}`);
  console.log(`  every exchange indexed after the marker was written: ${counts.indexedAfterMarker}`);
  console.log(`  pending by the backfill's predicate once the marker is gone: ${counts.pendingWithoutMarker}`);
  console.log(`  excluded by the extractor (folder under an excluded project): ${counts.excludedByExtractor}`);
  console.log(`  already yielded facts in an earlier extraction: ${counts.alreadyYieldedFacts}`);
  console.log(`sessions to requeue: ${counts.targets} (${counts.targetExchanges} exchange(s))`);
}

function look(db) {
  const { counts } = db.transaction(() => surveyZeroMarkers(db))();
  printCounts(counts);
  console.log(counts.targets > 0
    ? 'dry run: nothing changed. --apply [--limit N] removes those markers (newest sessions first) and writes an undo file first.'
    : 'dry run: nothing changed, and nothing to requeue.');
}

function apply(db, dbPath, undoFile) {
  const limit = args.values['--limit'] && Number(args.values['--limit']);
  const { chosen, removed, lockedMs, judgedUnderLock } = requeueZeroMarkers(db, { limit, undoFile, dbPath, onSurvey: printCounts });
  if (chosen > removed) {
    console.log(`${chosen - removed} of the ${chosen} chosen session(s) no longer qualified when judged again under the write lock `
      + '(claimed, re-marked, extracted or changed since the survey) — left alone.');
  }
  if (removed === 0) return console.log('nothing to requeue — no row changed, no undo file written.');
  console.log(`removed ${removed} marker(s)${limit ? ` (--limit ${limit})` : ''}. undo file: ${undoFile}`);
  console.log('The backfill worker extracts them on its next runs (BACKFILL_EXTRACT_MAX sessions per run, after the quiet period).');
  console.log(`write lock held for about ${lockedMs}ms (the survey ran without it).`);
  const facts = db.prepare('SELECT count(*) FROM facts').pluck().get();
  console.log(judgedUnderLock ? `facts read again under the write lock: all ${facts} (the database changed during every look without it)`
    : `facts read again under the write lock: 0 stored since the survey (of ${facts})`);
}

function undo(db) {
  const { restored, of } = restoreZeroMarkers(db, args.values['--undo']);
  const left = restored < of ? ` — ${of - restored} session(s) were claimed or extracted since the apply run and were left as they are` : '';
  console.log(`restored ${restored} of ${of} marker(s)${left}`);
}

await runMode(NAME, args, { look, '--apply': apply, '--undo': undo });
