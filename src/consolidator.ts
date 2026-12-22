import type Database from 'better-sqlite3';
import { moveConsolidationTo, pendingFacts, type ConsolidateFailure } from './consolidate-health.js';
import { EMBEDDING_VERSION } from './embedding-version.js';
import { firstOrderedPair, orderFacts, saveStatementWindow } from './fact-chronology.js';
import {
  addFactTags, deactivateFact, ensureFactContentAtColumn, getActiveFact, getFactKorean, getFactTags, insertRevision,
  MAX_TAGS_PER_FACT, normalizeTag, raiseFactContentTime, searchSimilarFactsSameScope, updateFact,
} from './fact-db.js';
import { factKrRejectReason, factTextRejectReason } from './fact-validity.js';
import { callHaiku, parseJsonResponse } from './llm.js';
import { classifyLlmError, LlmCallError } from './llm-error-class.js';
import { moveRelations } from './ontology-db.js';
import { judgeAgain } from './ontology-relations.js';
import { secretRejectReason } from './secret-scan.js';
import { messageOf, sentenceKey } from './text.js';
import type { Fact } from './types.js';
import { putVector } from './vectors.js';

export const CONSOLIDATION_SYSTEM_PROMPT = `Compare two facts and determine their relationship.

## Relationship types (choose one)
- DUPLICATE: same content - merge
- CONTRADICTION: conflicting - new fact replaces old
- EVOLUTION: old fact evolved - update
- INDEPENDENT: separate - keep both

## Output format
{
  "relation": "DUPLICATE|CONTRADICTION|EVOLUTION|INDEPENDENT",
  "merged_fact": "<the final fact sentence for DUPLICATE/CONTRADICTION/EVOLUTION, written out>",
  "merged_fact_kr": "<merged_fact in natural Korean>",
  "reason": "one-line justification"
}
(merged_fact_kr: the same sentence as merged_fact, in natural Korean — API/tool/framework names, file paths and commands stay in English.)`;

/** The comparisons one run may ask the model for. */
export const MAX_HAIKU_CALLS = 10; // configurable-ok: the established budget of a session start
/** Runs in which the provider refuses the request about a fact before that fact is passed over. */
export const MAX_REFUSALS = 3; // configurable-ok: the established retry contract
const FACTS_PER_RUN = 2000; // configurable-ok: bounds the vector searches of one run
const NEIGHBOURS = 5; // configurable-ok: the fact itself is one of them
/** On the scale of the e5 model near-duplicates are at 0.99, paraphrases at 0.97 and other facts of the same subject at 0.91. */
const NEAR = 0.95; // configurable-ok: calibrated on that scale

const RELATIONS = ['DUPLICATE', 'CONTRADICTION', 'EVOLUTION', 'INDEPENDENT'] as const;
const COUNTED_AS = { DUPLICATE: 'merged', CONTRADICTION: 'contradictions', EVOLUTION: 'evolutions' } as const;

/** What the model said about a pair, as far as it can be used. */
interface Verdict {
  relation: (typeof RELATIONS)[number];
  merged: string | null;
  /** Korean for `merged`. */
  mergedKr: string | null;
  reason: string;
}
type Pair = ReturnType<typeof orderFacts>;

export interface ConsolidationRun {
  /** Facts the run is done with, and the last of them. */
  processed: number;
  position: string | null;
  /** Calls made, whatever came of them. */
  haikuCalls: number;
  merged: number;
  contradictions: number;
  evolutions: number;
  /** Facts whose sentence changed, and of those the ones left without a Korean sentence. */
  rewrites: number;
  rewritesWithoutKorean: number;
  /** Verdicts not applied: another process changed one of the two facts while the model was asked. */
  changedPairs: number;
  /** Comparisons for which facts.content_at was not there and could not be added: such facts are ordered by creation time. */
  withoutContentTime: number;
  /** Searches that ended at the KNN limit with neighbours possibly unread. */
  cappedSearches: number;
  /** The last failure. `held`: the run ended there and the next one begins with this fact. */
  lastError: (ConsolidateFailure & { factId: string; held: boolean }) | null;
}

