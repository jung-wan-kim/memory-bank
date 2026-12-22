/** Whether `time` is less than `ms` ago. One ahead of the clock is not: believing it would keep the work away until then. */
export declare const isWithin: (ms: number, time: number, now: number) => boolean;
/** Holds the moment at which the last whole sync of this index came to its end. */
export declare const lastSyncFile: () => string;
export declare function reasonNotToSync(now?: number): string | null;
/** The files other devices wrote are in sync/: this says which ones are there now. */
export declare function filesInSync(): string;
export declare function noteFilesRead(files: string): void;
/** The same files are read again after a day: what they are compared with changes too. */
export declare function reasonNotToImport(now?: number): string | null;
/** After a run in which a step failed: what stopped it is often gone soon, and when it is not, the probes are read once an hour. */
export declare const PARTIAL_RETRY_MIN = 60;
export declare const maintenanceStamp: () => string;
export declare function maintenanceInterval(): {
    minutes: number;
    warning?: string;
};
export declare function reasonNotToMaintain(now?: number): string | null;
