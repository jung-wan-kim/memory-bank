import { hasTable } from './sql.js';
import { dropVector, getVecQuant, vecParamSql } from './vectors.js';
export const backupTableName = (prefix, now) => prefix + now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
/** Refuse a table name (a person has typed it, or a file) that no run gives: it goes into statements as it is. */
export function checkBackupName(prefix, table) {
    if (!table.startsWith(prefix) || !/^\d{14}$/.test(table.slice(prefix.length)))
        throw new Error(`not a backup table of this script: ${table}`);
}
export function checkBackupTable(db, prefix, table) {
    checkBackupName(prefix, table);
    if (!hasTable(db, table))
        throw new Error(`no such backup table: ${table}`);
}
export const insertRow = (db, table, row, onConflict = '') => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')}) ${onConflict}`)
    .run(...Object.values(row));
export const vectorFormat = (db, table) => JSON.stringify(getVecQuant(db, table));
export const vectorBytes = (db, table, id) => db.prepare(`SELECT embedding FROM ${table} WHERE id = ?`).pluck().get(id) ?? null;
export function putVectorBytes(db, table, id, bytes, format) {
    const now = vectorFormat(db, table);
    if (now !== format)
        throw new Error(`${table} is ${now} now but the backup holds ${format} bytes — not restored`);
    dropVector(db, table, id);
    if (bytes)
        db.prepare(`INSERT INTO ${table} (id, embedding) VALUES (?, ${vecParamSql(getVecQuant(db, table))})`).run(id, bytes);
}
/** Both vectors of a fact as columns of a backup row. */
export const FACT_VECTOR_COLUMNS = 'vec BLOB, vec_kr BLOB, vec_quant TEXT NOT NULL, vec_kr_quant TEXT NOT NULL';
export const factVectors = (db, id) => ({
    vec: vectorBytes(db, 'vec_facts', id),
    vec_kr: vectorBytes(db, 'vec_facts_kr', id),
    vec_quant: vectorFormat(db, 'vec_facts'),
    vec_kr_quant: vectorFormat(db, 'vec_facts_kr'),
});
export function putFactVectors(db, id, kept) {
    putVectorBytes(db, 'vec_facts', id, kept.vec, kept.vec_quant);
    putVectorBytes(db, 'vec_facts_kr', id, kept.vec_kr, kept.vec_kr_quant);
}
