import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { EMBEDDING_VERSION, exchangeText } from './embedding-version.js';
import { preparePrivateDbFile } from './file-perms.js';
import { asStored, writePassages, type PreparedPassage } from './passages.js';
import { getDbPath } from './paths.js';
import { autoHealScopeProjects } from './project-canon.js';
import { buildReembedPending } from './reembed-selector.js';
import { dropFactsActiveIndex, ensureSchema } from './schema.js';
import { type Batches, inBatches, isLocked, pauseForOtherWriters, putRows } from './sql.js';
import { assertNotLiveDbUnderTest } from './test-guard.js';
import { head } from './text.js';
import type { ConversationExchange } from './types.js';
import { dropVector, putVector, storedVector } from './vectors.js';

export { createExchangeTurnIndex, ensureExchangeTurnIndex, EXCHANGE_TURN_INDEX, EXCHANGES_FTS_AD_DDL, FACTS_ACTIVE_INDEX_REDROP_MS } from './schema.js';
export { DELETE_BATCH_MAX_MS, DELETE_BATCH_PAUSE_MS, pauseForOtherWriters } from './sql.js';
export {
  embeddingToVecBlob, FACT_VEC_INT8_SCALE, FACT_VEC_TABLES, factVecTableDdl, getVecQuant, getVecTableDtype, l2DistanceToSimilarity,
  normalizeVecDistance, VEC_INT8_SCALE, VEC_INT8_SCALE_TABLE, vecParamSql, type VecDtype, type VecQuant,
} from './vectors.js';

/** How long a statement waits for another process to finish writing. */
const BUSY_TIMEOUT_MS = 5000; // configurable-ok

/** To look and never write, without vector search: for the session start, which must not wait. null when there is no database yet. */
export function openReadOnlyDatabase(): Database.Database | null {
  const file = getDbPath();
  return fs.existsSync(file) ? new Database(file, { readonly: true, fileMustExist: true }) : null;
}