/** What can be stored of a sentence the model wrote: something to read, not a line of the prompt, and no secret from the facts it saw. */
function usable(value: unknown, rejectReason: (text: string) => string | null): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  const reason = rejectReason(text) ?? secretRejectReason(text);
  if (reason) console.error(`Consolidation: a sentence of the model is not used (${reason})`);
  return reason ? null : text;
}

function readVerdict(response: string): Verdict | null {
  const said = parseJsonResponse<Record<string, unknown>>(response);
  const relation = RELATIONS.find((r) => r === said?.relation);
  if (!said || !relation) return null;
  const merged = usable(said.merged_fact, factTextRejectReason);
  return {
    relation, merged,
    mergedKr: merged && usable(said.merged_fact_kr, factKrRejectReason),
    reason: typeof said.reason === 'string' ? said.reason : '',
  };
}

/** JSON strings: a fact with quotes or line breaks in it cannot pass for another line of the question. */
export const buildConsolidationPrompt = (existingFact: string, newFact: string): string =>
  `Existing fact: ${JSON.stringify(existingFact)}\nNew fact: ${JSON.stringify(newFact)}`;

async function judge({ older, newer }: Pair, run: ConsolidationRun): Promise<Verdict | null> {
  if (sentenceKey(older.fact) === sentenceKey(newer.fact)) {
    return { relation: 'DUPLICATE', merged: null, mergedKr: null, reason: 'the same sentence' };
  }
  run.haikuCalls++;
  const response = await callHaiku(CONSOLIDATION_SYSTEM_PROMPT, buildConsolidationPrompt(older.fact, newer.fact))
    .catch((error: unknown) => { throw new LlmCallError(error); });
  return readVerdict(response);
}

/** Loaded when it is needed: most runs embed nothing. */
const embed = async (text: string): Promise<number[]> => (await import('./embeddings.js')).generateEmbedding(text);

/**
 * The fact with vectors of the model in use, as those of all its neighbours are: by others it would find none and be
 * passed over. They are made here when the worker that renews them has not come to this fact yet.
 */
async function withCurrentVectors(db: Database.Database, fact: Fact): Promise<Fact> {
  const isCurrent = db.prepare('SELECT embedding_version FROM facts WHERE id = ?').pluck().get(fact.id) === EMBEDDING_VERSION;
  if (isCurrent && fact.embedding) return fact;
  const korean = db.prepare('SELECT fact_kr FROM facts WHERE id = ?').pluck().get(fact.id) as string | null;
  const embedding = new Float32Array(await embed(fact.fact));
  const ofKorean = korean ? await embed(korean) : null;
  db.transaction(() => {
    const renewed = db.prepare('UPDATE facts SET embedding = ?, embedding_version = ? WHERE id = ? AND is_active = 1 AND fact = ? AND fact_kr IS ?')
      .run(Buffer.from(embedding.buffer), EMBEDDING_VERSION, fact.id, fact.fact, korean).changes > 0;
    if (renewed) putVector(db, 'vec_facts', fact.id, embedding);
    if (renewed && ofKorean) putVector(db, 'vec_facts_kr', fact.id, ofKorean);
  }).immediate();
  return { ...fact, embedding };
}

/**
 * The nearest neighbour known to have been said earlier or later. Without one, the nearest that has a conversation
 * behind it like the fact itself: whether two facts say the same can be told without knowing which came first.
 */
function pairOf(db: Database.Database, driver: Fact, neighbours: Array<{ fact: Fact }>): Pair | null {
  const ordered = firstOrderedPair(db, driver, neighbours);
  if (ordered) return ordered;
  const wasSaid = (fact: Fact): boolean => fact.source_exchange_ids.some((id) => !id.startsWith('memory-doc:'));
  const other = wasSaid(driver) && neighbours.find(({ fact }) => wasSaid(fact));
  return other ? orderFacts(db, driver, other.fact) : null;
}

