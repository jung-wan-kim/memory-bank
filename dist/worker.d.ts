import type Database from 'better-sqlite3';
/** Lines of a detached program: in `<index dir>/<name>.log`, and on stdout for someone who runs it by hand. */
export declare function workerLog(name: string): (line: string) => void;
/** A lock that is given back however the process ends. */
export declare function lockUntilExit(file: string): {
    taken: boolean;
    problem?: string;
};
/**
 * Keep everything that rewrites vectors in bulk away while the format of a vector table changes: another migration,
 * and the re-embedding worker, whose lock is held for as long. Returns how to give the locks back.
 */
export declare function lockVectorTables(): () => void;
/**
 * Run a detached worker with the database open: one at a time, under `<index dir>/<name>.lock`. Its parent is gone
 * and its output goes nowhere, so a failure is a line in its log and not an exit code.
 */
export declare function runWorker(name: string, work: (db: Database.Database, log: (line: string) => void) => Promise<void>): Promise<void>;
