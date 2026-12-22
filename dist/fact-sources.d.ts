import type Database from 'better-sqlite3';
/** The facts that name one of these exchanges, active or not. */
export declare function factsNaming(db: Database.Database, ids: {
    has(id: unknown): boolean;
    size: number;
}): Array<{
    id: string;
    sources: string;
}>;
/**
 * Make the facts and the fact revisions that name an exchange of `moved` name the one it maps to; returns how many
 * facts changed. They are looked for without the write lock, which takes a read of every fact, and each one is read
 * again when it is written: what another process has changed meanwhile must not go back.
 */
export declare function moveSources(db: Database.Database, moved: ReadonlyMap<unknown, string>): number;
