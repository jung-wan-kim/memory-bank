import fs from 'node:fs';
import net from 'node:net';
import { validSessionCwd, validSessionLocale } from './session-context.js';
import { validChildEnv, validChildEnvMissing } from './shared-identity.js';
import { CONTROL_PREFIX } from './shared-protocol.js';
import { SocketTransport } from './socket-transport.js';
import { nameExists, probeSocket, socketIdentity } from './unix-socket.js';
import { onLines } from './wrapper-core.js';
/**
 * One server for every session with the same identity. A connection says which session it is in its first line and gets
 * an MCP server of its own, made for that session. The caller has the lock on the socket's name for as long as this
 * server has the name, so a file nobody listens on is always a dead server's.
 */
/** Check the first line of a connection. Everything it is to say has to be there: a server has no setting to lend. */
export function readHello(line, own) {
    let h = null;
    try {
        h = JSON.parse(line);
    }
    catch { /* not a hello */ }
    if (h?.mb_relay !== 1 || typeof h.identity !== 'string' || typeof h.version !== 'string')
        return { error: 'bad-hello' };
    if (h.identity !== own.identity || h.version !== own.version)
        return { error: 'identity-mismatch' };
    if (h.cwd !== null && !validSessionCwd(h.cwd))
        return { error: 'bad-cwd' };
    if (!validChildEnv(h.env))
        return { error: 'bad-env' };
    if (!validChildEnvMissing(h.envMissing, h.env))
        return { error: 'bad-env' };
    if (h.locale !== null && !validSessionLocale(h.locale))
        return { error: 'bad-env' };
    return { ctx: { cwd: h.cwd, childEnv: h.env, childEnvMissing: h.envMissing, locale: h.locale ?? undefined } };
}
/** A line of a session may be this long: a longer one ends its connection, not the memory of all sessions. */
const MAX_LINE_CHARS = 16 * 1024 * 1024; // configurable-ok
/** How soon a server sees that its socket file is gone, and gives the name to a new one. */
const NAME_CHECK_MS = 5_000; // configurable-ok
/** Listen on the name. False when somebody who has no lock on it answers there. */
async function listen(listener, socketPath) {
    if (nameExists(socketPath) && !socketIdentity(socketPath))
        throw new Error('something that is not a socket has the name of the socket');
    const before = await probeSocket(socketPath);
    if (before === 'alive')
        return false;
    if (before === 'dead')
        fs.unlinkSync(socketPath);
    await new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(socketPath, () => { listener.off('error', reject); resolve(); });
    });
    return true;
}
/** Serve on the socket until nobody needs it. Null when another process answers there; throws when it cannot listen. */
export async function startSharedServer(o) {
    /** Every connection, and those that said which session they are. */
    const connections = new Set();
    const sessions = new Map();
    let retiring = null;
    let stopped = null;
    let ending;
    const listener = net.createServer((socket) => {
        connections.add(socket);
        const answer = (reply) => { socket.write(`${JSON.stringify(reply)}\n`); };
        const helloTimer = setTimeout(() => socket.destroy(), o.helloTimeoutMs ?? 10_000);
        let receive = (line) => {
            clearTimeout(helloTimer);
            const hello = readHello(line, o);
            if ('error' in hello) {
                receive = () => { }; // whatever else it says reaches no tool
                answer({ mb_relay: 1, ok: false, error: hello.error });
                socket.destroySoon();
                return;
            }
            const transport = new SocketTransport(socket);
            const server = o.createServer(hello.ctx);
            sessions.set(socket, server);
            armEnd();
            answer({ mb_relay: 1, ok: true, pid: process.pid, version: o.version });
            void server.connect(transport);
            receive = (next) => {
                if (!next.startsWith(CONTROL_PREFIX))
                    return transport.receive(next);
                const ping = /"ping":(\d+)/.exec(next);
                if (ping)
                    socket.write(`{"mb_relay":1,"pong":${ping[1]}}\n`);
            };
        };
        onLines(socket, (line) => receive(line), MAX_LINE_CHARS);
        socket.on('error', () => { });
        socket.on('close', () => {
            clearTimeout(helloTimer);
            connections.delete(socket);
            void sessions.get(socket)?.close();
            if (sessions.delete(socket))
                armEnd();
            endWhenEmpty();
        });
    });
    listener.on('error', (error) => o.log(`a connection could not be taken: ${error.message}`));
    if (!(await listen(listener, o.socketPath)))
        return null;
    const own = socketIdentity(o.socketPath);
    const hasName = () => own !== null && socketIdentity(o.socketPath)?.id === own.id;
    const stop = (reason) => {
        if (stopped !== null)
            return;
        stopped = reason;
        // Closing unlinks the socket by name. A server that lost its name must not do that to its successor.
        if (hasName())
            listener.close();
        else
            listener.unref();
        o.releaseName();
        endWhenEmpty();
    };
    /** A session that connected just before the end is served too. */
    const endWhenEmpty = () => {
        if (stopped === null || connections.size > 0)
            return;
        checks.forEach(clearInterval);
        o.onStop(stopped);
    };
    const armEnd = () => {
        clearTimeout(ending);
        if (stopped !== null || sessions.size > 0)
            return;
        const reason = retiring === null ? 'idle' : `retired (${retiring})`;
        ending = setTimeout(() => stop(reason), retiring === null ? o.idleMs : o.retireGraceMs);
    };
    const retireIf = (why) => {
        if (why === null || retiring !== null || stopped !== null)
            return;
        retiring = why;
        o.log(`retiring: ${why} — ${sessions.size} session(s) still connected`);
        armEnd();
    };
    const checks = [
        setInterval(() => {
            if (hasName())
                return;
            retireIf('socket name lost');
            o.releaseName();
        }, Math.min(o.tickMs, NAME_CHECK_MS)),
        setInterval(() => retireIf(o.staleReason()), o.tickMs),
    ];
    armEnd();
    return {
        close() {
            stop('closed');
            for (const socket of connections)
                socket.destroy();
        },
    };
}
