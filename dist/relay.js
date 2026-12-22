import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compatibleNodeFor } from './node-abi.js';
import { takeLock } from './pid-lock.js';
import { privateDir } from './paths.js';
import { commandLineOf, INSTALL_DIR, isRunning } from './proc.js';
import { sharedLockPath, sharedPidPath, sharedServerArg, spawnEnvFor } from './shared-identity.js';
import { sharedMode } from './shared-mode.js';
import { CONTROL_PREFIX, EXIT_CANNOT_RUN, EXIT_INSTALL, EXIT_NAME_TAKEN, EXIT_OTHER_CODE, EXIT_OTHER_NODE, positiveMs } from './shared-protocol.js';
import { isCrash } from './supervisor.js';
import { messageOf } from './text.js';
import { probeSocket } from './unix-socket.js';
import { onLines } from './wrapper-core.js';
/** Times after which something is not slow but stuck. A hello takes milliseconds, a server is up in one or two seconds. */
export const relayTimes = (env) => ({
    /** A relay younger than this that gets no server gives up. An older one goes on trying, unless npm or other code can help. */
    youngMs: positiveMs(env.MEMORY_BANK_RELAY_YOUNG_MS, 8_000),
    helloMs: positiveMs(env.MEMORY_BANK_RELAY_HELLO_MS, 10_000),
    startWaitMs: positiveMs(env.MEMORY_BANK_RELAY_START_WAIT_MS, 30_000),
    /** A server that owes an answer and says nothing for this long is pinged, and ended when it is silent for as long again. */
    pingAfterMs: positiveMs(env.MEMORY_BANK_RELAY_PING_AFTER_MS, 30_000),
    /** A connection that ends sooner counts as a server that ended right after it started. */
    stableMs: positiveMs(env.MEMORY_BANK_RELAY_STABLE_MS, 10_000),
});
/** By then a relay has a server or says why not: twice the wait for a server, and the longest last step (see connect). */
export const answersWithinMs = (t) => 3 * t.startWaitMs + t.helloMs + 10_000;
const giveUp = (why, code = EXIT_CANNOT_RUN) => ({ why, code });
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const say = (text) => console.error(`[memory-bank relay] ${text}`);
const LOG_MAX_BYTES = 1024 * 1024;
/**
 * Passes the lines of a session to the shared server and back. It has no database and no model. It finds the server of
 * its own code, starts it when there is none, and finds the next one when that is gone; it never becomes a server.
 */
