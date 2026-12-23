import { spawn, spawnSync, type ChildProcess, type StdioOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

/** Whether there is a process with that pid. One of another user (started with sudo) must not be signalled, but it is there. */
export function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** What `ps` says about one process; '' when there is none or `ps` cannot say. */
const ps = (pid: number, ...fields: string[]): string => spawnSync('ps', ['-ww', ...fields.flatMap((field) => ['-o', `${field}=`]), '-p', String(pid)], {
  env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: 2_000,
}).stdout?.trim() ?? '';

/** The command line of a process, whole. */
export const commandLineOf = (pid: number): string => ps(pid, 'command');

/**
 * Whether the process of this pid began after `time`: the pid was given out again. One that has ended counts too: it keeps
 * its pid until its parent asks for it, which nobody does in a container without an init. False when that cannot be told.
 */
export function startedAfter(pid: number, time: number): boolean {
  const [state, ...began] = ps(pid, 'stat', 'lstart').split(/ +/);
  return state.startsWith('Z') || Date.parse(`${began.join(' ')} UTC`) > time + 2_000;
}

/** End a process: it is asked to, and killed when it has not gone after a while. Whether it is gone. */
export async function endProcess(pid: number, patienceMs = 3_000): Promise<boolean> {
  for (const [signal, waitMs] of [['SIGTERM', patienceMs], ['SIGKILL', 1_000]] as const) {
    try { process.kill(pid, signal); } catch { return !isRunning(pid); }
    for (const until = Date.now() + waitMs; Date.now() < until;) {
      await sleep(100);
      if (!isRunning(pid)) return true;
    }
  }
  return false;
}

/** The package.json of an install, or null when it has none that can be read. */
export function packageAt(dir: string): Record<string, unknown> & { name?: string; version?: string } | null {
  try {
    const read = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return read && typeof read === 'object' ? read : null;
  } catch {
    return null;
  }
}

/** Whether the module with this URL is the program that was started, also through a link: a URL never has one in it. */
export function isProgram(url: string): boolean {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(url)); } catch { return false; }
}

/** The folder of this install: every file of src/ and dist/ is one level below it, and so is the bundle. */
export const INSTALL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let own: string | null | undefined;
/** The version of this install as it was when first asked for (an update can replace the file under a running process). */
export function ownVersion(): string | null {
  if (own === undefined) own = packageAt(INSTALL_DIR)?.version || null;
  return own;
}

/** What goes on after the program that started it. Those of an older version are ended after an update (scripts/version-drift-check.js). */
export const DETACHED = [
  'dist/sync-cli.js', 'scripts/backfill-extract-worker.js', 'scripts/backfill-ontology-worker.js', 'scripts/build-native-client.sh', 'scripts/deps-heal.js',
  'scripts/fact-consolidate-worker.js', 'scripts/fact-extract-worker.js', 'scripts/passage-backfill-worker.js', 'scripts/reembed-worker.js',
  'scripts/session-start-maintenance.js', 'scripts/sync-import-hook.js',
] as const;

/**
 * Start one of them, `by` node or another program. What it prints goes into the file `log`, or nowhere: a pipe would end
 * with the one who starts it. Without `windowsHide` it would open a window. Nobody has to wait for it. Null, and only a
 * line about it, under MEMORY_BANK_SESSION_START_SPAWN=0 (tests).
 */
export function startDetached(
  program: typeof DETACHED[number], args: string[] = [], { by = process.execPath, env, log }: { by?: string; env?: NodeJS.ProcessEnv; log?: string } = {},
): ChildProcess | null {
  if (process.env.MEMORY_BANK_SESSION_START_SPAWN === '0') {
    console.error(`would start ${program}`);
    return null;
  }
  const file = log ? fs.openSync(log, 'a', 0o600) : null;
  try {
    const stdio: StdioOptions = file === null ? 'ignore' : ['ignore', file, file];
    const child = spawn(by, [path.join(INSTALL_DIR, program), ...args], { detached: true, stdio, windowsHide: true, env });
    child.on('error', (error) => console.error(`[memory-bank] ${program} could not be started: ${error.message}`));
    child.unref();
    return child;
  } finally {
    if (file !== null) fs.closeSync(file);
  }
}
