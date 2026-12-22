import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAgentSources, getArchiveDir } from './paths.js';
import { takeLock } from './pid-lock.js';
import { appendSyncLog } from './sync-log.js';
import { syncConversations } from './sync.js';
import { ownPackageVersion, syncHolderMustEnd } from './version-guard.js';
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
    console.log(`
Usage: memory-bank sync [--background]

Sync conversations from ~/.claude/projects to archive and index them.

This command:
1. Copies new or updated .jsonl files to conversation archive
2. Generates embeddings for semantic search
3. Updates the search index

Only processes files that are new or have been modified since last sync.
Safe to run multiple times - subsequent runs are fast no-ops.

OPTIONS:
  --background    Run sync in background (for hooks, returns immediately)

EXAMPLES:
  # Sync all new conversations
  memory-bank sync

  # Sync in background (for hooks)
  memory-bank sync --background

  # Use in Claude Code hook
  # In .claude/hooks/session-end:
  memory-bank sync --background
`);
    process.exit(0);
}
const RUN_DIR = path.join(os.homedir(), '.claude', 'run-locks');
const LAST_SYNC = path.join(RUN_DIR, 'memory-bank-sync.last');
const LOCK = path.join(RUN_DIR, 'memory-bank-sync.lock');
const version = ownPackageVersion() ?? '0.0.0';
/** How long after a finished sync the hook starts no other: sessions begin every few minutes on a busy machine. */
function minIntervalMs() {
    const seconds = Number(process.env.MEMORY_BANK_SYNC_MIN_INTERVAL_S?.trim() || 600);
    return (Number.isInteger(seconds) && seconds >= 0 && seconds <= 86_400 ? seconds : 600) * 1000;
}
/** Milliseconds since the last finished sync; Infinity when that is not known (a time ahead of the clock is not believed). */
function lastSyncAgeMs() {
    try {
        const at = Number(fs.readFileSync(LAST_SYNC, 'utf8'));
        return at > 0 && at <= Date.now() ? Date.now() - at : Infinity;
    }
    catch {
        return Infinity;
    }
}
if (args.includes('--background')) {
    const age = lastSyncAgeMs();
    if (age < minIntervalMs()) {
        console.log(`Sync skipped - last sync finished ${Math.round(age / 1000)}s ago (min interval ${minIntervalMs() / 1000}s)`);
        process.exit(0);
    }
    spawn(process.execPath, [process.argv[1], ...args.filter((arg) => arg !== '--background')], {
        detached: true, stdio: 'ignore', windowsHide: true,
    }).unref();
    console.log('Sync started in background...');
    process.exit(0);
}
/** End another sync, if that is what the process still is. False when it is not, or does not end. */
async function endSync(pid) {
    const { stdout } = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    if (!stdout?.includes('sync-cli'))
        return false;
    for (const [signal, waits] of [['SIGTERM', 8], ['SIGKILL', 2]]) {
        try {
            process.kill(pid, signal);
        }
        catch {
            return true;
        }
        for (let i = 0; i < waits; i++) {
            await new Promise((resolve) => setTimeout(resolve, 400));
            try {
                process.kill(pid, 0);
            }
            catch {
                return true;
            }
        }
    }
    return false;
}
/**
 * One sync at a time: every session start asks for one, and detached syncs once piled up to 76. A holder that runs
 * older code, or has hung, is ended - it would keep every newer sync out for as long as it lives.
 */
async function takeSyncLock() {
    const mine = { directory: true, text: JSON.stringify({ pid: process.pid, version, startedAt: Date.now() }) };
    const lock = takeLock(LOCK, mine);
    if (lock.acquired || !lock.holder?.pid)
        return lock;
    const { pid, text, ageMs } = lock.holder;
    const why = syncHolderMustEnd(text, ageMs, version);
    if (!why)
        return lock;
    console.log(`Preempting sync lock holder pid=${pid} (${why})`);
    if (await endSync(pid))
        return takeLock(LOCK, mine);
    console.error(`Failed to terminate lock holder pid=${pid} - skip`);
    return lock;
}
const lock = await takeSyncLock();
if (!lock.acquired) {
    if (!lock.problem) {
        console.log('Sync already running - skip (singleton lock)');
        process.exit(0);
    }
    // Not running is right, saying "already running" would not be: the hook ignores the output, so the log has the only trace.
    const error = `cannot take the sync lock at ${LOCK}: ${lock.problem}`;
    console.error(`Sync not started - ${error}`);
    appendSyncLog({ action: 'failed', version, duration_ms: 0, error });
    process.exit(1);
}
const started = Date.now();
const elapsed = () => ({ version, duration_ms: Date.now() - started });
// 'exit' does not come when a signal ends the process, so the signals go through process.exit.
process.on('exit', lock.release);
for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
        appendSyncLog({ action: 'terminated', ...elapsed(), signal });
        process.exit(143);
    });
}
try {
    console.log('Syncing conversations...');
    const sources = getAgentSources();
    const archive = getArchiveDir();
    for (const { sourceDir, name } of sources)
        console.log(`Source: ${sourceDir} (${name})`);
    console.log(`Destination: ${archive}\n`);
    // Only a finished run keeps the next one away: one that fails or is stopped must be tried again.
    fs.rmSync(LAST_SYNC, { force: true });
    const total = { copied: 0, skipped: 0, indexed: 0, summarized: 0, errors: [] };
    for (const { sourceDir, name } of sources) {
        const { errors, ...counts } = await syncConversations(sourceDir, archive, { codingAgent: name });
        for (const [key, n] of Object.entries(counts))
            total[key] += n;
        total.errors.push(...errors);
    }
    const failed = total.errors.length > 0;
    appendSyncLog({ action: failed ? 'failed' : 'ran', ...elapsed(), ...total });
    if (failed)
        console.error(`Sync incomplete — ${total.errors.length} error(s)`);
    else
        console.log('\n✅ Sync complete!');
    console.log(`  Copied: ${total.copied}\n  Skipped: ${total.skipped}\n  Indexed: ${total.indexed}\n  Summarized: ${total.summarized}`);
    for (const { file, error } of total.errors)
        console.error(`  ${file}: ${error}`);
    if (failed)
        process.exitCode = 1;
    else
        fs.writeFileSync(LAST_SYNC, String(Date.now()));
}
catch (error) {
    appendSyncLog({ action: 'failed', ...elapsed(), error: error instanceof Error ? error.message : String(error) });
    console.error('Error syncing:', error);
    process.exitCode = 1;
}
