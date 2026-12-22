import type Database from 'better-sqlite3';
import { hasTable } from './sql.js';
import { messageOf } from './text.js';

/**
 * How vectors are stored: vec0 tables of 384 numbers each, as 32-bit floats (databases made before 1.3.4) or as bytes,
 * `round(x * scale)`. A table without a record of its scale has 127: every table of a new database, so that older
 * builds read it right. Tables of facts that are converted from floats get the finer one below.
 */
export type VecDtype = 'float32' | 'int8';
export interface VecQuant { dtype: VecDtype; scale: number }

export const VEC_INT8_SCALE = 127; // configurable-ok: on-disk format
/**
 * As fine as the distances allow: sqlite-vec squares the difference of two bytes in 16 bits, so it must not be over
 * 181. No byte of such a table is beyond 90 therefore, which is a component of 0.209. Hardly a text has a larger one
 * (the largest found by looking for it was 0.239), and that is stored as if it were 0.209. Until 1.10 the scale was 600.
 */
export const FACT_VEC_INT8_SCALE = 430; // configurable-ok: on-disk format
/** The scales, written in the transaction that swaps a table. */
export const VEC_INT8_SCALE_TABLE = 'vec_int8_scale';
export const FACT_VEC_TABLES = ['vec_facts', 'vec_facts_kr', 'vec_categories'] as const;
export const VEC_TABLES: readonly string[] = ['vec_exchanges', ...FACT_VEC_TABLES];
/** The largest k a vec0 search takes: one more and it throws. */
export const VEC0_KNN_K_MAX = 4096;

export const factVecTableDdl = (table: string, type: 'int8' | 'FLOAT'): string =>
  `CREATE VIRTUAL TABLE ${table} USING vec0(id TEXT PRIMARY KEY, embedding ${type}[384])`;

/** From the table itself, never from a flag. A table that is not there yet will be made with bytes. */
export function getVecTableDtype(db: Database.Database, table: string): VecDtype {
  if (!VEC_TABLES.includes(table)) throw new Error(`not a vec table: ${table}`);
  const ddl = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).pluck().get(table) as string | undefined;
  return !ddl || /int8\s*\[/i.test(ddl) ? 'int8' : 'float32';
}

/** Throws on a scale that cannot be: reading vectors with a guessed one would shift every similarity unnoticed. */
export function getVecQuant(db: Database.Database, table: string): VecQuant {
  const dtype = getVecTableDtype(db, table);
  if (dtype === 'float32') return { dtype, scale: 1 };
  const scale = hasTable(db, VEC_INT8_SCALE_TABLE)
    ? db.prepare(`SELECT scale FROM ${VEC_INT8_SCALE_TABLE} WHERE table_name = ?`).pluck().get(table) as number | undefined
    : undefined;
  if (scale !== undefined && !(scale > 0 && scale <= 10_000)) throw new Error(`${VEC_INT8_SCALE_TABLE}: invalid scale ${scale} for ${table}`);
  return { dtype, scale: scale ?? VEC_INT8_SCALE };
}

/** The numbers of a vector that is stored as floats. (The bytes are copied: they may begin at any address.) */
export const floatsOf = (stored: Uint8Array): Float32Array => new Float32Array(new Uint8Array(stored).buffer);

export function embeddingToVecBlob(embedding: ArrayLike<number>, { dtype, scale }: VecQuant): Buffer {
  const most = scale === FACT_VEC_INT8_SCALE ? 90 : 127;
  const stored = dtype === 'int8'
    ? Int8Array.from(embedding, (x) => Math.max(-most, Math.min(most, Math.round(x * scale))))
    : Float32Array.from(embedding);
  return Buffer.from(stored.buffer);
}

/** The placeholder for a vector in a statement on such a table. */
export const vecParamSql = ({ dtype }: VecQuant): string => (dtype === 'int8' ? 'vec_int8(?)' : '?');
/** Distances of stored bytes come back multiplied by the scale. */
export const normalizeVecDistance = (distance: number, { scale }: VecQuant): number => distance / scale;
/** Cosine similarity of two vectors of length 1 with this distance. */
export const l2DistanceToSimilarity = (distance: number): number => 1 - (distance * distance) / 2;

/**
 * Look at the format of a vec table and ask it, both at one moment: a migration can swap it for one with another scale,
 * and what is worked out with the old one is wrong unnoticed. A failure is tried once more; no table holds nothing.
 */
function onVecTable<T>(db: Database.Database, nothing: T, query: () => T): T {
  const ask = db.transaction(query);
  try {
    return ask();
  } catch (error) {
    return /no such table/i.test(messageOf(error)) ? nothing : ask();
  }
}

/** The `k` rows nearest to `embedding` (at most VEC0_KNN_K_MAX), nearest first. */
export function nearest(db: Database.Database, table: string, embedding: ArrayLike<number>, k: number): Array<{ id: string; distance: number }> {
  return onVecTable(db, [], () => {
    const quant = getVecQuant(db, table);
    const rows = db.prepare(`SELECT id, distance FROM ${table} WHERE embedding MATCH ${vecParamSql(quant)} ORDER BY distance LIMIT ?`)
      .all(embeddingToVecBlob(embedding, quant), k) as Array<{ id: string; distance: number }>;
    return rows.map(({ id, distance }) => ({ id, distance: normalizeVecDistance(distance, quant) }));
  });
}

/** Distance of one stored vector to `embedding`, or null when `id` has none. */
export function distanceTo(db: Database.Database, table: string, id: string, embedding: ArrayLike<number>): number | null {
  return onVecTable(db, null, () => {
    const quant = getVecQuant(db, table);
    const distance = db.prepare(`SELECT vec_distance_l2(embedding, ${vecParamSql(quant)}) FROM ${table} WHERE id = ?`)
      .pluck().get(embeddingToVecBlob(embedding, quant), id) as number | undefined;
    return distance === undefined ? null : normalizeVecDistance(distance, quant);
  });
}

/** The vector stored for `id`, or null. Stored again in the same table it is the same bytes. */
export function storedVector(db: Database.Database, table: string, id: string): number[] | null {
  return onVecTable(db, null, () => {
    const { dtype, scale } = getVecQuant(db, table);
    const blob = db.prepare(`SELECT embedding FROM ${table} WHERE id = ?`).pluck().get(id) as Buffer | undefined;
    if (!blob) return null;
    return dtype === 'int8' ? Array.from(new Int8Array(new Uint8Array(blob).buffer), (x) => x / scale) : Array.from(floatsOf(blob));
  });
}

/** In a transaction that has the write lock: the format it reads must be the one the table has when it writes. */
export const putVector = (db: Database.Database, table: string, id: string, embedding: ArrayLike<number>): void =>
  putBytes(db, table, id, embeddingToVecBlob(embedding, getVecQuant(db, table)));

/** The same for bytes that are in the format of the table. vec0 has no REPLACE. */
export function putBytes(db: Database.Database, table: string, id: string, bytes: Uint8Array): void {
  dropVector(db, table, id);
  db.prepare(`INSERT INTO ${table} (id, embedding) VALUES (?, ${vecParamSql(getVecQuant(db, table))})`).run(id, bytes);
}

export function dropVector(db: Database.Database, table: string, id: string): void {
  db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
}
