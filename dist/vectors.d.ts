import type Database from 'better-sqlite3';
/**
 * How vectors are stored: vec0 tables of 384 numbers each, as 32-bit floats (databases made before 1.3.4) or as bytes,
 * `round(x * scale)`. A table without a record of its scale has 127: every table of a new database, so that older
 * builds read it right. Tables of facts that are converted from floats get the finer one below.
 */
export type VecDtype = 'float32' | 'int8';
export interface VecQuant {
    dtype: VecDtype;
    scale: number;
}
export declare const VEC_INT8_SCALE = 127;
/**
 * As fine as the distances allow: sqlite-vec squares the difference of two bytes in 16 bits, so it must not be over
 * 181. No byte of such a table is beyond 90 therefore, which is a component of 0.209. Hardly a text has a larger one
 * (the largest found by looking for it was 0.239), and that is stored as if it were 0.209. Until 1.10 the scale was 600.
 */
export declare const FACT_VEC_INT8_SCALE = 430;
/** The scales, written in the transaction that swaps a table. */
export declare const VEC_INT8_SCALE_TABLE = "vec_int8_scale";
export declare const FACT_VEC_TABLES: readonly ["vec_facts", "vec_facts_kr", "vec_categories"];
export declare const VEC_TABLES: readonly string[];
/** The largest k a vec0 search takes: one more and it throws. */
export declare const VEC0_KNN_K_MAX = 4096;
export declare const factVecTableDdl: (table: string, type: "int8" | "FLOAT") => string;
/** From the table itself, never from a flag. A table that is not there yet will be made with bytes. */
export declare function getVecTableDtype(db: Database.Database, table: string): VecDtype;
/** Throws on a scale that cannot be: reading vectors with a guessed one would shift every similarity unnoticed. */
export declare function getVecQuant(db: Database.Database, table: string): VecQuant;
/** The numbers of a vector that is stored as floats. (The bytes are copied: they may begin at any address.) */
export declare const floatsOf: (stored: Uint8Array) => Float32Array;
export declare function embeddingToVecBlob(embedding: ArrayLike<number>, { dtype, scale }: VecQuant): Buffer;
/** The placeholder for a vector in a statement on such a table. */
export declare const vecParamSql: ({ dtype }: VecQuant) => string;
/** Distances of stored bytes come back multiplied by the scale. */
export declare const normalizeVecDistance: (distance: number, { scale }: VecQuant) => number;
/** Cosine similarity of two vectors of length 1 with this distance. */
export declare const l2DistanceToSimilarity: (distance: number) => number;
/** The `k` rows nearest to `embedding` (at most VEC0_KNN_K_MAX), nearest first. */
export declare function nearest(db: Database.Database, table: string, embedding: ArrayLike<number>, k: number): Array<{
    id: string;
    distance: number;
}>;
/** Distance of one stored vector to `embedding`, or null when `id` has none. */
export declare function distanceTo(db: Database.Database, table: string, id: string, embedding: ArrayLike<number>): number | null;
/** The vector stored for `id`, or null. Stored again in the same table it is the same bytes. */
export declare function storedVector(db: Database.Database, table: string, id: string): number[] | null;
/** In a transaction that has the write lock: the format it reads must be the one the table has when it writes. */
export declare const putVector: (db: Database.Database, table: string, id: string, embedding: ArrayLike<number>) => void;
/** The same for bytes that are in the format of the table. vec0 has no REPLACE. */
export declare function putBytes(db: Database.Database, table: string, id: string, bytes: Uint8Array): void;
export declare function dropVector(db: Database.Database, table: string, id: string): void;
