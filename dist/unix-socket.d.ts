/** Which file it is, to see later whether it still is. Null when there is none or it is not a socket. */
export declare function socketIdentity(p: string): {
    id: string;
    mtimeMs: number;
} | null;
/** Whether the name is taken, by a link to nowhere too. */
export declare const nameExists: (p: string) => boolean;
export type Listener = 'alive' | 'dead' | 'absent' | 'unknown';
/** 'dead': a file nobody listens on, as far as one look can tell. 'unknown': no answer, or an error that says nothing. */
export declare function probeSocket(p: string): Promise<Listener>;
/**
 * Remove a socket file nobody listens on: not a new one, refused twice with a pause between, and still the same file. Who
 * calls this holds the lock beside it (`<socket>.lock`), so nobody binds the name anew between the last look and the removal.
 */
export declare function removeIfDead(p: string, minAgeMs: number): Promise<boolean>;
