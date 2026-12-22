import Database from 'better-sqlite3';
import { type PreparedPassage } from './passages.js';
import { type Batches } from './sql.js';
import type { ConversationExchange } from './types.js';
export { createExchangeTurnIndex, ensureExchangeTurnIndex, EXCHANGE_TURN_INDEX, EXCHANGES_FTS_AD_DDL, FACTS_ACTIVE_INDEX_REDROP_MS } from './schema.js';
export { DELETE_BATCH_MAX_MS, DELETE_BATCH_PAUSE_MS, pauseForOtherWriters } from './sql.js';
export { embeddingToVecBlob, FACT_VEC_INT8_SCALE, FACT_VEC_TABLES, factVecTableDdl, getVecQuant, getVecTableDtype, l2DistanceToSimilarity, normalizeVecDistance, VEC_INT8_SCALE, VEC_INT8_SCALE_TABLE, vecParamSql, type VecDtype, type VecQuant, } from './vectors.js';
/** To look and never write, without vector search: for the session start, which must not wait. null when there is no database yet. */
export declare function openReadOnlyDatabase(): Database.Database | null;
/** The database, made or brought up to this version when it has to be. Opening one that is up to date only reads it. */
export declare function initDatabase(file?: string): Database.Database;
/** Longest input kept of a tool call. Only its beginning is ever shown; the transcript has all of it. */
export declare const TOOL_INPUT_MAX_CHARS = 1000;
/**
 * Write a turn with its vector, tool calls and passages, in the place of what the index had of it: a turn that has
 * grown since has a new id, and its shorter snapshot goes. Returns false, with nothing written, when the turn is there
 * already in a longer state - a process that read the file earlier than another may write later.
 */
export declare function insertExchange(db: Database.Database, exchange: ConversationExchange, 
/** null: it comes later (fillVectors), and until then the turn is found by its words. */
embedding: number[] | null, _toolNames?: string[], 
/** Without them the turn waits for the passage backfill. */
passages?: readonly PreparedPassage[]): boolean;
/** Delete turns with all that belongs to them, `batchSize` at most in one transaction. Returns how many of the ids are done. */
export declare const deleteExchanges: (db: Database.Database, ids: readonly string[], batchSize?: number, options?: Pick<Batches, "maxBatchMs" | "pauseMs" | "onBatch">) => number;
/** Whether the index has this turn with a vector - and with this text, when it is given: then nothing has to be written. */
export declare function isExchangeCurrent(db: Database.Database, id: string, text?: Pick<ConversationExchange, 'userMessage' | 'assistantMessage'>): boolean;
