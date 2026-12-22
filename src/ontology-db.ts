import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { orderFacts } from './fact-chronology.js';
import { rowToFact } from './fact-db.js';
import { ontologyNameRejectReason } from './fact-validity.js';
import { canonicalizeProject } from './project-canon.js';
import { scopeMatcher } from './project-family.js';
import { oneLine } from './text.js';
import type { Fact, OntologyCategory, OntologyDomain, OntologyRelation, RelationType } from './types.js';
import { whileUnchanged } from './unchanged.js';
import { dropVector, nearest, putVector } from './vectors.js';

const prepared = new WeakMap<Database.Database, Map<string, Database.Statement>>();
/** A statement that is run for one row after another: preparing it each time would take longer than running it. */
function prepareOnce(db: Database.Database, sql: string): Database.Statement {
  const known = prepared.get(db) ?? new Map<string, Database.Statement>();
  prepared.set(db, known);
  const statement = known.get(sql) ?? db.prepare(sql);
  known.set(sql, statement);
  return statement;
}

// ── Names ───────────────────────────────────────────────────────────────────

/**
 * Two spellings of one name have the same key: case, width, spacing and punctuation do not count and "&" is "and".
 * The signs that make another name stay: "C", "C++" and "C#" are three.
 */
export function ontologyNameKey(name: string): string {
  const folded = name.normalize('NFKC').toLowerCase();
  const key = folded
    .replace(/&/g, ' and ')
    .replace(/(?<=\p{L})#/gu, 'sharp')
    .replace(/(?<=[\p{L}+])\+(?![\p{L}\p{N}])/gu, 'plus')
    .replace(/[^\p{L}\p{N}]+/gu, '');
  // Names without a letter or digit are not all the same one.
  return key || oneLine(folded);
}

/** Folds the plural, "and" and the order of the words too. Too loose to look names up by, but for a name the model says it was shown. */
export function looseOntologyNameKey(name: string): string {
  const singular = (word: string): string => {
    if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
    return word.length > 3 && /[^s]s$/.test(word) ? word.slice(0, -1) : word;
  };
  const words = name.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return words.filter((word) => word !== '' && word !== 'and').map(singular).sort().join(' ');
}

/**
 * The rows of a table by the key of their name, the oldest first: taking the first, a name means the same row for as
 * long as that exists. The names are read: the stored name_key is written by other programs too, by rules of their own.
 */
function rowsByName<Row extends { name: string }>(db: Database.Database, table: string): Map<string, Row[]> {
  const rows = new Map<string, Row[]>();
  for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY created_at, id`).all() as Row[]) {
    const key = ontologyNameKey(row.name);
    rows.set(key, [...(rows.get(key) ?? []), row]);
  }
  return rows;
}
/** The names in use at one moment. Reading them takes longer than all else about a fact, so it is done once for many. */
export interface NamesInUse { domains: Map<string, OntologyDomain[]>; categories: Map<string, OntologyCategory[]> }
export const namesInUse = (db: Database.Database): NamesInUse =>
  ({ domains: rowsByName(db, 'ontology_domains'), categories: rowsByName(db, 'ontology_categories') });

function refuseUnusable(what: string, name: string): void {
  const reason = ontologyNameRejectReason(name);
  if (reason) throw new Error(`${what} refused (${reason}): ${String(name).slice(0, 60)}`);
}

/** The domain of this name, made if there is none. Processes that do so at the same moment get the same one. */
export function createDomain(db: Database.Database, name: string, description: string | null = null): OntologyDomain {
  refuseUnusable('createDomain', name);
  return db.transaction(() => {
    const existing = rowsByName<OntologyDomain>(db, 'ontology_domains').get(ontologyNameKey(name))?.[0];
    if (existing) return existing;
    const domain = { id: randomUUID(), name, description, created_at: new Date().toISOString() };
    db.prepare('INSERT INTO ontology_domains (id, name, description, created_at) VALUES (:id, :name, :description, :created_at)').run(domain);
    return domain;
  }).immediate();
}

/** The category of this name in the domain, made if there is none. */
export function createCategory(db: Database.Database, domainId: string, name: string, description: string | null = null): OntologyCategory {
  refuseUnusable('createCategory', name);
  return db.transaction(() => {
    const same = rowsByName<OntologyCategory>(db, 'ontology_categories').get(ontologyNameKey(name));
    const existing = same?.find((category) => category.domain_id === domainId);
    if (existing) return existing;
    const category = { id: randomUUID(), domain_id: domainId, name, description, created_at: new Date().toISOString() };
    db.prepare(`
      -- versions up to 1.10.0 look names up by the key
      INSERT INTO ontology_categories (id, domain_id, name, description, created_at, name_key)
      VALUES (:id, :domain_id, :name, :description, :created_at, :name_key)`).run({ ...category, name_key: ontologyNameKey(name) });
    return category;
  }).immediate();
}

export const listDomains = (db: Database.Database): OntologyDomain[] =>
  db.prepare('SELECT * FROM ontology_domains ORDER BY name').all() as OntologyDomain[];

export const listCategories = (db: Database.Database, domainId: string | null = null): OntologyCategory[] =>
  db.prepare('SELECT * FROM ontology_categories WHERE ? IS NULL OR domain_id = ? ORDER BY name').all(domainId, domainId) as OntologyCategory[];

// ── Categories of facts ─────────────────────────────────────────────────────

/** `embedding` is the one of "name: description". */
export function upsertCategoryEmbedding(db: Database.Database, categoryId: string, embedding: number[]): void {
  db.transaction(() => putVector(db, 'vec_categories', categoryId, embedding)).immediate();
}

/** Where facts stand in the ontology, by their ids. One that is not classified stands nowhere. */
export function placesOf(db: Database.Database, facts: readonly Fact[]): Map<string, { domain: string; category: string }> {
  const read = prepareOnce(db, `
    SELECT d.name AS domain, c.name AS category FROM ontology_categories c JOIN ontology_domains d ON d.id = c.domain_id WHERE c.id = ?`);
  return new Map(facts.flatMap(({ id, ontology_category_id: category }) => {
    const place = read.get(category ?? null) as { domain: string; category: string } | undefined;
    return place ? [[id, place] as const] : [];
  }));
}

export const deleteCategoryEmbedding = (db: Database.Database, categoryId: string): void => dropVector(db, 'vec_categories', categoryId);

/** A category near a fact, and how many active facts it holds. */
export interface CategoryHit { category: OntologyCategory; domainName: string; distance: number; facts: number }

/**
 * `+is_active`, here and below: versions up to 1.7 bring the index of active facts back, and without statistics
 * SQLite would then read all of those for each category instead of the category's own.
 */
export function searchSimilarCategories(db: Database.Database, embedding: number[], k = 20): CategoryHit[] {
  const read = db.prepare(`
    SELECT c.id, c.domain_id, c.name, c.description, c.created_at, d.name AS domain_name,
           (SELECT COUNT(*) FROM facts WHERE ontology_category_id = c.id AND +is_active = 1) AS facts
    FROM ontology_categories c LEFT JOIN ontology_domains d ON d.id = c.domain_id WHERE c.id = ?`);
  return nearest(db, 'vec_categories', embedding, k).flatMap(({ id, distance }) => {
    const row = read.get(id) as (OntologyCategory & { domain_name: string | null; facts: number }) | undefined;
    if (!row) return [];
    const { domain_name, facts, ...category } = row;
    return [{ category, domainName: domain_name ?? '?', distance, facts }];
  });
}

/**
 * False, and nothing changed, when the category is gone, or when the fact no longer has the sentence that was `judged`.
 * A new place is no change of the fact: `updated_at` stays, or an old fact would count as a recent one.
 */
export const classifyFact = (db: Database.Database, factId: string, categoryId: string, judged: string | null = null): boolean => db.prepare(`
  UPDATE facts SET ontology_category_id = :categoryId
  WHERE id = :factId AND fact = COALESCE(:judged, fact) AND EXISTS (SELECT 1 FROM ontology_categories WHERE id = :categoryId)`)
  .run({ factId, categoryId, judged }).changes > 0;

// ── Relations between facts ─────────────────────────────────────────────────

/** The relation cannot be true. */
export class RelationRefusedError extends Error {
  constructor(public readonly reason: 'self-relation' | 'supersedes-cycle', detail: string) {
    super(`createRelation refused (${reason}): ${detail}`);
    this.name = 'RelationRefusedError';
  }
}

/** Whether a fact supersedes another one, directly or through others. */
export const supersedes = (db: Database.Database, later: string, earlier: string): boolean => db.prepare(`
  WITH RECURSIVE below (id) AS (
    VALUES (?)
    UNION SELECT r.target_fact_id FROM below JOIN ontology_relations r ON r.source_fact_id = below.id AND r.relation_type = 'SUPERSEDES'
  )
  SELECT 1 FROM below WHERE id = ?`).get(later, earlier) !== undefined;

/**
 * The relation of this type between the two, made if there is none; two facts may have relations of several types.
 * A fact never supersedes what supersedes it: a reader could not tell what holds now.
 */
export function createRelation(
  db: Database.Database, sourceFactId: string, type: RelationType, targetFactId: string, reasoning: string | null = null,
): OntologyRelation {
  if (sourceFactId === targetFactId) throw new RelationRefusedError('self-relation', `${type} ${sourceFactId}`);
  return db.transaction(() => {
    if (type === 'SUPERSEDES' && supersedes(db, targetFactId, sourceFactId)) {
      throw new RelationRefusedError('supersedes-cycle', `${targetFactId} already SUPERSEDES ${sourceFactId}`);
    }
    db.prepare(`
      INSERT INTO ontology_relations (id, source_fact_id, relation_type, target_fact_id, reasoning, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (source_fact_id, relation_type, target_fact_id) DO NOTHING`)
      .run(randomUUID(), sourceFactId, type, targetFactId, reasoning, new Date().toISOString());
    return db.prepare('SELECT * FROM ontology_relations WHERE source_fact_id = ? AND relation_type = ? AND target_fact_id = ?')
      .get(sourceFactId, type, targetFactId) as OntologyRelation;
  }).immediate();
}

/**
 * Give the relations of a fact that is merged away to the one that stays, which has its final content and times by
 * now. Those times decide what supersedes what, so a SUPERSEDES that no longer agrees with them is dropped.
 */
export function moveRelations(db: Database.Database, from: string, to: string): void {
  for (const [end, other] of [['source', 'target'], ['target', 'source']]) {
    db.prepare(`UPDATE OR IGNORE ontology_relations SET ${end}_fact_id = ? WHERE ${end}_fact_id = ? AND ${other}_fact_id <> ?`).run(to, from, to);
  }
  db.prepare('DELETE FROM ontology_relations WHERE ? IN (source_fact_id, target_fact_id)').run(from);
  const factAt = (id: string): Fact => rowToFact(db.prepare('SELECT * FROM facts WHERE id = ?').get(id) as Record<string, unknown>);
  const touching = db.prepare(`
    SELECT r.* FROM ontology_relations r JOIN facts later ON later.id = r.source_fact_id JOIN facts earlier ON earlier.id = r.target_fact_id
    WHERE r.relation_type = 'SUPERSEDES' AND ? IN (r.source_fact_id, r.target_fact_id)`).all(to) as OntologyRelation[];
  for (const { id, source_fact_id: later, target_fact_id: earlier } of touching) {
    const order = orderFacts(db, factAt(later), factAt(earlier));
    if (order.uncertain || order.newer.id !== later || supersedes(db, earlier, later)) {
      db.prepare('DELETE FROM ontology_relations WHERE id = ?').run(id);
    }
  }
}

export interface RelatedFact { fact: Fact; relation: OntologyRelation; relevance: number; hop: number }
export interface RelatedFactsOptions {
  hops?: number;
  /** Facts of other projects are neither shown nor passed through. */
  project?: string | null;
  /** Take the repository of the project for the project (default), or its folder alone. */
  scopeFamily?: boolean;
  /** For the bench: which facts and relations there were at the moment it replays. */
  visibleFact?: (id: string) => boolean;
  visibleRelation?: (relation: OntologyRelation) => boolean;
}

const DECAY = 0.6; // configurable-ok: the established weights
const IN_CONFLICT = 0.7; // configurable-ok

/**
 * The active facts within `hops` relations of a fact, the most relevant first: relevance falls with every hop, and
 * conflicts weigh less than support. Of several relations between two facts the one that most changes what a reader
 * may believe is shown, whichever of the two it starts from.
 */
export function getRelatedFacts(
  db: Database.Database,
  factId: string,
  { hops = 1, project = null, scopeFamily = true, visibleFact = () => true, visibleRelation = () => true }: RelatedFactsOptions = {},
): RelatedFact[] {
  const inScope = scopeMatcher(project ? canonicalizeProject(db, project) : null, scopeFamily);
  const neighbours = prepareOnce(db, `
    SELECT r.*, f.*, r.id AS relation_id, r.created_at AS related_at
    FROM (SELECT *, target_fact_id AS neighbour FROM ontology_relations WHERE source_fact_id = :id
          UNION ALL SELECT *, source_fact_id FROM ontology_relations WHERE target_fact_id = :id) r
    JOIN facts f ON f.id = r.neighbour
    WHERE +f.is_active = 1
    ORDER BY CASE r.relation_type WHEN 'CONTRADICTS' THEN 0 WHEN 'SUPERSEDES' THEN 1 WHEN 'SUPPORTS' THEN 2 ELSE 3 END, r.created_at, r.id`);
  const seen = new Set([factId]);
  const results: RelatedFact[] = [];
  let frontier = [factId];
  for (let hop = 1; hop <= hops && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const row of frontier.flatMap((id) => neighbours.all({ id }) as Array<Record<string, unknown>>)) {
      const fact = rowToFact(row);
      if (seen.has(fact.id) || !visibleFact(fact.id) || (fact.scope_type === 'project' && !inScope(fact.scope_project))) continue;
      const relation = {
        id: row.relation_id, source_fact_id: row.source_fact_id, relation_type: row.relation_type,
        target_fact_id: row.target_fact_id, reasoning: row.reasoning, created_at: row.related_at,
      } as OntologyRelation;
      if (!visibleRelation(relation)) continue;
      const relevance = DECAY ** (hop - 1) * (relation.relation_type === 'SUPPORTS' || relation.relation_type === 'INFLUENCES' ? 1 : IN_CONFLICT);
      seen.add(fact.id);
      next.push(fact.id);
      results.push({ fact, relation, relevance, hop });
    }
    frontier = next;
  }
  return results.sort((a, b) => b.relevance - a.relevance);
}

// ── The whole tree ──────────────────────────────────────────────────────────

interface Named { id: string; name: string; description: string | null }
/** A category with its number of active facts, and a domain with its categories. */
export interface CategoryCount extends Named { facts: number }
export interface DomainCount extends Named { categories: CategoryCount[] }

/**
 * Every domain with its categories, the one with most facts first, then by name in the order of `locale`, then by id.
 * To count them all is to read an index from end to end, so what is found is kept until the database changes.
 */
export function ontologyTree(db: Database.Database, locale?: string): DomainCount[] {
  const byName = (a: Named, b: Named): number => a.name.localeCompare(b.name, locale) || (a.id < b.id ? -1 : 1);
  return whileUnchanged(db, `ontology tree ${locale}`, db.transaction(() => { // one moment for the three statements
    const counted = db.prepare('SELECT ontology_category_id, COUNT(*) FROM facts WHERE +is_active = 1 GROUP BY 1').raw().all();
    const facts = new Map(counted as Array<[string, number]>);
    const domains = new Map((db.prepare('SELECT id, name, description FROM ontology_domains').all() as Named[])
      .map((domain) => [domain.id, { ...domain, categories: [] as CategoryCount[] }]));
    const categories = db.prepare('SELECT id, domain_id, name, description, 0 AS facts FROM ontology_categories').all();
    for (const category of categories as Array<CategoryCount & { domain_id: string }>) {
      category.facts = facts.get(category.id) ?? 0;
      domains.get(category.domain_id)?.categories.push(category);
    }
    for (const domain of domains.values()) domain.categories.sort((a, b) => b.facts - a.facts || byName(a, b));
    return [...domains.values()].sort(byName);
  }));
}

/** The active facts of a category that were confirmed most, as far as they are shown. */
export type ShownFact = Pick<Fact, 'id' | 'category' | 'fact' | 'consolidated_count' | 'created_at'>;
export const topFactsOf = (db: Database.Database, categoryId: string, limit: number): ShownFact[] => prepareOnce(db, `
  SELECT id, category, fact, consolidated_count, created_at FROM facts WHERE ontology_category_id = ? AND +is_active = 1
  ORDER BY consolidated_count DESC, created_at DESC, id LIMIT ?`).all(categoryId, limit) as ShownFact[];