/** The database, made or brought up to this version when it has to be. Opening one that is up to date only reads it. */
export function initDatabase(): Database.Database {
  const file = getDbPath();
  assertNotLiveDbUnderTest(file);
  preparePrivateDbFile(file);
  const db = new Database(file, { timeout: BUSY_TIMEOUT_MS });
  try {
    sqliteVec.load(db);
    writeAhead(db);
    // Sessions that read all the time keep the log from being emptied, and it grew to gigabytes: cut it when it is.
    db.pragma('journal_size_limit = 67108864');
    // A REPLACE does not tell the triggers of the row it deletes unless this is on.
    db.pragma('recursive_triggers = ON');
    ensureSchema(db);
    undoOlderVersions(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Two processes that make the same database at once: SQLite refuses one of them here without waiting. A database that
 * cannot be written like this - one in memory, one on some network drives - stays as it is, without an error.
 */
function writeAhead(db: Database.Database): void {
  for (const giveUpAt = Date.now() + BUSY_TIMEOUT_MS; ;) {
    try {
      if (db.pragma('journal_mode', { simple: true }) !== 'wal') db.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      if (!isLocked(error) || Date.now() > giveUpAt) throw error;
      pauseForOtherWriters(20);
    }
  }
}

/** What older versions that share the database put back. None of it is worth waiting for: the next open tries again. */
function undoOlderVersions(db: Database.Database): void {
  db.pragma('busy_timeout = 0');
  try {
    dropFactsActiveIndex(db);
    const slugOfOldVersion = `SELECT 1 FROM facts WHERE scope_type = 'project' AND scope_project >= '-' AND scope_project < '.' LIMIT 1`;
    if (db.prepare(slugOfOldVersion).get()) autoHealScopeProjects(db);
  } catch (error) {
    if (!isLocked(error)) throw error;
  } finally {
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
}

/** Longest input kept of a tool call. Only its beginning is ever shown; the transcript has all of it. */
export const TOOL_INPUT_MAX_CHARS = 1000; // configurable-ok: on-disk format
function shortened(input: string): string {
  const kept = head(input, TOOL_INPUT_MAX_CHARS);
  return kept === input ? input : `${kept}…[truncated: ${input.length - kept.length} more chars]`;
}

interface StoredTurn {
  id: string;
  line_end: number;
  user_message: string;
  assistant_message: string;
  embedding_version: number;
}

/**
 * Write a turn with its vector, tool calls and passages, in the place of what the index had of it: a turn that has
 * grown since has a new id, and its shorter snapshot goes. Returns false, with nothing written, when the turn is there
 * already in a longer state - a process that read the file earlier than another may write later.
 */
export function insertExchange(
  db: Database.Database,
  exchange: ConversationExchange,
  /** null: it comes later (fillVectors), and until then the turn is found by its words. */
  embedding: number[] | null,
  _toolNames?: string[],
  /** Without them the turn waits for the passage backfill. */
  passages?: readonly PreparedPassage[],
): boolean {
  return db.transaction(() => {
    const stored = db.prepare(`
      SELECT id, line_end, user_message, assistant_message, embedding_version FROM exchanges
      WHERE (archive_path = ? AND line_start = ?) OR id = ?
    `).all(exchange.archivePath, exchange.lineStart, exchange.id) as StoredTurn[];
    if (stored.some((other) => other.line_end > exchange.lineEnd && isBeginningOf(exchange, other))) return false;
    const vector = embedding ?? vectorOfSameText(db, exchange, stored);
    const agent = exchange.codingAgent || db.prepare('SELECT coding_agent FROM exchanges WHERE archive_path = ? LIMIT 1').pluck().get(exchange.archivePath);
    for (const { id } of stored) {
      if (id !== exchange.id) queueReplaced(db, id, exchange);
      deleteExchangeRows(db, id);
    }
    putRows(db, 'exchanges', {
      id: exchange.id,
      project: exchange.project,
      timestamp: exchange.timestamp,
      user_message: exchange.userMessage,
      assistant_message: exchange.assistantMessage,
      archive_path: exchange.archivePath,
      line_start: exchange.lineStart,
      line_end: exchange.lineEnd,
      last_indexed: Date.now(),
      parent_uuid: exchange.parentUuid || null,
      is_sidechain: exchange.isSidechain ? 1 : 0,
      session_id: exchange.sessionId || null,
      cwd: exchange.cwd || null,
      git_branch: exchange.gitBranch || null,
      claude_version: exchange.claudeVersion || null,
      thinking_level: exchange.thinkingLevel || null,
      thinking_disabled: exchange.thinkingDisabled ? 1 : 0,
      thinking_triggers: exchange.thinkingTriggers || null,
      coding_agent: agent || 'claude-code',
      embedding_version: vector ? EMBEDDING_VERSION : 0,
    });
    if (vector) putVector(db, 'vec_exchanges', exchange.id, vector);
    if (passages) writePassages(db, exchange.id, passages, exchange.assistantLines);
    putRows(db, 'tool_calls', ...(exchange.toolCalls ?? []).map((call) => ({
      id: call.id,
      exchange_id: call.exchangeId,
      tool_name: call.toolName,
      tool_input: call.toolInput ? shortened(JSON.stringify(call.toolInput)) : null,
      tool_result: call.toolResult || null,
      is_error: call.isError ? 1 : 0,
      timestamp: call.timestamp,
    })));
    return true;
  }).immediate(); // the lock before the first look: what is read here is still so when it is written
}

/** A transcript only grows, so what a turn held earlier is the beginning of what it holds later. */
const isBeginningOf = (turn: ConversationExchange, later: StoredTurn): boolean =>
  later.user_message === asStored(turn.userMessage) && later.assistant_message.startsWith(asStored(turn.assistantMessage));

/** The vector the index has of the same text: a turn mostly grows behind the part of it that is embedded. */
function vectorOfSameText(db: Database.Database, turn: ConversationExchange, stored: StoredTurn[]): number[] | null {
  const toolsOf = db.prepare('SELECT tool_name FROM tool_calls WHERE exchange_id = ? ORDER BY rowid').pluck();
  const text = exchangeText(asStored(turn.userMessage), asStored(turn.assistantMessage), turn.toolCalls?.map((call) => call.toolName));
  const same = stored.find((old) => old.embedding_version === EMBEDDING_VERSION
    && exchangeText(old.user_message, old.assistant_message, toolsOf.all(old.id) as string[]) === text);
  return same ? storedVector(db, 'vec_exchanges', same.id) : null;
}

/**
 * Note that facts which name `old` as their source have to name `by`. Finding them means reading every fact, so it is
 * not done here, under the write lock, but by repointQueuedExchangeSources - soon, when facts were taken from the session.
 */
function queueReplaced(db: Database.Database, old: string, by: ConversationExchange): void {
  db.prepare('UPDATE exchange_repoints SET to_id = ? WHERE to_id = ?').run(by.id, old);
  const extracted = db.prepare('SELECT session_id FROM extraction_log WHERE session_id = ?').pluck().get(by.sessionId ?? null);
  putRows(db, 'exchange_repoints', { from_id: old, to_id: by.id, session_id: extracted ?? null, queued_at: Date.now() });
}

/** The tool calls go before the turn they belong to: the database refuses the other order. */
function deleteExchangeRows(db: Database.Database, id: string): void {
  db.prepare('DELETE FROM tool_calls WHERE exchange_id = ?').run(id);
  dropVector(db, 'vec_exchanges', id);
  db.prepare('DELETE FROM exchanges WHERE id = ?').run(id);
}

/** Delete turns with all that belongs to them, `batchSize` at most in one transaction. Returns how many of the ids are done. */
export const deleteExchanges = (
  db: Database.Database, ids: readonly string[], batchSize = 2000, options: Pick<Batches, 'maxBatchMs' | 'pauseMs' | 'onBatch'> = {},
): number => inBatches(db, ids, (id) => deleteExchangeRows(db, id), { maxItems: batchSize, ...options });

/** Whether the index has this turn with a vector - and with this text, when it is given: then nothing has to be written. */
export function isExchangeCurrent(
  db: Database.Database, id: string, text?: Pick<ConversationExchange, 'userMessage' | 'assistantMessage'>,
): boolean {
  const pending = buildReembedPending(EMBEDDING_VERSION);
  return db.prepare(`SELECT 1 FROM exchanges e WHERE e.id = ? AND NOT (${pending.clause})${text ? ' AND user_message = ? AND assistant_message = ?' : ''}`)
    .get(id, ...pending.params, ...(text ? [text.userMessage, text.assistantMessage] : [])) !== undefined;
}
