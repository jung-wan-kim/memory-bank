import type Database from 'better-sqlite3';
/**
 * How vectors are stored: vec0 tables of 384 numbers each, as 32-bit floats (databases made before 1.4) or as
 * bytes, `round(x * scale)`. The scale belongs to the table. 127 is what a table without a record has - every table
 * a new database gets, so older builds that share it read it right; 600 is what the fact tables get when they are
 * converted from floats (no component of this model's vectors is beyond 127/600, and it orders neighbours like the
 * floats do). Distances come back multiplied by the scale.
 */
export type VecDtype = 'float32' | 'int8';
export interface VecQuant {
    dtype: VecDtype;
    scale: number;
}
export declare const VEC_INT8_SCALE = 127;
export declare const FACT_VEC_INT8_SCALE = 600;
/** Table of the recorded scales. Written in the transaction that swaps a table, so the two change together. */
export declare const VEC_INT8_SCALE_TABLE = "vec_int8_scale";
export declare const FACT_VEC_TABLES: readonly ["vec_facts", "vec_facts_kr", "vec_categories"];
/** The largest k a vec0 search takes; one more and it throws, so a caller that wants more has to stop here. */
export declare const VEC0_KNN_K_MAX = 4096;
export declare const factVecTableDdl: (table: string, type: "int8" | "FLOAT", { ifNotExists }?: {
    ifNotExists?: boolean | undefined;
}) => string;
/** From the table itself, never from a flag. A table that is not there yet will be made with bytes. */
export declare function getVecTableDtype(db: Database.Database, table: string): VecDtype;
/** Throws on a scale that cannot be: reading vectors with a guessed one would shift every similarity unnoticed. */
export declare function getVecQuant(db: Database.Database, table: string): VecQuant;
export declare function embeddingToVecBlob(embedding: ArrayLike<number>, { dtype, scale }: VecQuant): Buffer;
/** The placeholder for a vector in a statement on such a table. */
export declare const vecParamSql: ({ dtype }: VecQuant) => string;
export declare const normalizeVecDistance: (distance: number, { scale }: VecQuant) => number;
/** Cosine similarity of two vectors of length 1 with this distance (normalized first when the table holds bytes). */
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
/** vec0 has no REPLACE. */
export declare function putVector(db: Database.Database, table: string, id: string, embedding: ArrayLike<number>): void;
export declare function dropVector(db: Database.Database, table: string, id: string): void;
