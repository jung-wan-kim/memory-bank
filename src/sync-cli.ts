import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { appendJsonLog } from './files.js';
import { getAgentSources, getArchiveDir, getIndexDir } from './paths.js';
import { takeLock, type LockResult } from './pid-lock.js';
import { commandLineOf, isRunning, ownVersion } from './proc.js';
import type { SyncResult } from './sync.js';
import { messageOf } from './text.js';
import { syncHolderMustEnd } from './version-guard.js';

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

const started = Date.now();
const version = ownVersion() ?? '0.0.0';
/** One for the home folder, whichever index is meant: it is the processor that two of them would share. */
const LOCK = path.join(os.homedir(), '.claude', 'run-locks', 'memory-bank-sync.lock');
/** When the last sync of this index came to its end. */
const LAST_SYNC = path.join(getIndexDir(), 'sync.last');

/** How long after a finished sync the hook starts no other: sessions begin every few minutes on a busy machine. */
function minIntervalMs(): number {
  const seconds = Number(process.env.MEMORY_BANK_SYNC_MIN_INTERVAL_S?.trim() || 600);
  return (Number.isInteger(seconds) && seconds >= 0 && seconds <= 86_400 ? seconds : 600) * 1000;
}

/** Infinity when that is not known; a time ahead of the clock is not believed. */
function lastSyncAgeMs(): number {
  try {
    const at = Number(fs.readFileSync(LAST_SYNC, 'utf8'));
    return at > 0 && at <= started ? started - at : Infinity;
  } catch {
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

const ERROR_SAMPLES = 20; // configurable-ok

/** A line in logs/sync.jsonl. The hook ignores what this program prints, so it is the only trace of what went wrong. */
function log(action: 'ran' | 'failed' | 'terminated', { errors, ...rest }: Partial<SyncResult> & { error?: string; signal?: string }): void {
  const errorFields = errors && { errors: errors.length, ...(errors.length > 0 && { error_samples: errors.slice(0, ERROR_SAMPLES) }) };
  try {
    appendJsonLog('sync', { pid: process.pid, action, version, duration_ms: Date.now() - started, ...rest, ...errorFields });
  } catch (error) {
    console.error('sync: cannot write the sync log:', messageOf(error));
  }
}

/** End another sync, if that is what the process still is. False when it is not, or does not end. */
async function endSync(pid: number): Promise<boolean> {
  if (!commandLineOf(pid).includes('sync-cli')) return false;
  for (const [signal, looks] of [['SIGTERM', 8], ['SIGKILL', 2]] as const) {
    try { process.kill(pid, signal); } catch { return true; }
    for (let i = 0; i < looks; i++) {
      await sleep(400);
      if (!isRunning(pid)) return true;
    }
  }
  return false;
}

/**
 * One sync at a time: every session start asks for one, and detached syncs once piled up to 76. A holder that runs
 * older code, or has hung, is ended - it would keep every newer sync out for as long as it lives.
 */
async function takeSyncLock(): Promise<LockResult> {
  const mine = { directory: true, text: JSON.stringify({ pid: process.pid, version, startedAt: Date.now() }) };
  const lock = takeLock(LOCK, mine);
  if (lock.acquired || !lock.holder?.pid) return lock;
  const { pid, text, ageMs } = lock.holder;
  const why = syncHolderMustEnd(text, ageMs, version);
  if (!why) return lock;
  console.log(`Preempting sync lock holder pid=${pid} (${why})`);
  if (await endSync(pid)) return takeLock(LOCK, mine);
  console.error(`Failed to terminate lock holder pid=${pid} - skip`);
  return lock;
}

const lock = await takeSyncLock();
if (!lock.acquired) {
  if (!lock.problem) {
    console.log('Sync already running - skip (singleton lock)');
    process.exit(0);
  }
  const error = `cannot take the sync lock at ${LOCK}: ${lock.problem}`;
  console.error(`Sync not started - ${error}`);
  log('failed', { error });
  process.exit(1);
}

// 'exit' does not come when a signal ends the process, so the signals go through process.exit.
process.on('exit', lock.release);
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log('terminated', { signal });
    process.exit(143);
  });
}

try {
  console.log('Syncing conversations...');
  const sources = getAgentSources();
  for (const { sourceDir, name } of sources) console.log(`Source: ${sourceDir} (${name})`);
  console.log(`Destination: ${getArchiveDir()}\n`);

  // A run that is stopped or fails as a whole does not keep the next one away. One that could not do some of the
  // conversations does, for they may never be readable; they have no record in the index, so the next one tries again.
  fs.rmSync(LAST_SYNC, { force: true });
  const { summarizeConversations, syncConversations } = await import('./sync.js');
  const run = await syncConversations(sources);
  lock.release(); // the summaries take minutes and have a lock of their own
  await summarizeConversations(run.files, run);

  const { copied, skipped, indexed, summarized, errors } = run;
  const failed = errors.length > 0;
  log(failed ? 'failed' : 'ran', { copied, skipped, indexed, summarized, errors });
  if (failed) console.error(`Sync incomplete — ${errors.length} error(s)`);
  else console.log('\n✅ Sync complete!');
  console.log(`  Copied: ${copied}\n  Skipped: ${skipped}\n  Indexed: ${indexed}\n  Summarized: ${summarized}`);
  for (const { file, error } of errors) console.error(`  ${file}: ${error}`);
  if (failed) process.exitCode = 1;
  fs.writeFileSync(LAST_SYNC, String(Date.now()));
} catch (error) {
  log('failed', { error: messageOf(error) });
  console.error('Error syncing:', error);
  process.exitCode = 1;
}
