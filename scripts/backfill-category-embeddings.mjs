#!/usr/bin/env node
/**
 * Embed the ontology categories that have no vector, which the classifier finds candidates by: those from before it did.
 *
 *   node scripts/backfill-category-embeddings.mjs
 */
import { generateEmbedding } from '../dist/embeddings.js';
import { categoryText } from '../dist/merge-categories.js';
import { putVector } from '../dist/vectors.js';
import { withRepairDb } from './lib/repair.mjs';

await withRepairDb('backfill-category-embeddings', null, { write: true, migrate: true, prefix: 'category-embeddings backfill failed: ' }, async (db) => {
  const count = db.prepare('SELECT count(*) FROM vec_categories').pluck();
  const missing = db.prepare('SELECT id, name, description FROM ontology_categories WHERE id NOT IN (SELECT id FROM vec_categories)').all();
  console.log(`category embeddings: ${missing.length} to build (${count.get()} already indexed)`);
  let done = 0;
  for (const category of missing) {
    const embedding = await generateEmbedding(categoryText(category));
    db.transaction(() => putVector(db, 'vec_categories', category.id, embedding)).immediate();
    if (++done % 200 === 0) console.log(`category embeddings: ${done}/${missing.length}`);
  }
  console.log(`category embeddings: done (${done} built, ${count.get()} total indexed)`);
});
