type Log = (line: string) => void;
/**
 * One run of the consolidation worker, whose lock the caller holds. It is started with its output ignored: what is not
 * in its log or in the health record is not seen by anybody. Runs that keep ending stuck at the same place are spaced
 * out by that record instead of starting with every session.
 */
export declare function runConsolidation(log: Log): Promise<void>;
export {};