/** The fact that stays, the one that goes, and the sentence that is left. */
function outcome({ older, newer }: Pair, { relation, merged }: Verdict): { stays: Fact; goes: Fact; sentence: string } {
  if (relation === 'CONTRADICTION') return { stays: newer, goes: older, sentence: merged ?? newer.fact };
  return { stays: older, goes: newer, sentence: relation === 'DUPLICATE' ? older.fact : merged ?? newer.fact };
}

/** A sentence with the vector and the Korean sentence that belong to it: those of the fact it is taken from, if it is. */
async function wordingOf(db: Database.Database, sentence: string, from: Fact, mergedKr: string | null) {
  const taken = sentence === from.fact;
  const embedding = taken && from.embedding ? Array.from(from.embedding) : await embed(sentence);
  const korean = (taken ? db.transaction(() => getFactKorean(db, from.id))() : null) ?? (mergedKr ? { text: mergedKr, vector: null } : null);
  if (!korean) return { fact: sentence, embedding, fact_kr: null };
  return { fact: sentence, embedding, fact_kr: korean.text, embedding_kr: korean.vector ?? await embed(korean.text) };
}

/** Labels of a fact that is merged away. `verified` was said of its wording, so it goes along only with that. */
function keepTags(db: Database.Database, stays: string, goes: Fact, sentence: string): void {
  const own = getFactTags(db, stays);
  const more = (goes.tags ?? [])
    .filter((tag) => normalizeTag(tag) === tag && !own.includes(tag) && (tag !== 'verified' || sentence === goes.fact))
    .slice(0, Math.max(0, MAX_TAGS_PER_FACT - own.length));
  if (more.length > 0) addFactTags(db, stays, more);
}

/**
 * Apply a verdict in one transaction. Returns null, having written nothing, when the pair is no longer the one that
 * was judged: seconds have passed, and another process may have switched a fact off, rewritten it, or corrected the
 * times of its conversation.
 */
async function apply(db: Database.Database, pair: Pair, verdict: Verdict): Promise<{ rewritten: boolean; withoutKorean: boolean } | null> {
  const { stays, goes, sentence } = outcome(pair, verdict);
  const wording = sentence === stays.fact ? null : await wordingOf(db, sentence, goes, verdict.mergedKr);
  return db.transaction(() => {
    const older = getActiveFact(db, pair.older.id);
    const newer = getActiveFact(db, pair.newer.id);
    if (older?.fact !== pair.older.fact || newer?.fact !== pair.newer.fact) return null;
    const order = orderFacts(db, older, newer);
    if (order.newer.id !== newer.id || order.uncertain !== pair.uncertain) return null;

    const gone = goes.id === newer.id ? newer : older;
    const absorbs = verdict.relation !== 'CONTRADICTION';
    if (order.window && ensureFactContentAtColumn(db)) saveStatementWindow(db, stays.id, order.window);
    else if (!order.uncertain) raiseFactContentTime(db, stays.id, newer.content_at ?? newer.created_at);
    // Without a window it was said at some time within its sources, which are those of both facts now.
    else if (older.statement_window) db.prepare('UPDATE facts SET statement_window = NULL, content_at = NULL WHERE id = ?').run(older.id);
    if (wording || absorbs) {
      updateFact(db, stays.id, {
        ...wording,
        // The merge itself confirms the fact that stays, so at least 1.
        ...(absorbs && { consolidated_count_add: Math.max(1, gone.consolidated_count ?? 1), add_source_exchange_ids: gone.source_exchange_ids }),
      });
    }
    if (wording) judgeAgain(db, stays.id);
    if (absorbs) {
      keepTags(db, stays.id, gone, sentence);
      if (wording && sentence !== gone.fact) judgeAgain(db, gone.id); // so nothing judged by its sentence goes along
      moveRelations(db, gone.id, stays.id);
    }
    deactivateFact(db, gone.id);
    const revised = verdict.relation === 'DUPLICATE' ? [] : wording && !absorbs ? [older, newer] : [older];
    for (const { id, fact } of revised) {
      insertRevision(db, { fact_id: id, previous_fact: fact, new_fact: sentence, reason: verdict.reason, source_exchange_id: null });
    }
    return { rewritten: wording !== null, withoutKorean: wording !== null && !wording.fact_kr && !/[\uAC00-\uD7A3]/.test(sentence) };
  }).immediate();
}

