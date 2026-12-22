import type Database from 'better-sqlite3';
import { messageOf } from './text.js';

/** Another process held the write lock for longer than this one waited. */
export const isLocked = (error: unknown): boolean => /database (table )?is locked|SQLITE_BUSY/i.test(messageOf(error));

export const hasTable = (db: Database.Database, name: string): boolean =>
  db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;

export const columnsOf = (db: Database.Database, table: string): string[] =>
  db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table) as string[];

/** Add the columns that are missing (name to definition). Processes that do it at the same moment all succeed. */
export function ensureColumns(db: Database.Database, table: string, columns: Record<string, string>): void {
  const there = columnsOf(db, table);
  for (const [name, definition] of Object.entries(columns)) {
    if (there.includes(name)) continue;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    } catch (error) {
      if (!columnsOf(db, table).includes(name)) throw error;
    }
  }
}

/** The LIKE pattern of texts that contain `text` as it is written. The query has to say ESCAPE '\'. */
export const containing = (text: string): string => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
