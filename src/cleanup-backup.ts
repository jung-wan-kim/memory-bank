import type Database from 'better-sqlite3';
import { hasTable } from './sql.js';
import { dropVector, getVecQuant, vecParamSql } from './vectors.js';

/**
 * What the clean-ups of the fact layer keep in the database itself, in a table per run, to be able to undo it: the
 * old values of the rows they change, and vectors as the bytes they were stored as. Those bytes mean something only
 * in a table of the same format, so the format is kept with them.
 */
type Row = Record<string, unknown>;

export const backupTableName = (prefix: string, now: Date): string => prefix + now.toISOString().replace(/[-:T]/g, '').slice(0, 14);

/** Refuse a table name (a person has typed it, or a file) that no run gives: it goes into statements as it is. */
export function checkBackupName(prefix: string, table: string): void {
  if (!table.startsWith(prefix) || !/^\d{14}$/.test(table.slice(prefix.length))) throw new Error(`not a backup table of this script: ${table}`);
}

export function checkBackupTable(db: Database.Database, prefix: string, table: string): void {
  checkBackupName(prefix, table);
  if (!hasTable(db, table)) throw new Error(`no such backup table: ${table}`);
}

export const insertRow = (db: Database.Database, table: string, row: Row, onConflict = ''): Database.RunResult =>
  db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')}) ${onConflict}`)
    .run(...Object.values(row));

export const vectorFormat = (db: Database.Database, table: string): string => JSON.stringify(getVecQuant(db, table));

export const vectorBytes = (db: Database.Database, table: string, id: string): Buffer | null =>
  (db.prepare(`SELECT embedding FROM ${table} WHERE id = ?`).pluck().get(id) as Buffer | undefined) ?? null;

export function putVectorBytes(db: Database.Database, table: string, id: string, bytes: Buffer | null, format: string): void {
  const now = vectorFormat(db, table);
  if (now !== format) throw new Error(`${table} is ${now} now but the backup holds ${format} bytes — not restored`);
  dropVector(db, table, id);
  if (bytes) db.prepare(`INSERT INTO ${table} (id, embedding) VALUES (?, ${vecParamSql(getVecQuant(db, table))})`).run(id, bytes);
}

/** Both vectors of a fact as columns of a backup row. */
export const FACT_VECTOR_COLUMNS = 'vec BLOB, vec_kr BLOB, vec_quant TEXT NOT NULL, vec_kr_quant TEXT NOT NULL';
export interface FactVectors { vec: Buffer | null; vec_kr: Buffer | null; vec_quant: string; vec_kr_quant: string }

export const factVectors = (db: Database.Database, id: string): FactVectors => ({
  vec: vectorBytes(db, 'vec_facts', id),
  vec_kr: vectorBytes(db, 'vec_facts_kr', id),
  vec_quant: vectorFormat(db, 'vec_facts'),
  vec_kr_quant: vectorFormat(db, 'vec_facts_kr'),
});

export function putFactVectors(db: Database.Database, id: string, kept: FactVectors): void {
  putVectorBytes(db, 'vec_facts', id, kept.vec, kept.vec_quant);
  putVectorBytes(db, 'vec_facts_kr', id, kept.vec_kr, kept.vec_kr_quant);
}
