import type Database from 'better-sqlite3';
import { isExchangeId, orderFacts } from './fact-chronology.js';
import { getActiveFact } from './fact-db.js';
import { searchFactsFiltered } from './fact-search.js';
import { categoryLabel } from './fact-validity.js';
import { callHaiku, parseJsonResponse } from './llm.js';
import { LlmCallError, LlmRefusalError } from './llm-error-class.js';
import { createRelation, supersedes } from './ontology-db.js';
import { clip, messageOf, oneLine } from './text.js';
import type { Fact, RelationType } from './types.js';

export const DETECT_RELATION_SYSTEM_PROMPT = `You are analyzing relationships between technical decision facts.
Given a new fact and an existing fact, determine if there is a meaningful relationship.

## Relation types
- INFLUENCES: new fact affects or shapes the existing fact's domain
- SUPERSEDES: new fact replaces or overrides the existing fact
- SUPPORTS: new fact provides evidence or reinforcement for the existing fact
- CONTRADICTS: new fact conflicts with the existing fact

## Rules
- Only report a relation if it is clear and meaningful
- If no meaningful relation exists, set has_relation to false

## Output format (JSON only, no markdown)
{
  "has_relation": true,
  "relation_type": "INFLUENCES|SUPERSEDES|SUPPORTS|CONTRADICTS",
  "reasoning": "one-line explanation"
}`;

const TYPES: RelationType[] = ['INFLUENCES', 'SUPERSEDES', 'SUPPORTS', 'CONTRADICTS'];
/** On the scale of the e5 model other facts of the same subject are at 0.91, unrelated ones below 0.86. */
const NEAR = 0.89; // configurable-ok: calibrated on that scale
const FACT_CHARS = 1000; // configurable-ok: 98.8% of the facts fit whole

/** The memory document a fact is a line of: its mark is `memory-doc:<document>#<line>:<hash>`. */
const documentOf = (fact: Fact): string | undefined => fact.source_exchange_ids.map((id) => /^memory-doc:(.+)#/.exec(id)?.[1]).find(Boolean);
/** The turns a fact came from. Importers leave marks of their own among them, which facts of any time share. */
const turnsOf = (fact: Fact): string => [...new Set(fact.source_exchange_ids.filter(isExchangeId))].sort().join();

/** Facts whose times say nothing about which is the later one: lines of one memory document, or what one extraction saved. */
function areSiblings(a: Fact, b: Fact, savedTogether: ReadonlySet<string>): boolean {
  const [document, other] = [documentOf(a), documentOf(b)];
  if (document || other) return document === other;
  return (savedTogether.has(a.id) && savedTogether.has(b.id)) || (turnsOf(a) !== '' && turnsOf(a) === turnsOf(b));
}

/**
 * Ask how a fact and its nearest neighbour are related and write that down, from the later fact to the earlier one.
 * What is written holds for the facts as they are in that moment: one that was switched off or rewritten meanwhile,
 * or that turned out to be the earlier one, is left alone. SUPERSEDES needs to know which is the later one.
 */
async function judgeNearest(db: Database.Database, fact: Fact, savedTogether: ReadonlySet<string>): Promise<void> {
  if (!fact.embedding) return;
  // Two: the nearest is the fact itself.
  const { results } = searchFactsFiltered(db, fact.embedding, { project: fact.scope_project, scopeFamily: false, limit: 2, threshold: NEAR, maxCandidates: 50 });
  const neighbour = results.find((hit) => hit.fact.id !== fact.id)?.fact;
  if (!neighbour) return;
  const { newer, older } = orderFacts(db, fact, neighbour);
  const quoted = (text: string): string => JSON.stringify(clip(oneLine(text), FACT_CHARS));
  const question = [
    `New fact: ${quoted(newer.fact)}`, `Existing fact: ${quoted(older.fact)}`,
    `New fact category: ${categoryLabel(newer.category)}`, `Existing fact category: ${categoryLabel(older.category)}`,
  ].join('\n');
  const reply = await callHaiku(DETECT_RELATION_SYSTEM_PROMPT, question, 256).catch((error: unknown) => {
    if (!(error instanceof LlmRefusalError)) throw new LlmCallError(error);
    return ''; // it would refuse again
  });
  const said = parseJsonResponse<{ has_relation?: unknown; relation_type?: unknown; reasoning?: unknown }>(reply);
  const type = TYPES.find((t) => t === said?.relation_type);
  if (!said?.has_relation || !type) return;
  db.transaction(() => {
    const later = getActiveFact(db, newer.id);
    const earlier = getActiveFact(db, older.id);
    if (later?.fact !== newer.fact || earlier?.fact !== older.fact) return;
    const order = orderFacts(db, later, earlier);
    if (order.newer.id !== later.id) return;
    const known = !order.uncertain && (order.window !== null || !areSiblings(later, earlier, savedTogether));
    if (type === 'SUPERSEDES' && (!known || supersedes(db, earlier.id, later.id))) {
      console.error(`Ontology: SUPERSEDES not written between ${later.id} and ${earlier.id}: which is the later one is not known`);
      return;
    }
    createRelation(db, later.id, type, earlier.id, typeof said.reasoning === 'string' ? said.reasoning : null);
  }).immediate();
}

const OWED = 'CREATE TABLE IF NOT EXISTS owed_relations (fact_id TEXT PRIMARY KEY, since INTEGER NOT NULL)';

/**
 * Remember that the neighbours of these facts have to be judged, until that is done: the process can end before, and
 * the model can be out of reach.
 */
export function oweRelations(db: Database.Database, factIds: string[]): void {
  db.exec(OWED);
  db.prepare('INSERT OR IGNORE INTO owed_relations SELECT value, ? FROM json_each(?)').run(Date.now(), JSON.stringify(factIds));
}

/** A fact got another sentence: its category and relations were judged by the old one and are asked again. SUPERSEDES stays: it is about the times. */
export function judgeAgain(db: Database.Database, factId: string): void {
  db.prepare('UPDATE facts SET ontology_category_id = NULL, ontology_attempts = 0 WHERE id = ?').run(factId);
  db.prepare(`DELETE FROM ontology_relations WHERE ? IN (source_fact_id, target_fact_id) AND relation_type <> 'SUPERSEDES'`).run(factId);
  oweRelations(db, [factId]);
}

/** Facts that have waited for longer than `ageMs`, the longest first: a save may be at work on younger ones. */
export function owedRelations(db: Database.Database, limit: number, ageMs = 60 * 60_000): string[] {
  db.exec(OWED);
  return db.prepare('SELECT fact_id FROM owed_relations WHERE since <= ? ORDER BY since, fact_id LIMIT ?').pluck().all(Date.now() - ageMs, limit) as string[];
}

/** Judge the neighbours of these facts, until a call fails: the rest stays owed. Returns how many are done. */
export async function settleRelations(db: Database.Database, factIds: string[], savedTogether: ReadonlySet<string> = new Set()): Promise<number> {
  let settled = 0;
  for (const id of factIds) {
    try {
      const fact = getActiveFact(db, id);
      if (fact) await judgeNearest(db, fact, savedTogether);
      db.prepare('DELETE FROM owed_relations WHERE fact_id = ?').run(id);
      settled++;
    } catch (error) {
      console.error(`Ontology: the neighbours of fact ${id} are not judged: ${messageOf(error)}`);
      if (!(error instanceof LlmCallError)) continue;
      // The last from now on: should this pair be what makes the call fail, the others get their turn all the same.
      db.prepare('UPDATE owed_relations SET since = ? WHERE fact_id = ?').run(Date.now(), id);
      break;
    }
  }
  return settled;
}
