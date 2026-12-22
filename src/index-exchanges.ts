import type Database from 'better-sqlite3';
import { hasFullerSnapshot, insertExchange, isExchangeCurrent, repointQueuedExchangeSources } from './db.js';
import { EMBEDDING_VERSION, generateExchangeEmbedding } from './embeddings.js';
import { shouldIndexExchange } from './noise.js';
import { passagesOfTurn } from './passages.js';
import { buildReembedPending } from './reembed-selector.js';
import { isLocked } from './sql.js';
import { messageOf } from './text.js';
import type { ConversationExchange } from './types.js';
import { putVector } from './vectors.js';

export interface IndexExchangesResult {
  indexed: number;
  /** Already indexed as they stand: same id, current embedding version, vector there. */
  unchanged: number;
  /** Never indexed: the plugin's own worker prompts and machine noise. */
  filtered: number;
  /** Not written: the turn is indexed from a later state of its file. */
  superseded: number;
}

/**
 * The one way a parsed exchange gets into the index, so that sync, the indexer commands and repair refuse the same
 * things. The text goes first and is found by its words from then on; the vectors, which take a hundred times as long,
 * follow - with `vectorsLater` only when the caller asks for them (fillVectors).
 */
export async function indexExchanges(
  db: Database.Database,
  exchanges: ConversationExchange[],
  { codingAgent, vectorsLater = false }: { codingAgent?: string; vectorsLater?: boolean } = {},
): Promise<IndexExchangesResult> {
  const result: IndexExchangesResult = { indexed: 0, unchanged: 0, filtered: 0, superseded: 0 };
  const written: string[] = [];
  let failed = true;
  try {
    for (const exchange of exchanges) {
      if (!shouldIndexExchange(exchange)) result.filtered++;
      else if (isExchangeCurrent(db, exchange.id)) result.unchanged++;
      else if (hasFullerSnapshot(db, exchange)) result.superseded++;
      else {
        if (codingAgent) exchange.codingAgent = codingAgent;
        const passages = passagesOfTurn({ ...exchange, userLine: exchange.lineStart });
        if (insertExchange(db, exchange, null, undefined, passages)) written.push(exchange.id);
        else result.superseded++; // a fuller one has arrived since the look
      }
    }
    if (!vectorsLater) await fillVectors(db, { ids: written });
    result.indexed = written.length;
    failed = false;
  } finally {
    moveSourcesOfReplacedSnapshots(db, failed);
  }
  return result;
}

interface PendingTurn { id: string; user_message: string; assistant_message: string }

/**
 * Give turns without a vector of the current model one: the given ones, or all, newest first. Returns how many got
 * one. A turn that is replaced while its text is being embedded gets none: its vector would belong to no turn.
 */
export async function fillVectors(
  db: Database.Database,
  { ids, limit = Infinity, stop = () => false }: { ids?: readonly string[]; limit?: number; stop?: () => boolean } = {},
): Promise<number> {
  const pending = buildReembedPending(EMBEDDING_VERSION);
  const next = db.prepare(`SELECT id, user_message, assistant_message FROM exchanges e WHERE ${pending.clause} ORDER BY timestamp DESC LIMIT 1`);
  const byId = db.prepare('SELECT id, user_message, assistant_message FROM exchanges WHERE id = ?');
  // In the order the tools were called, which is the order they were written in.
  const toolNames = db.prepare('SELECT tool_name FROM tool_calls WHERE exchange_id = ? ORDER BY rowid').pluck();
  const stamp = db.prepare('UPDATE exchanges SET embedding_version = ? WHERE id = ? AND user_message = ? AND assistant_message = ?');
  let done = 0;
  let last: string | undefined;
  for (let i = 0; done < limit && !stop() && (!ids || i < ids.length); i++) {
    const turn = (ids ? byId.get(ids[i]) : next.get(...pending.params)) as PendingTurn | undefined;
    if (!ids && (!turn || turn.id === last)) break; // nothing left, or nothing that can be done about it
    if (!turn) continue;
    last = turn.id;
    const vector = await generateExchangeEmbedding(turn.user_message, turn.assistant_message, toolNames.all(turn.id) as string[]);
    db.transaction(() => {
      if (stamp.run(EMBEDDING_VERSION, turn.id, turn.user_message, turn.assistant_message).changes === 0) return;
      putVector(db, 'vec_exchanges', turn.id, vector);
      done++;
    }).immediate();
  }
  return done;
}

/**
 * What named a replaced snapshot as its source is pointed at the row that took its place - outside the writes, because
 * it reads every fact. The pairs are stored, so what a busy database refuses now the next run does; after a failed run
 * nothing thrown here may hide the error on its way out.
 */
function moveSourcesOfReplacedSnapshots(db: Database.Database, afterFailure: boolean): void {
  try {
    repointQueuedExchangeSources(db);
  } catch (error) {
    if (!afterFailure && !isLocked(error)) throw error;
    console.error(`[index] sources of replaced snapshots not moved yet (the next indexing run does it): ${messageOf(error)}`);
  }
}
