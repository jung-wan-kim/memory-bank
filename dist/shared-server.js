#!/usr/bin/env node
/**
 * The shared MCP server process (dist/shared-server.js), started by a relay and by nobody else.
 *
 * It takes the name of the socket before it does anything that takes time, so of the servers a burst of sessions starts
 * all but one end at once; and it listens only when everything it needs is loaded, so a relay that is answered has a
 * server that works, and one that is not learns why from the exit code (shared-protocol.ts).
 */
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { requiredNativeAbi } from './node-abi.js';
import { takeLock } from './pid-lock.js';
import { INSTALL_DIR, packageAt } from './proc.js';
import { sharedLockPath, sharedPidPath, sharedServerArg } from './shared-identity.js';
import { sharedMode } from './shared-mode.js';
import { EXIT_CANNOT_RUN, EXIT_INSTALL, EXIT_NAME_TAKEN, EXIT_OTHER_CODE, EXIT_OTHER_NODE, positiveMs } from './shared-protocol.js';
import { messageOf } from './text.js';
// Socket, pid file, database: everything this process makes is its owner's only.
process.umask(0o077);
const log = (line) => console.error(`${new Date().toISOString()} [shared-server ${process.pid}] ${line}`);
function end(code, why) {
    log(why);
    process.exit(code);
}
/** The server this process is, worked out as the relay did, from what is on disk now. */
const whichServer = () => sharedMode({ entryUrl: import.meta.url, env: process.env, cwd: null });
/** Everything the tools need, or the reason why it is not there. `isReplaced`: other code has come to the disk since. */
async function loadServer(isReplaced) {
    module.enableCompileCache?.();
    try {
        for (const name of Object.keys(packageAt(INSTALL_DIR)?.dependencies ?? {}))
            import.meta.resolve(name);
        const [core, tools, inject, { default: Database }] = await Promise.all([
            import('./shared-server-core.js'), import('./server-core.js'), import('./inject-daemon.js'), import('better-sqlite3'),
        ]);
        new Database(':memory:').close(); // the native addon is loaded on first use
        return { ...core, ...tools, ...inject };
    }
    catch (error) {
        let code = requiredNativeAbi(error) === null ? EXIT_INSTALL : EXIT_OTHER_NODE;
        if (isReplaced())
            code = EXIT_OTHER_CODE; // it met half of an update
        end(code, `cannot start: the server modules do not load: ${messageOf(error)}`);
    }
}
async function main() {
    const mode = whichServer();
    if (mode.kind !== 'shared')
        end(EXIT_CANNOT_RUN, `cannot start: no shared server can run here (${mode.reason})`);
    const names = Object.keys(mode.serverEnv).join(', ');
    if (!process.argv.includes(sharedServerArg(mode.identity))) {
        end(EXIT_OTHER_CODE, `cannot start: started as ${process.argv[2]}, but this is ${sharedServerArg(mode.identity)} (environment names: ${names})`);
    }
    const socket = path.basename(mode.socketPath);
    const name = takeLock(sharedPidPath(mode.socketPath));
    if (!name.acquired) {
        if (name.problem)
            end(EXIT_CANNOT_RUN, `cannot start: the index dir cannot be written: ${name.problem}`);
        end(EXIT_NAME_TAKEN, `another server has ${socket} — leaving`);
    }
    process.on('exit', name.release);
    /** Why this process should end once its sessions have left, or null. */
    const staleReason = () => {
        const now = whichServer();
        if (now.kind !== 'shared' || now.identity === mode.identity)
            return null;
        return now.version === mode.version ? 'the compiled code on disk changed' : `the plugin on disk is now ${now.version}`;
    };
    const { startSharedServer, createMemoryBankServer, startInjectDaemon, injectSocketPath } = await loadServer(() => staleReason() !== null);
    const tickMs = positiveMs(process.env.MEMORY_BANK_SHARED_TICK_MS, 45_000);
    const server = await startSharedServer({
        ...mode,
        createServer: createMemoryBankServer,
        // Long enough to close one session and open the next, and no longer: the embedding model takes 0.8 GB.
        idleMs: positiveMs(process.env.MEMORY_BANK_SHARED_IDLE_MS, 10 * 60_000),
        tickMs,
        retireGraceMs: positiveMs(process.env.MEMORY_BANK_SHARED_RETIRE_GRACE_MS, 5_000),
        staleReason,
        releaseName: name.release,
        // The process ends here and not through its listener: closing that would unlink the socket of a successor.
        onStop: (reason) => void daemon.close().finally(() => end(0, `exit: ${reason}`)),
        log,
    }).catch((error) => end(EXIT_CANNOT_RUN, `cannot listen on ${socket}: ${messageOf(error)}`));
    if (!server)
        end(EXIT_NAME_TAKEN, `another process answers on ${socket} — leaving`);
    const daemon = startInjectDaemon(); // the hooks of the sessions use the embedding model of this process
    log(`ready: version ${mode.version}, identity ${mode.identity.slice(0, 8)}, environment names: ${names}`);
    module.flushCompileCache?.();
    process.on('SIGTERM', () => server.close());
    process.on('SIGINT', () => server.close());
    /** A session that finds this server never looks at the start lock, so one whose relay was killed is removed here. */
    const startLock = sharedLockPath(mode.socketPath);
    const clearOrphanLock = () => {
        const lock = fs.existsSync(startLock) && takeLock(startLock);
        if (!lock || !lock.acquired)
            return;
        lock.release();
        log('removed the start lock of a relay that is gone');
    };
    clearOrphanLock();
    setInterval(clearOrphanLock, tickMs).unref();
    // One process answers the prompt hooks of an index dir. Whether it is this one shows nowhere else.
    if (injectSocketPath() === null)
        return;
    let answersHooks = null;
    const noteInjectOwner = () => {
        if (daemon.owning() === answersHooks)
            return;
        answersHooks = daemon.owning();
        log(answersHooks
            ? 'prompt injection: this server answers the hooks of this index dir'
            : "prompt injection: this server does not hold the inject socket of this index dir — when another memory-bank process holds it, the hooks of this server's sessions are answered there, with that process's settings; when no process does, each hook computes on its own");
    };
    setTimeout(noteInjectOwner, Math.min(tickMs, 2_000)).unref();
    setInterval(noteInjectOwner, tickMs).unref();
}
process.on('uncaughtException', (error) => end(1, `uncaught exception: ${error.stack ?? messageOf(error)}`));
process.on('unhandledRejection', (reason) => log(`unhandled rejection: ${reason instanceof Error ? reason.stack : String(reason)}`));
main().catch((error) => end(1, `start failed: ${error instanceof Error ? error.stack : String(error)}`));