export class Relay {
    mode;
    hello;
    session;
    ended;
    t = relayTimes(process.env);
    began = Date.now();
    log;
    debug = process.env.MEMORY_BANK_RELAY_DEBUG === '1' ? say : () => { };
    node = process.execPath;
    socket = null;
    stopped = false;
    constructor(mode, hello, session, 
    /** This relay is done: with one of the codes of shared-protocol.ts. */
    ended) {
        this.mode = mode;
        this.hello = hello;
        this.session = session;
        this.ended = ended;
        this.log = path.join(mode.indexDir, 'logs', 'shared-server.log');
        this.run().catch((error) => {
            say(`stopped: ${messageOf(error)}`);
            this.stop();
            ended(1);
        });
    }
    stop() {
        this.stopped = true;
        this.socket?.destroy();
    }
    async run() {
        let failures = 0;
        let quickDeaths = 0;
        while (!this.stopped) {
            const link = await this.connect().catch((error) => giveUp(messageOf(error)));
            if (this.stopped)
                return;
            if ('why' in link) {
                if (link.code !== EXIT_CANNOT_RUN || Date.now() - this.began < this.t.youngMs) {
                    say(`cannot start the shared server: ${link.why}. Log: ${this.log}. This session has no memory-bank tools until it starts; `
                        + 'set MEMORY_BANK_SHARED_SERVER=0 to run a server per session instead.');
                    return this.ended(link.code);
                }
                await this.rest(link.why, ++failures);
            }
            else {
                failures = 0;
                const connectedAt = Date.now();
                await this.serve(link);
                if (this.stopped)
                    return;
                const quick = this.session.replaying || Date.now() - connectedAt < this.t.stableMs;
                this.session.lost();
                quickDeaths = quick ? quickDeaths + 1 : 0;
                if (quickDeaths >= 2) {
                    await this.rest('the shared server keeps ending right after it starts', quickDeaths);
                }
                else
                    say('the shared server went away — reconnecting');
            }
            if (this.codeChanged())
                return this.ended(EXIT_OTHER_CODE);
        }
    }
    /** A relay talks to the server of its own code only. When other code is on disk, whoever started this one starts that. */
    codeChanged() {
        const now = sharedMode({ entryUrl: pathToFileURL(this.mode.serverEntry).href, env: process.env, cwd: this.hello.cwd });
        return now.kind === 'shared' && now.identity !== this.mode.identity;
    }
    rest(why, times) {
        say(`no shared server (${why}) — calls are answered with an error until one starts. Log: ${this.log}`);
        return this.session.rest(`${why}; log: ${this.log}`, times);
    }
    async connect() {
        let silent = 0;
        let hungUp = 0;
        let wereEnded = 0;
        const until = Date.now() + 2 * this.t.startWaitMs;
        for (let pause = 100; Date.now() <= until;) {
            const greeting = await this.greet();
            if (typeof greeting === 'object' || this.stopped)
                return greeting;
            if (greeting === 'silent') {
                if (++silent > 2 || !(await this.endServer(this.pidOnFile())))
                    return giveUp('a process holds the socket but does not answer');
                continue;
            }
            if (greeting === 'hung up' && ++hungUp > 5)
                return giveUp('something answers on the socket but this session cannot connect to it');
            const outcome = await this.startServer();
            if (typeof outcome === 'object' && (!outcome.wasEnded || ++wereEnded > 2))
                return outcome;
            if (outcome === 'answers')
                continue;
            await sleep(pause);
            pause = Math.min(1_000, pause * 1.5);
        }
        return giveUp('no server came up on the socket');
    }
    /** Connect and say which session this is. Nothing of the client's goes out before the server took that. */
    greet() {
        return new Promise((resolve) => {
            const socket = net.connect(this.mode.socketPath);
            this.socket = socket;
            let accepted = false;
            const closed = new Promise((done) => { socket.once('close', () => done()); });
            const settle = (greeting) => {
                clearTimeout(timer);
                resolve(greeting);
                if (!accepted)
                    socket.destroy();
            };
            const timer = setTimeout(() => settle('silent'), this.t.helloMs);
            socket.on('error', () => settle('nobody'));
            socket.on('close', () => settle('hung up'));
            socket.once('connect', () => {
                const { identity, version } = this.mode;
                const hello = { mb_relay: 1, identity, version, pid: process.pid, ...this.hello };
                socket.write(`${JSON.stringify(hello)}\n`);
            });
            onLines(socket, (line) => {
                if (socket.destroyed)
                    return;
                if (accepted)
                    return this.fromServer(socket, line);
                const pid = this.pidIn(line);
                if (typeof pid === 'object')
                    return settle(pid);
                accepted = true;
                this.debug(`connected to shared server ${pid}${this.session.greeted ? ' — replaying the handshake' : ''}`);
                this.session.connected((next) => { socket.write(`${next}\n`); });
                settle({ socket, pid, closed });
            });
        });
    }
    /** The pid of the server that took the hello, or why there is no point in asking again. */
    pidIn(line) {
        let reply = null;
        try {
            reply = JSON.parse(line);
        }
        catch { /* not a reply */ }
        if (reply?.mb_relay === 1 && reply.ok === false)
            return giveUp(`the shared server refused this session (${reply.error})`);
        const { ok, version, pid = 0 } = reply ?? {};
        if (reply?.mb_relay === 1 && ok === true && version === this.mode.version && Number.isSafeInteger(pid) && pid >= 1)
            return pid;
        return giveUp('a process that is not a memory-bank shared server answers on the socket');
    }
    fromServer(socket, line) {
        if (line.startsWith(CONTROL_PREFIX))
            this.session.heard();
        else if (!this.session.fromServer(line))
            socket.destroy();
    }
    /** Until the connection ends. A server that hangs still holds it: only its silence shows. */
    async serve({ socket, pid, closed }) {
        const connectedAt = Date.now();
        let pingedAt = null;
        const watch = setInterval(() => {
            const now = Date.now();
            const silentMs = this.session.silentFor(now);
            if (this.session.replaying) {
                if (now - connectedAt >= this.t.helloMs)
                    socket.destroy(); // only this connection: the server has other sessions
            }
            else if (silentMs < this.t.pingAfterMs)
                pingedAt = null;
            else if (pingedAt === null) {
                pingedAt = now;
                socket.write(`${CONTROL_PREFIX}1,"ping":${now}}\n`);
                this.debug(`ping — no answer for ${silentMs}ms`);
            }
            else if (now - pingedAt >= this.t.pingAfterMs) {
                clearInterval(watch);
                void this.endServer(pid).then(() => socket.destroy());
            }
        }, Math.max(250, Math.min(5_000, this.t.pingAfterMs / 4)));
        await closed;
        clearInterval(watch);
    }
    pidOnFile() {
        try {
            return Number(fs.readFileSync(sharedPidPath(this.mode.socketPath), 'utf8'));
        }
        catch {
            return 0;
        }
    }
    /** End a server that does not answer. False when that pid is not this server: it may have been given to anything. */
    async endServer(pid) {
        const command = pid > 1 ? commandLineOf(pid) : '';
        if (!command.includes('shared-server.js') || !command.includes(sharedServerArg(this.mode.identity)))
            return false;
        say(`shared server ${pid} does not answer — ending it`);
        for (const [signal, patienceMs] of [['SIGTERM', 2_000], ['SIGKILL', 1_000]]) {
            try {
                process.kill(pid, signal);
            }
            catch {
                return true;
            }
            for (const until = Date.now() + patienceMs; Date.now() < until && isRunning(pid);)
                await sleep(50);
        }
        return true;
    }
    /** Start a server, unless another relay is at it, and wait until it answers. */
    async startServer() {
        const { socketPath } = this.mode;
        const lock = takeLock(sharedLockPath(socketPath));
        if (!lock.acquired) {
            if (lock.problem)
                return giveUp(`the index dir cannot be written: ${lock.problem}`);
            // The lock only saves servers that would find the name taken: one held longer than any start takes is not waited for.
            if ((lock.holder?.ageMs ?? 0) < this.t.startWaitMs + 15_000)
                return 'later';
        }
        try {
            if ((await probeSocket(socketPath)) === 'alive')
                return 'answers';
            const server = this.spawnServer();
            const ended = new Promise((resolve) => {
                server.once('error', (error) => resolve(giveUp(`the server process cannot be started: ${error.message}`)));
                server.once('exit', (code, signal) => resolve(this.whyEnded(code, signal)));
            });
            const startedAt = Date.now();
            for (let waited = 0; waited < this.t.startWaitMs; waited = Date.now() - startedAt) {
                const outcome = await Promise.race([ended, sleep(20 + waited / 20)]);
                if (outcome !== undefined)
                    return outcome;
                if ((await probeSocket(socketPath)) === 'alive')
                    return 'answers';
            }
            server.kill('SIGKILL');
            return giveUp(`the server did not answer within ${this.t.startWaitMs}ms of being started`);
        }
        finally {
            if (lock.acquired)
                lock.release();
        }
    }
    whyEnded(code, signal) {
        if (code === EXIT_NAME_TAKEN)
            return 'later';
        if (code === EXIT_OTHER_NODE) {
            const node = compatibleNodeFor(INSTALL_DIR, 'memory-bank relay');
            if (node === null || node === this.node)
                return giveUp('no installed node can load better-sqlite3', EXIT_INSTALL);
            this.node = node;
            return 'later';
        }
        const why = `the server exited during start-up (${signal ?? `code ${code}`})`;
        if (code === EXIT_INSTALL || code === EXIT_OTHER_CODE)
            return giveUp(why, code);
        if (isCrash(signal))
            return giveUp(why, EXIT_INSTALL);
        return { why, code: EXIT_CANNOT_RUN, wasEnded: signal !== null || code === 0 };
    }
    /** Detached, in the index dir and with the settings of a server only: nothing of it belongs to this session. */
    spawnServer() {
        const { indexDir, serverEntry, identity, serverEnv } = this.mode;
        privateDir(path.dirname(this.log));
        if ((fs.statSync(this.log, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES)
            fs.renameSync(this.log, `${this.log}.old`);
        const log = fs.openSync(this.log, 'a', 0o600);
        try {
            const server = spawn(this.node, [serverEntry, sharedServerArg(identity)], {
                cwd: indexDir, detached: true, stdio: ['ignore', log, log], env: spawnEnvFor(process.env, serverEnv),
            });
            server.unref();
            return server;
        }
        finally {
            fs.closeSync(log);
        }
    }
}
