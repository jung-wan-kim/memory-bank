import type Database from 'better-sqlite3';
/** Another process held the write lock for longer than this one waited. */
export declare const isLocked: (error: unknown) => boolean;
export declare const hasTable: (db: Database.Database, name: string) => boolean;
export declare const columnsOf: (db: Database.Database, table: string) => string[];
/** Add the columns that are missing (name to definition). Processes that do it at the same moment all succeed. */
export declare function ensureColumns(db: Database.Database, table: string, columns: Record<string, string>): void;
/** The LIKE pattern of texts that contain `text` as it is written. The query has to say ESCAPE '\'. */
export declare const containing: (text: string) => string;
