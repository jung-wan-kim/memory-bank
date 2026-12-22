import type Database from 'better-sqlite3';
/**
 * The housekeeping that session starts set off every few hours: the vectors of the facts are brought in step with them,
 * their tables rebuilt without holes, statistics gathered for the planner, and the workers started that have something
 * left to do. Not at every start, for finding out that nothing is left reads gigabytes of a big index.
 */
type Db = Database.Database;
/** Every worker asks its rows by the same condition as here: one that is started has something to do, and one that has is started. */
export declare const PROBES: {
    readonly pendingFact: {
        readonly worker: "scripts/reembed-worker.js";
        readonly isPending: (db: Db) => boolean;
    };
    readonly pendingEx: {
        readonly worker: "scripts/reembed-worker.js";
        readonly isPending: (db: Db) => boolean;
    };
    readonly pendingOnto: {
        readonly worker: "scripts/backfill-ontology-worker.js";
        readonly isPending: (db: Database.Database) => boolean;
    };
    readonly pendingExtract: {
        readonly worker: "scripts/backfill-extract-worker.js";
        readonly isPending: (db: Db) => boolean;
    };
    readonly pendingPassages: {
        readonly worker: "scripts/passage-backfill-worker.js";
        readonly isPending: (db: Database.Database) => boolean;
    };
};
/** Do it when it is due and nobody else is at it. A run that fails as a whole leaves no stamp, so the next start tries again. */
export declare function runMaintenance(): void;
export {};
