import type Database from 'better-sqlite3';
import { insertRow } from './cleanup-backup.js';
import { searchSimilarCategories } from './ontology-db.js';
import { ensureColumns } from './sql.js';
import { dropVector, l2DistanceToSimilarity } from './vectors.js';

interface Category { id: string; domain_id: string; name: string; description: string | null }
/** The text a category is embedded as. */
export const categoryText = ({ name, description }: Pick<Category, 'name' | 'description'>): string => (description ? `${name}: ${description}` : name);

/**
 * Merge the categories with few facts (`maxFacts` at most, switched-off ones counted) into the nearest category of
 * their domain that has more. Never into another small one, so there are no chains. The facts move, the empty
 * category goes, and category_merge_log says which facts they were and what the category was.
 */
export async function mergeSmallCategories(
  db: Database.Database, embed: (text: string) => Promise<number[]>,
  { apply, minSimilarity, maxFacts, log }: { apply: boolean; minSimilarity: number; maxFacts: number; log(line: string): void },
): Promise<{ merged: number }> {
  if (apply) {
    db.exec(`CREATE TABLE IF NOT EXISTS category_merge_log (
      merged_at TEXT NOT NULL, source_id TEXT NOT NULL, source_name TEXT, target_id TEXT NOT NULL, target_name TEXT,
      domain TEXT, similarity REAL, facts_reassigned INTEGER, fact_ids TEXT)`);
    ensureColumns(db, 'category_merge_log', { fact_ids: 'TEXT', source_category: 'TEXT' });
  }
  const factsOf = db.prepare('SELECT id FROM facts WHERE ontology_category_id = ? ORDER BY id').pluck();
  const isSmall = (category: string): boolean => factsOf.all(category).length <= maxFacts;
  const count = db.prepare('SELECT count(*) FROM ontology_categories').pluck();
  const categories = db.prepare('SELECT * FROM ontology_categories').all() as Category[];
  const candidates = categories.filter(({ id }) => isSmall(id));
  const preview = apply ? '' : ' [DRY_RUN]';
  log(`merge: ${categories.length} categories, ${candidates.length} candidates (<=${maxFacts} facts), sim>=${minSimilarity}${preview}`);

  let merged = 0;
  let reassigned = 0;
  for (const source of candidates) {
    const embedding = await embed(categoryText(source));
    // Judged again in the transaction that merges: the source may have got facts while its text was embedded.
    const merge = db.transaction(() => {
      const target = searchSimilarCategories(db, embedding, 30).find(({ category, distance }) => category.id !== source.id
        && category.domain_id === source.domain_id && l2DistanceToSimilarity(distance) >= minSimilarity && !isSmall(category.id));
      if (!target || !isSmall(source.id)) return;
      const facts = factsOf.all(source.id) as string[];
      const similarity = l2DistanceToSimilarity(target.distance);
      log(`  merge "${source.name}" (${facts.length}f) → "${target.category.name}" sim=${similarity.toFixed(3)} [${target.domainName}]`);
      merged++;
      if (!apply) return;
      const now = new Date().toISOString();
      db.prepare('UPDATE facts SET ontology_category_id = ?, updated_at = ? WHERE ontology_category_id = ?').run(target.category.id, now, source.id);
      insertRow(db, 'category_merge_log', {
        merged_at: now, source_id: source.id, source_name: source.name, target_id: target.category.id, target_name: target.category.name,
        domain: target.domainName, similarity, facts_reassigned: facts.length, fact_ids: JSON.stringify(facts), source_category: JSON.stringify(source),
      });
      db.prepare('DELETE FROM ontology_categories WHERE id = ?').run(source.id);
      dropVector(db, 'vec_categories', source.id);
      reassigned += facts.length;
    });
    merge[apply ? 'immediate' : 'deferred']();
  }
  log(`merge: done — merged ${merged} categories, reassigned ${reassigned} facts. categories ${categories.length} → ${count.get()}${apply ? '' : ' (dry-run, no change)'}`);
  return { merged };
}
