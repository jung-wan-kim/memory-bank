import { hasTable } from './sql.js';
import { messageOf } from './text.js';
export const VEC_INT8_SCALE = 127; // configurable-ok: on-disk format
export const FACT_VEC_INT8_SCALE = 600; // configurable-ok: on-disk format
/** Table of the recorded scales. Written in the transaction that swaps a table, so the two change together. */
export const VEC_INT8_SCALE_TABLE = 'vec_int8_scale';
export const FACT_VEC_TABLES = ['vec_facts', 'vec_facts_kr', 'vec_categories'];
const VEC_TABLES = ['vec_exchanges', ...FACT_VEC_TABLES];
/** The largest k a vec0 search takes; one more and it throws, so a caller that wants more has to stop here. */
export const VEC0_KNN_K_MAX = 4096;
export const factVecTableDdl = (table, type, { ifNotExists = false } = {}) => `CREATE VIRTUAL TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${table} USING vec0(id TEXT PRIMARY KEY, embedding ${type}[384])`;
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
export function embeddingToVecBlob(embedding, { dtype, scale }) {
    const stored = dtype === 'int8'
        ? Int8Array.from(embedding, (x) => Math.max(-127, Math.min(127, Math.round(x * scale))))
        : Float32Array.from(embedding);
    return Buffer.from(stored.buffer);
}
/** The placeholder for a vector in a statement on such a table. */
export const vecParamSql = ({ dtype }) => (dtype === 'int8' ? 'vec_int8(?)' : '?');
export const normalizeVecDistance = (distance, { scale }) => distance / scale;
/** Cosine similarity of two vectors of length 1 with this distance (normalized first when the table holds bytes). */
export const l2DistanceToSimilarity = (distance) => 1 - (distance * distance) / 2;
/**
 * Run a query on a vec table. A migration or a compaction can swap the table between the look at its format and the
 * query, so a failure is tried once more; a table that does not exist holds nothing.
 */
function onVecTable(nothing, query) {
    try {
        return query();
    }
    catch (error) {
        return /no such table/i.test(messageOf(error)) ? nothing : query();
    }
}
/** The `k` rows nearest to `embedding` (at most VEC0_KNN_K_MAX), nearest first. */
export function nearest(db, table, embedding, k) {
    return onVecTable([], () => {
        const quant = getVecQuant(db, table);
        const rows = db.prepare(`SELECT id, distance FROM ${table} WHERE embedding MATCH ${vecParamSql(quant)} ORDER BY distance LIMIT ?`)
            .all(embeddingToVecBlob(embedding, quant), k);
        return rows.map(({ id, distance }) => ({ id, distance: normalizeVecDistance(distance, quant) }));
    });
}
/** Distance of one stored vector to `embedding`, or null when `id` has none. */
export function distanceTo(db, table, id, embedding) {
    return onVecTable(null, () => {
        const quant = getVecQuant(db, table);
        const distance = db.prepare(`SELECT vec_distance_l2(embedding, ${vecParamSql(quant)}) FROM ${table} WHERE id = ?`)
            .pluck().get(embeddingToVecBlob(embedding, quant), id);
        return distance === undefined ? null : normalizeVecDistance(distance, quant);
    });
}
/** The vector stored for `id`, or null. Stored again in the same table it is the same bytes. */
export function storedVector(db, table, id) {
    return onVecTable(null, () => {
        const { dtype, scale } = getVecQuant(db, table);
        const blob = db.prepare(`SELECT embedding FROM ${table} WHERE id = ?`).pluck().get(id);
        if (!blob)
            return null;
        const bytes = new Uint8Array(blob).buffer;
        return dtype === 'int8' ? Array.from(new Int8Array(bytes), (x) => x / scale) : Array.from(new Float32Array(bytes));
    });
}
/** vec0 has no REPLACE. */
export function putVector(db, table, id, embedding) {
    const quant = getVecQuant(db, table);
    dropVector(db, table, id);
    db.prepare(`INSERT INTO ${table} (id, embedding) VALUES (?, ${vecParamSql(quant)})`).run(id, embeddingToVecBlob(embedding, quant));
}
export function dropVector(db, table, id) {
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
}
