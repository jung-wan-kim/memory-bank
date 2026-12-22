import type { ChildProcess } from 'node:child_process';
import { type LastingSession } from './wrapper-core.js';
type Repair = 'install' | 'rebuild';
interface End {
    code: number | null;
    signal: NodeJS.Signals | null;
}
/** What came before: failures in a row, repairs of this version, and whether the client has an answer to its handshake. */
interface Past {
    failures: number;
    repairs: number;
    greeted: boolean;
}
/** A signal a process gets for what it did itself: a native module that does not fit this machine, for one. */
export declare const isCrash: (signal: NodeJS.Signals | null) => boolean;
/**
 * What to do after a server that ended by itself. npm takes minutes in a folder that other sessions use, so it runs only
 * for an install that cannot run. A session that has its handshake is never left: it is told why its calls fail ('stay').
 */
export declare function afterEnd({ code, signal, failures, repairs, greeted }: End & Past): Repair | 'start' | 'stay' | 'leave';
/** What a supervisor does to the world. */
export interface Machine {
    versionOnDisk(): string | null;
    /** Serve from this process, when the code on disk is the code it runs. */
    join(ended: (code: number) => void): {
        stop(): void;
    } | null;
    spawnServer(): ChildProcess;
    npm(what: Repair, why: string): Promise<unknown>;
    exit(code: number): void;
    say(text: string): void;
    /** A child that was given the handshake again and has not answered it by then hangs. */
    replayWithinMs: number;
}
/** Keeps a server behind one session for as long as the session is there. */
export declare class Supervisor {
    private readonly session;
    private readonly machine;
    private version;
    private startedAt;
    /** Null while there is no server: one has ended and the next has not begun. */
    private stopServer;
    private changing;
    private leavingWith;
    private failures;
    private repairs;
    constructor(session: LastingSession, machine: Machine);
    start(): void;
    /** Change to the code of an update, once it is on disk and no call is running. */
    changeToUpdate(): void;
    /** The session is over. */
    leave(code: number): void;
    private startChild;
    private ended;
}
export {};
