import type Database from 'better-sqlite3';
/**
 * Copies of the rows a maintenance command is about to delete, each in a plain sqlite file. The copy is written and
 * counted first, and of the exchanges only those go that the file holds as they stand.
 *
 * To restore by hand, ATTACH the file and INSERT INTO main.<table> SELECT * FROM bak.<table>. Vectors are not in it:
 * the re-embed worker makes them from the text.
 */
export declare const newBackupPath: (label: string) => string;
/** A list of ids, however long, as one parameter: its JSON. */
export declare const IN_LIST = "IN (SELECT value FROM json_each(?))";
export interface BackupCopy {
    table: string;
    select: string; /** The parameter of the statement. */
    list?: readonly unknown[];
}
export declare const copiesOfExchanges: (ids: readonly string[]) => BackupCopy[];
export declare function withBackup<T>(db: Database.Database, file: string, work: () => T): T;
/**
 * Copy rows into a new file, or with `append` into one that is there; returns how many of each table. All of them are
 * read from one snapshot and without the write lock: a large copy takes a minute, and the others wait 5 s for the lock.
 */
export declare function writeRowBackup(db: Database.Database, file: string, copies: readonly BackupCopy[], { append }?: {
    append?: boolean | undefined;
}): Record<string, number>;
/** The attached backup holds the row of `e` as it stands. Under the same id there can be another text than when it was copied. */
export declare const HELD = "EXISTS (SELECT 1 FROM bak.exchanges b\n  WHERE b.id = e.id AND b.user_message = e.user_message AND b.assistant_message = e.assistant_message)";
/** What HELD looks rows up by. The unique indexes of older purge backups have no room for a second text under one id. */
export declare const indexBackup: (db: Database.Database) => unknown;
/** Add exchanges to a file that several runs share. A row it holds as it stands is not written again. */
export declare function addToBackup(db: Database.Database, ids: readonly string[], file: string): void;
/** Told after each transaction how many items are done. */
export interface Progress {
    onBatch?: (done: number) => void;
}
/**
 * Delete exchanges that are in a backup, with their tool calls and vectors; returns how many. One that was written
 * again since the copy stays, and so does one whose file `spare` answers true for.
 */
export declare function deleteBackedUp(db: Database.Database, ids: readonly string[], file: string, { spare, onBatch }?: Progress & {
    spare?: (archivePath: string) => boolean;
}): number;
