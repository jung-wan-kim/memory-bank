#!/usr/bin/env node
/**
 * How near the nearest category has to be for the classifier to take it without asking a model: for classified facts,
 * how often it is the one they have (or more often: it can be a double of that), at several thresholds. Reads only.
 *
 *   node scripts/measure-det-gate.mjs [number of facts, 400]
 */
import { l2DistanceToSimilarity, nearest } from '../dist/vectors.js';
import { numberSetting, withRepairDb } from './lib/repair.mjs';

const facts = numberSetting('number of facts', process.argv[2], { fallback: 400, min: 1, max: 1_000_000 });

await withRepairDb('measure-det-gate', null, { write: false }, (db) => {
  const samples = db.prepare(`
    SELECT embedding, ontology_category_id AS category FROM facts
    WHERE is_active = 1 AND ontology_category_id IS NOT NULL AND embedding IS NOT NULL ORDER BY random() LIMIT ?`).all(facts)
    .flatMap(({ embedding, category }) => nearest(db, 'vec_categories', new Float32Array(new Uint8Array(embedding).buffer), 1)
      .map(({ id, distance }) => ({ similarity: l2DistanceToSimilarity(distance), agrees: id === category })));

  console.log(`samples: ${samples.length}`);
  console.log('threshold | fired | agree | agreement% | fired%');
  for (const threshold of [0.88, 0.9, 0.91, 0.92, 0.93, 0.94, 0.95, 0.96, 0.97]) {
    const fired = samples.filter(({ similarity }) => similarity >= threshold);
    const agree = fired.filter(({ agrees }) => agrees).length;
    const percent = (part, whole) => (whole > 0 ? ((part / whole) * 100).toFixed(1) : '-');
    console.log(`${threshold.toFixed(2)}      | ${String(fired.length).padStart(5)} | ${String(agree).padStart(5)} | `
      + `${percent(agree, fired.length).padStart(9)}% | ${percent(fired.length, samples.length)}%`);
  }
});
