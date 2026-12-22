import type Database from 'better-sqlite3';
import { insertExchange, isExchangeCurrent } from './db.js';
import { EMBEDDING_VERSION, generateExchangeEmbedding } from './embeddings.js';
import { shouldIndexExchange } from './noise.js';
import { passagesOfTurn } from './passages.js';
import { EXTRACTION_STATE } from './pending-extraction.js';
import { buildReembedPending } from './reembed-selector.js';
import { isLocked } from './sql.js';
import { messageOf } from './text.js';
import type { ConversationExchange } from './types.js';
import { putVector } from './vectors.js';

export interface IndexExchangesResult {
  indexed: number;
  /** In the index with this text and a vector. */
  unchanged: number;
  /** Never indexed: the plugin's own worker prompts and machine noise. */
  filtered: number;
  /** Not written: the index has a later state of the turn. */
  superseded: number;
}

/**
 * The one way a parsed exchange gets into the index: sync, the indexer commands and repair refuse the same things. The
 * text goes first and is found by its words from then on. The vectors take a hundred times as long and follow, with
 * `vectorsLater` when the caller asks for them (fillVectors).
 */
export async function indexExchanges(
  db: Database.Database,
  exchanges: ConversationExchange[],
  { codingAgent, vectorsLater = false }: { codingAgent?: string; vectorsLater?: boolean } = {},
): Promise<IndexExchangesResult> {
  const result: IndexExchangesResult = { indexed: 0, unchanged: 0, filtered: 0, superseded: 0 };
  const hasText = db.prepare('SELECT 1 FROM exchanges WHERE id = ? AND user_message = ? AND assistant_message = ?');
  const store = (exchange: ConversationExchange): boolean =>
    insertExchange(db, exchange, null, undefined, passagesOfTurn({ ...exchange, userLine: exchange.lineStart }));
  const withoutVector: string[] = [];
  let failed = true;
  try {
    for (const exchange of exchanges) {
      if (codingAgent) exchange.codingAgent = codingAgent;
      if (!shouldIndexExchange(exchange)) result.filtered++;
      else if (isExchangeCurrent(db, exchange.id, exchange)) result.unchanged++;
      else if (hasText.get(exchange.id, exchange.userMessage, exchange.assistantMessage) || store(exchange)) withoutVector.push(exchange.id);
      else result.superseded++;
    }
    if (!vectorsLater) await fillVectors(db, { ids: withoutVector });
    result.indexed = withoutVector.length;
    failed = false;
  } finally {
    moveSourcesOfReplacedSnapshots(db, failed);
  }
  return result;
}

/**
 * Give turns that have no vector of the current model one: the given ones, those of a conversation or all, newest first,
 * up to `limit` and until `stop` says so. Returns how many got one. What another process changes while the model works is left for the next run.
 */
export async function fillVectors(
  db: Database.Database,
  { ids, archivePath, limit = Infinity, stop = () => false }: {
    ids?: readonly string[];
    archivePath?: string;
    limit?: number;
    stop?: () => boolean;
  } = {},
): Promise<number> {
  const pending = buildReembedPending(EMBEDDING_VERSION);
  const waiting = ids ?? db.prepare(`SELECT id FROM exchanges e WHERE ${archivePath ? 'archive_path = ?' : 'TRUE'} AND ${pending.clause} ORDER BY timestamp DESC`)
    .pluck().all(...(archivePath ? [archivePath] : []), ...pending.params) as string[];
  const read = db.prepare(`SELECT user_message, assistant_message FROM exchanges e WHERE id = ? AND ${pending.clause}`);
  // In the order they were called in: the text is the one the turn was first embedded with.
  const toolNames = db.prepare('SELECT tool_name FROM tool_calls WHERE exchange_id = ? ORDER BY rowid').pluck();
  const stamp = db.prepare(`UPDATE exchanges AS e SET embedding_version = ? WHERE id = ? AND user_message = ? AND assistant_message = ? AND ${pending.clause}`);
  let filled = 0;
  for (const id of waiting) {
    if (filled >= limit || stop()) break;
    const turn = read.get(id, ...pending.params) as { user_message: string; assistant_message: string } | undefined;
    if (!turn) continue;
    const vector = await generateExchangeEmbedding(turn.user_message, turn.assistant_message, toolNames.all(id) as string[]);
    db.transaction(() => {
      if (stamp.run(EMBEDDING_VERSION, id, turn.user_message, turn.assistant_message, ...pending.params).changes === 0) return;
      putVector(db, 'vec_exchanges', id, vector);
      filled++;
    }).immediate();
  }
  return filled;
}

