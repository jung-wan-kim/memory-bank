/** Code before this version takes the scale 127 for granted: at another one it finds nothing near, and writes what nobody else can read. */
export declare const VEC_SCALE_MIN_VERSION = "1.7.7";
/** Whether a process runs code that goes by the recorded scale. What cannot be told is taken for old. */
export declare function judgeProcess(pid: number, command: string): {
    ok: boolean;
    reason: string;
};
/** How many processes and installs keep the scale from being changed, and a line on every one that was looked at. */
export declare function findOldCode(dbPath: string): {
    processes: number;
    installs: number;
    lines: string[];
};
