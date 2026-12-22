import { messageOf } from './text.js';
/** Another process held the write lock for longer than this one waited. */
export const isLocked = (error) => /database (table )?is locked|SQLITE_BUSY/i.test(messageOf(error));
export const hasTable = (db, name) => db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
export const columnsOf = (db, table) => db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table);
/** Add the columns that are missing (name to definition). Processes that do it at the same moment all succeed. */
export function ensureColumns(db, table, columns) {
    const there = columnsOf(db, table);
    for (const [name, definition] of Object.entries(columns)) {
        if (there.includes(name))
            continue;
        try {
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
        }
        catch (error) {
            if (!columnsOf(db, table).includes(name))
                throw error;
        }
    }
}
/** The LIKE pattern of texts that contain `text` as it is written. The query has to say ESCAPE '\'. */
export const containing = (text) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
