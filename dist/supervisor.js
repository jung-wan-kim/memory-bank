import { EXIT_CANNOT_RUN, EXIT_INSTALL } from './shared-protocol.js';
import { messageOf } from './text.js';
import { onLines } from './wrapper-core.js';
const REPAIRS = ['install', 'rebuild'];
const MAX_FAILURES = 5; // configurable-ok
/** A server that ran for this long was not a failed start. */
const STABLE_MS = 10_000; // configurable-ok
const KILL_AFTER_MS = 3_000; // configurable-ok
const LEAVE_WITHIN_MS = 5_000; // configurable-ok
/** A signal a process gets for what it did itself: a native module that does not fit this machine, for one. */
export const isCrash = (signal) => signal !== null && ['SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGABRT', 'SIGTRAP', 'SIGFPE'].includes(signal);
/**
 * What to do after a server that ended by itself. npm takes minutes in a folder that other sessions use, so it runs only
 * for an install that cannot run. A session that has its handshake is never left: it is told why its calls fail ('stay').
 */
export function afterEnd({ code, signal, failures, repairs, greeted }) {
    const broken = code === EXIT_INSTALL || isCrash(signal);
    if (broken && repairs < REPAIRS.length)
        return REPAIRS[repairs];
    if (broken || code === EXIT_CANNOT_RUN || failures > MAX_FAILURES)
        return greeted ? 'stay' : 'leave';
    return 'start';
}
/** Keeps a server behind one session for as long as the session is there. */
export class Supervisor {
    session;
    machine;
    version = null;
    startedAt = 0;
    /** Null while there is no server: one has ended and the next has not begun. */
    stopServer = null;
    changing = false;
    leavingWith = null;
    failures = 0;
    repairs = 0;
    constructor(session, machine) {
        this.session = session;
        this.machine = machine;
    }
    start() {
        const version = this.machine.versionOnDisk();
        if (version !== this.version)
            this.repairs = 0;
        this.version = version;
        this.startedAt = Date.now();
        try {
            const relay = this.machine.join((code) => void this.ended({ code, signal: null }));
            this.stopServer = relay ? () => { relay.stop(); void this.ended({ code: 0, signal: null }); } : this.startChild();
        }
        catch (error) { // the machine has no process or file handle left, for one: it may have one soon
            this.machine.say(`the server cannot be started: ${messageOf(error)}`);
            void this.ended({ code: 1, signal: null });
        }
    }
    /** Change to the code of an update, once it is on disk and no call is running. */
    changeToUpdate() {
        const version = this.machine.versionOnDisk();
        if (version === null || version === this.version || !this.stopServer || !this.session.idle())
            return;
        this.changing = true;
        this.session.lost();
        this.stopServer();
    }
    /** The session is over. */
    leave(code) {
        if (this.leavingWith !== null)
            return;
        this.leavingWith = code;
        setTimeout(() => this.machine.exit(code), LEAVE_WITHIN_MS);
        if (this.stopServer)
            this.stopServer();
        else
            this.machine.exit(code);
    }
    startChild() {
        const child = this.machine.spawnServer();
        child.on('error', (error) => this.machine.say(`the server cannot be started: ${error.message}`)); // 'close' follows
        const { stdin, stdout } = child;
        if (!stdin || !stdout)
            throw new Error('no pipes');
        const kill = () => { child.kill('SIGKILL'); };
        stdin.on('error', () => { });
        // 'close' comes when everything it wrote has been read. Another process that has its output open must not delay it.
        child.on('exit', () => { setTimeout(() => stdout.destroy(), 1_000).unref(); });
        child.on('close', (code, signal) => {
            clearTimeout(hangs);
            void this.ended({ code, signal });
        });
        onLines(stdout, (line) => {
            if (!this.session.fromServer(line))
                this.session.goOn(); // it says itself, call by call, what is wrong
        });
        this.session.connected((line) => { stdin.write(`${line}\n`); });
        const hangs = setTimeout(() => {
            if (!this.session.replaying)
                return;
            this.machine.say('replay handshake timed out — killing hung server');
            kill();
        }, this.machine.replayWithinMs);
        return () => {
            child.kill('SIGTERM');
            setTimeout(kill, KILL_AFTER_MS).unref();
        };
    }
    async ended(end) {
        this.stopServer = null;
        this.session.lost();
        if (this.leavingWith !== null)
            return this.machine.exit(this.leavingWith);
        if (this.changing) {
            this.changing = false;
            this.machine.say(`live-swapping server ${this.version} -> ${this.machine.versionOnDisk()} (no session restart)`);
            return this.start();
        }
        const ran = Date.now() - this.startedAt;
        if (ran >= STABLE_MS)
            this.failures = 0;
        this.failures++;
        const next = afterEnd({ ...end, failures: this.failures, repairs: this.repairs, greeted: this.session.greeted });
        const how = `code=${end.code} signal=${end.signal}`;
        const why = `the server ended ${ran}ms after its start, ${how}`;
        if (next === 'leave') {
            this.session.unavailable(why);
            return this.leave(end.code || 1);
        }
        if (next === 'install' || next === 'rebuild') {
            this.repairs++;
            this.machine.say(`server died ${ran}ms after spawn (${how}) — rescue attempt`);
            if (this.session.greeted)
                this.session.unavailable(`${why}; npm ${next} is to repair that`);
            await this.machine.npm(next, 'startup crash rescue');
        }
        else {
            this.machine.say(`server crashed (${how}) — respawning with handshake replay`);
            if (next === 'stay') {
                process.env.MEMORY_BANK_RELAY_YOUNG_MS = '1'; // the next relay says itself, call by call, what is wrong
                await this.session.rest(why, this.failures);
            }
            else if (this.failures > 1)
                await new Promise((resolve) => { setTimeout(resolve, 250 * 2 ** this.failures); });
        }
        if (this.leavingWith === null)
            this.start();
    }
}
