import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packageAt, startedAfter } from './proc.js';
import { compareVersions } from './version-guard.js';

/** Code before this version takes the scale 127 for granted: at another one it finds nothing near, and writes what nobody else can read. */
export const VEC_SCALE_MIN_VERSION = '1.7.7';
/** The folder a node command runs memory-bank or other code of this layout from. */
const CODE_FILE = /(\/\S*?)\/(?:dist|scripts|cli)\/[^\s/]+\.(?:m?js|cjs)(?=\s|$)/;
/** Starts the server from what is on disk when it is needed, and never opens the database itself. */
const WRAPPER = /\/cli\/mcp-server-wrapper\.js(?=\s|$)/;

/** Whether a process runs code that goes by the recorded scale. What cannot be told is taken for old. */
export function judgeProcess(pid: number, command: string): { ok: boolean; reason: string } {
  const no = (reason: string): { ok: boolean; reason: string } => ({ ok: false, reason });
  const root = CODE_FILE.exec(command)?.[1];
  if (!root) return no('unrecognized process (not memory-bank code)');
  const version = packageAt(root)?.version;
  if (!version) return no(`no readable package.json under ${root}`);
  if (compareVersions(version, VEC_SCALE_MIN_VERSION) < 0) return no(`runs ${version} < ${VEC_SCALE_MIN_VERSION}`);
  if (!startedAfter(pid, fs.statSync(path.join(root, 'package.json')).mtimeMs)) {
    return no(`started before its code was updated to ${version} (still runs the old code)`);
  }
  return { ok: true, reason: `runs ${version}` };
}

const run = (command: string, args: string[]): string => {
  const { status, stdout, error } = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  // lsof ends with 1 when nobody has one of the files open.
  if (error || status === null || status > 1) throw new Error(`${command} is not available — cannot verify which processes hold the DB`);
  return stdout;
};

/** Other processes that have the database open, or run this plugin and can open it any time. */
function processesAround(dbPath: string): Array<{ pid: number; command: string }> {
  const holders = new Set(Array.from(run('lsof', ['-F', 'p', '--', dbPath, `${dbPath}-wal`]).matchAll(/^p(\d+)$/gm), ([, pid]) => Number(pid)));
  const within = process.env.MEMORY_BANK_PROCESS_SCAN_ROOT ?? '';
  const isOurs = (command: string): boolean => {
    const root = CODE_FILE.exec(command)?.[1];
    return root !== undefined && !WRAPPER.test(command) && `${root}/`.startsWith(`${within}/`) && packageAt(root)?.name === 'memory-bank';
  };
  return Array.from(run('ps', ['-axww', '-o', 'pid=,command=']).matchAll(/^ *(\d+) (.*)$/gm), ([, pid, command]) => ({ pid: Number(pid), command }))
    .filter(({ pid, command }) => pid !== process.pid && (holders.has(pid) || isOurs(command)));
}

/** Installed plugins with code from before: a session that starts a moment later runs from one of them. */
function oldInstalls(): Array<{ dir: string; version: string | null }> {
  const cache = process.env.MEMORY_BANK_PLUGIN_CACHE_DIR || path.join(os.homedir(), '.claude', 'plugins', 'cache');
  const namesIn = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  return namesIn(cache).flatMap((market) => namesIn(path.join(cache, market, 'memory-bank')).map((name) => path.join(cache, market, 'memory-bank', name)))
    .filter((dir) => !path.basename(dir).startsWith('.') && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())
    .map((dir) => ({ dir, version: packageAt(dir)?.version ?? null }))
    .filter(({ version }) => !version || compareVersions(version, VEC_SCALE_MIN_VERSION) < 0);
}

/** How many processes and installs keep the scale from being changed, and a line on every one that was looked at. */
export function findOldCode(dbPath: string): { processes: number; installs: number; lines: string[] } {
  const narrowed = ['MEMORY_BANK_PROCESS_SCAN_ROOT', 'MEMORY_BANK_PLUGIN_CACHE_DIR'].filter((name) => process.env[name]);
  const processes = processesAround(dbPath).map(({ pid, command }) => ({ pid, command, ...judgeProcess(pid, command) }));
  const installs = oldInstalls();
  return {
    processes: processes.filter(({ ok }) => !ok).length,
    installs: installs.length,
    lines: [
      ...narrowed.map((name) => `note: ${name}=${process.env[name]} narrows this check (test seam)`),
      ...processes.map(({ pid, ok, reason, command }) => `process ${pid}: ${ok ? 'ok' : 'BLOCKS'} — ${reason} — ${command.slice(0, 140)}`),
      ...installs.map(({ dir, version }) => `install dir ${dir}: BLOCKS — carries ${version ?? 'no readable version'} < ${VEC_SCALE_MIN_VERSION}`),
    ],
  };
}
