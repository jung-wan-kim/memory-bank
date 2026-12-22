import { hasTable } from './sql.js';
import { messageOf } from './text.js';
export const VEC_INT8_SCALE = 127; // configurable-ok: on-disk format
/**
 * As fine as the distances allow: sqlite-vec squares the difference of two bytes in 16 bits, so it must not be over
 * 181. No byte of such a table is beyond 90 therefore, which is a component of 0.209. Hardly a text has a larger one
 * (the largest found by looking for it was 0.239), and that is stored as if it were 0.209. Until 1.10 the scale was 600.
 */
export const FACT_VEC_INT8_SCALE = 430; // configurable-ok: on-disk format
/** The scales, written in the transaction that swaps a table. */
export const VEC_INT8_SCALE_TABLE = 'vec_int8_scale';
export const FACT_VEC_TABLES = ['vec_facts', 'vec_facts_kr', 'vec_categories'];
export const VEC_TABLES = ['vec_exchanges', ...FACT_VEC_TABLES];
/** The largest k a vec0 search takes: one more and it throws. */
export const VEC0_KNN_K_MAX = 4096;
export const factVecTableDdl = (table, type) => `CREATE VIRTUAL TABLE ${table} USING vec0(id TEXT PRIMARY KEY, embedding ${type}[384])`;
/** From the table itself, never from a flag. A table that is not there yet will be made with bytes. */
export function getVecTableDtype(db, table) {
    if (!VEC_TABLES.includes(table))
        throw new Error(`not a vec table: ${table}`);
    const ddl = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).pluck().get(table);
    return !ddl || /int8\s*\[/i.test(ddl) ? 'int8' : 'float32';
}
/** Throws on a scale that cannot be: reading vectors with a guessed one would shift every similarity unnoticed. */
export function getVecQuant(db, table) {
    const dtype = getVecTableDtype(db, table);
    if (dtype === 'float32')
        return { dtype, scale: 1 };
    const scale = hasTable(db, VEC_INT8_SCALE_TABLE)
        ? db.prepare(`SELECT scale FROM ${VEC_INT8_SCALE_TABLE} WHERE table_name = ?`).pluck().get(table)
        : undefined;
    if (scale !== undefined && !(scale > 0 && scale <= 10_000))
        throw new Error(`${VEC_INT8_SCALE_TABLE}: invalid scale ${scale} for ${table}`);
    return { dtype, scale: scale ?? VEC_INT8_SCALE };
}
/** The numbers of a vector that is stored as floats. (The bytes are copied: they may begin at any address.) */
export const floatsOf = (stored) => new Float32Array(new Uint8Array(stored).buffer);
export function embeddingToVecBlob(embedding, { dtype, scale }) {
    const most = scale === FACT_VEC_INT8_SCALE ? 90 : 127;
    const stored = dtype === 'int8'
        ? Int8Array.from(embedding, (x) => Math.max(-most, Math.min(most, Math.round(x * scale))))
        : Float32Array.from(embedding);
    return Buffer.from(stored.buffer);
}
/** The placeholder for a vector in a statement on such a table. */
export const vecParamSql = ({ dtype }) => (dtype === 'int8' ? 'vec_int8(?)' : '?');
/** Distances of stored bytes come back multiplied by the scale. */
export const normalizeVecDistance = (distance, { scale }) => distance / scale;
/** Cosine similarity of two vectors of length 1 with this distance. */
export const l2DistanceToSimilarity = (distance) => 1 - (distance * distance) / 2;
/**
 * Look at the format of a vec table and ask it, both at one moment: a migration can swap it for one with another scale,
 * and what is worked out with the old one is wrong unnoticed. A failure is tried once more; no table holds nothing.
 */
function onVecTable(db, nothing, query) {
    const ask = db.transaction(query);
    try {
        return ask();
    }
    catch (error) {
        return /no such table/i.test(messageOf(error)) ? nothing : ask();
    }
}
/** The `k` rows nearest to `embedding` (at most VEC0_KNN_K_MAX), nearest first. */
export function nearest(db, table, embedding, k) {
    return onVecTable(db, [], () => {
        const quant = getVecQuant(db, table);
        const rows = db.prepare(`SELECT id, distance FROM ${table} WHERE embedding MATCH ${vecParamSql(quant)} ORDER BY distance LIMIT ?`)
            .all(embeddingToVecBlob(embedding, quant), k);
        return rows.map(({ id, distance }) => ({ id, distance: normalizeVecDistance(distance, quant) }));
    });
}
/** Distance of one stored vector to `embedding`, or null when `id` has none. */
export function distanceTo(db, table, id, embedding) {
    return onVecTable(db, null, () => {
        const quant = getVecQuant(db, table);
        const distance = db.prepare(`SELECT vec_distance_l2(embedding, ${vecParamSql(quant)}) FROM ${table} WHERE id = ?`)
            .pluck().get(embeddingToVecBlob(embedding, quant), id);
        return distance === undefined ? null : normalizeVecDistance(distance, quant);
    });
}
/** The vector stored for `id`, or null. Stored again in the same table it is the same bytes. */
export function storedVector(db, table, id) {
    return onVecTable(db, null, () => {
        const { dtype, scale } = getVecQuant(db, table);
        const blob = db.prepare(`SELECT embedding FROM ${table} WHERE id = ?`).pluck().get(id);
        if (!blob)
            return null;
        return dtype === 'int8' ? Array.from(new Int8Array(new Uint8Array(blob).buffer), (x) => x / scale) : Array.from(floatsOf(blob));
    });
}
/** In a transaction that has the write lock: the format it reads must be the one the table has when it writes. */
export const putVector = (db, table, id, embedding) => putBytes(db, table, id, embeddingToVecBlob(embedding, getVecQuant(db, table)));
/** The same for bytes that are in the format of the table. vec0 has no REPLACE. */
export function putBytes(db, table, id, bytes) {
    dropVector(db, table, id);
    db.prepare(`INSERT INTO ${table} (id, embedding) VALUES (?, ${vecParamSql(getVecQuant(db, table))})`).run(id, bytes);
}
export function dropVector(db, table, id) {
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
}