/** Compare a fact with its nearest neighbour of the same scope: facts of a project are not seen, or changed, by others. */
async function consolidateOne(db: Database.Database, fact: Fact, run: ConsolidationRun): Promise<void> {
  if (fact.scope_type !== 'global' && !fact.scope_project) return;
  const driver = await withCurrentVectors(db, fact);
  const scope = driver.scope_type === 'global' ? { type: 'global' as const } : { type: 'project' as const, project: driver.scope_project! };
  const neighbours = searchSimilarFactsSameScope(db, Array.from(driver.embedding!), scope, NEIGHBOURS, NEAR, {
    onCapReached: () => { run.cappedSearches++; },
    krVectorOfFactId: driver.id,
  }).filter((hit) => hit.fact.id !== driver.id);
  if (neighbours.length === 0) return;
  // Now, not in the transaction that needs it: a merge that fails would take the new column with it.
  if (!ensureFactContentAtColumn(db)) run.withoutContentTime++;
  const pair = pairOf(db, driver, neighbours);
  if (!pair) return;
  const verdict = await judge(pair, run);
  if (!verdict || verdict.relation === 'INDEPENDENT' || (pair.uncertain && verdict.relation !== 'DUPLICATE')) return;
  const applied = await apply(db, pair, verdict);
  if (!applied) {
    run.changedPairs++;
    return;
  }
  run[COUNTED_AS[verdict.relation]]++;
  if (applied.rewritten) run.rewrites++;
  if (applied.withoutKorean) run.rewritesWithoutKorean++;
}

/**
 * Whether the run has to stop at a fact that failed. Only a request the provider refuses as such is the fact's own
 * fault, and after a few runs the fact is passed over. An outage, a failure nobody knows and an error of this program
 * say nothing about the fact: passing over it would turn them into facts that are never compared.
 */
function failureOf(db: Database.Database, factId: string, error: unknown): NonNullable<ConsolidationRun['lastError']> {
  const kind = error instanceof LlmCallError ? classifyLlmError(error) : 'internal';
  const refuse = db.prepare('UPDATE facts SET consolidation_attempts = consolidation_attempts + 1 WHERE id = ? RETURNING consolidation_attempts').pluck();
  const refusals = kind === 'deterministic' ? refuse.get(factId) as number : 0;
  return { factId, kind, message: messageOf(error), held: refusals < MAX_REFUSALS };
}

/** Compare every fact stored since the last run with its neighbours, one after the other, until the budget is spent. */
export async function consolidateAllPending(db: Database.Database): Promise<ConsolidationRun> {
  const run: ConsolidationRun = {
    processed: 0, position: null, haikuCalls: 0, merged: 0, contradictions: 0, evolutions: 0, rewrites: 0, rewritesWithoutKorean: 0,
    changedPairs: 0, withoutContentTime: 0, cappedSearches: 0, lastError: null,
  };
  for (const id of pendingFacts(db, FACTS_PER_RUN)) {
    if (run.haikuCalls >= MAX_HAIKU_CALLS) break;
    try {
      // As it is now: an earlier comparison may have switched it off or given it another sentence.
      const fact = getActiveFact(db, id);
      if (fact) await consolidateOne(db, fact, run);
      db.prepare('UPDATE facts SET consolidation_attempts = 0 WHERE id = ? AND consolidation_attempts > 0').run(id);
      moveConsolidationTo(db, id);
    } catch (error) {
      run.lastError = failureOf(db, id, error);
      if (run.lastError.held) break;
      moveConsolidationTo(db, id);
    }
    run.processed++;
    run.position = id;
  }
  return run;
}
