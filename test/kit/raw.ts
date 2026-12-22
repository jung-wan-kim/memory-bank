/** Rows as they are in the tables, past every rule of the code: what older versions and other processes have left. */
import * as fc from 'fast-check';
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import { initDatabase } from '../../src/db.js';
import { emptyDb, machine, type Machine } from './world.js';

export type Row = Record<string, unknown>;
/** The first value, and now and then another one: for what is an exception among the rows of a database. */
export const mostly = <T>(usual: T, ...others: T[]): fc.Arbitrary<T> =>
  fc.oneof({ weight: 4, arbitrary: fc.constant(usual) }, { weight: 1, arbitrary: fc.constantFrom(...others) });

/** A computer nobody has used yet, and its database, which other processes can open too. */
export function onDisk(): { m: Machine; db: Database.Database } {
  const m = machine();
  fs.mkdirSync(m.index, { recursive: true });
  fs.writeFileSync(m.dbFile, emptyDb().serialize());
  return { m, db: initDatabase() };
}

/** Put a row in, unless one with its id is there. */
export const insertRaw = (db: Database.Database, table: string, row: Row): unknown =>
  db.prepare(`INSERT OR IGNORE INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
export const change = (db: Database.Database, table: string, id: string, values: Row): number =>
  db.prepare(`UPDATE ${table} SET ${Object.keys(values).map((column) => `${column} = ?`)} WHERE id = ?`).run(...Object.values(values), id).changes;
/** The first value of the first row, and of every row. */
export const get = (db: Database.Database, sql: string, ...params: unknown[]): unknown => db.prepare(sql).pluck().get(...params);
export const list = (db: Database.Database, sql: string, ...params: unknown[]): unknown[] => db.prepare(sql).pluck().all(...params);

export function addRow(db: Database.Database, row: Row & { id: string }): string {
  insertRaw(db, 'exchanges', {
    project: '-p', timestamp: 't', user_message: 'q', assistant_message: 'a', archive_path: '/f', line_start: 1, line_end: 2, last_indexed: 1, ...row,
  });
  return row.id;
}
/** A revision that gave a fact this sentence, drawn from an exchange. */
export function addRevision(db: Database.Database, factId: string, sentence: string, source: string | null = null): string {
  const id = `${factId} ${source ?? get(db, 'SELECT count(*) FROM fact_revisions')}`;
  insertRaw(db, 'fact_revisions', { id, fact_id: factId, previous_fact: 'before', new_fact: sentence, source_exchange_id: source, created_at: 't' });
  return id;
}