/** What a busy database refuses now the next run does. Nothing thrown here may hide a failure on its way out. */
function moveSourcesOfReplacedSnapshots(db: Database.Database, afterFailure: boolean): void {
  try {
    repointQueuedExchangeSources(db);
  } catch (error) {
    if (!afterFailure && !isLocked(error)) throw error;
    console.error(`[index] sources of replaced snapshots not moved yet (the next indexing run does it): ${messageOf(error)}`);
  }
}

const DAY_MS = 24 * 60 * 60 * 1000; // configurable-ok: longer than any extraction runs
/**
 * Facts and revisions that name a replaced snapshot of a turn as their source get the row that took its place, which
 * insertExchange wrote down. Every fact is read for it, without the write lock:
 *  - at once when facts had been taken from the session before, unless they are being taken from it right now;
 *  - for every pair once more when it is a day old, since an extraction can have read the old row and saved its facts
 *    later, and a fact from another machine can name a turn of a session nothing was taken from.
 * Nothing can name the old row then, and the pair goes. Returns how many facts and revisions were changed.
 */
export function repointQueuedExchangeSources(db: Database.Database): number {
  const dayAgo = Date.now() - DAY_MS;
  const pairs = db.prepare(`
    SELECT from_id AS old, to_id AS by, queued_at < ? AS final,
      EXISTS (SELECT 1 FROM exchanges WHERE id = q.from_id) AS back,
      EXISTS (SELECT 1 FROM extraction_log WHERE session_id = q.session_id AND extracted <> ${EXTRACTION_STATE.CLAIMED}) AS extracted
    FROM exchange_repoints q
  `).all(dayAgo) as Array<{ old: string; by: string; final: number; back: number; extracted: number }>;
  if (!pairs.some((pair) => pair.final || pair.extracted)) return 0;
  // A row that was indexed again under its old id is named rightly.
  const replacedBy = new Map(pairs.filter((pair) => !pair.back).map((pair) => [pair.old, pair.by]));
  const moved = (sources: unknown[]): unknown[] => [...new Set(sources.map((id) => replacedBy.get(id as string) ?? id))];
  const factSources = db.prepare(`SELECT id, source_exchange_ids AS sources FROM facts WHERE source_exchange_ids <> '[]'`);
  const names = ({ sources }: { sources: string }): boolean => listOf(sources).some((id) => replacedBy.has(id as string));
  const facts = [...factSources.iterate() as Iterable<{ id: string; sources: string }>].filter(names).map((fact) => fact.id);
  const revisionSource = db.prepare('SELECT id, source_exchange_id AS source FROM fact_revisions WHERE source_exchange_id IS NOT NULL');
  const revisions = (revisionSource.all() as Array<{ id: string; source: string }>).filter(({ source }) => replacedBy.has(source));

  return db.transaction(() => {
    const read = db.prepare('SELECT source_exchange_ids FROM facts WHERE id = ?').pluck();
    const write = db.prepare('UPDATE facts SET source_exchange_ids = ? WHERE id = ?');
    for (const id of facts) {
      const sources = read.get(id) as string | undefined; // again: it may have changed since
      if (sources && names({ sources })) write.run(JSON.stringify(moved(listOf(sources))), id);
    }
    const writeRevision = db.prepare('UPDATE fact_revisions SET source_exchange_id = ? WHERE id = ? AND source_exchange_id = ?');
    for (const { id, source } of revisions) writeRevision.run(replacedBy.get(source), id, source);
    const settle = db.prepare('DELETE FROM exchange_repoints WHERE from_id = ? AND to_id = ?');
    const looked = db.prepare('UPDATE exchange_repoints SET session_id = NULL WHERE from_id = ? AND to_id = ?');
    for (const { old, by, final } of pairs) (final ? settle : looked).run(old, by);
    return facts.length + revisions.length;
  }).immediate();
}

/** The sources of a fact as they are stored; what is not a list names nothing. */
function listOf(stored: string): unknown[] {
  try {
    const list: unknown = JSON.parse(stored);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
