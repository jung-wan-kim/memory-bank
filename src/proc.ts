import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

/**
 * Whether a process of this user has that pid. One that may not be signalled belongs to another user, so it is not
 * the one that wrote its pid into a file of this config dir.
 */
export function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** What `ps` says about one process; '' when there is none or `ps` cannot say. */
const ps = (field: 'command' | 'lstart', pid: number): string => spawnSync('ps', ['-ww', '-o', `${field}=`, '-p', String(pid)], {
  env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: 2_000,
}).stdout?.trim() ?? '';

/** The command line of a process, whole. */
export const commandLineOf = (pid: number): string => ps('command', pid);

/** Whether the process of this pid began after `time`: the pid was given out again. False when that cannot be told. */
export const startedAfter = (pid: number, time: number): boolean => Date.parse(`${ps('lstart', pid)} UTC`) > time + 2_000;

/** The package.json of an install, or null when it has none that can be read. */
export function packageAt(dir: string): Record<string, unknown> & { name?: string; version?: string } | null {
  try {
    const read = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return read && typeof read === 'object' ? read : null;
  } catch {
    return null;
  }
}

/** The folder of this install: every file of src/ and dist/ is one level below it, and so is the bundle. */
export const INSTALL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let own: string | null | undefined;
/** The version of this install as it was when first asked for (an update can replace the file under a running process). */
export function ownVersion(): string | null {
  if (own === undefined) own = packageAt(INSTALL_DIR)?.version || null;
  return own;
}
