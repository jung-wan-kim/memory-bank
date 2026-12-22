import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { messageOf } from './text.js';

/**
 * better-sqlite3 is compiled for one ABI of node, and a hook runs under whatever `node` comes first in the PATH of its
 * host. With another one there every program that opens the database failed, thousands of times before anybody saw it.
 * So such a program looks first, and goes on under an installed node that fits.
 */

const REEXEC_ENV = 'MEMORY_BANK_NODE_REEXEC';
const PROBE_TIMEOUT_MS = 3_000; // configurable-ok: a node that hangs must not hold the hook

/** The ABI a native module was compiled for, from what node says when it does not load it; null for any other error. */
export function requiredNativeAbi(error: unknown): number | null {
  const abi = /compiled against a different Node\.js version using\s+NODE_MODULE_VERSION (\d+)/.exec(messageOf(error))?.[1];
  return abi ? Number(abi) : null;
}

const namesIn = (dir: string): string[] => { try { return fs.readdirSync(dir); } catch { return []; } };

/** Where a node can be: the one the user names, those in the PATH, and those of Homebrew and the version managers. */
export function candidateNodes(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), root = '/'): string[] {
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const kegs = ['opt/homebrew/opt', 'usr/local/opt'].flatMap((folder) =>
    namesIn(path.join(root, folder)).filter((name) => /^node(@\d+)?$/.test(name)).map((name) => path.join(root, folder, name, 'bin')));
  const managed = [['.nvm/versions/node', 'bin'], ['.volta/tools/image/node', 'bin'], ['.local/share/fnm/node-versions', 'installation/bin'], ['.asdf/installs/nodejs', 'bin']]
    .flatMap(([folder, bin]) => namesIn(path.join(home, folder)).map((version) => path.join(home, folder, version, bin)));
  const folders = [...(env.PATH ?? '').split(path.delimiter).filter(Boolean), ...kegs, ...managed, path.join(root, 'usr/local/bin'), path.join(root, 'usr/bin')];
  const nodes = [env.MEMORY_BANK_NODE ?? '', ...folders.map((folder) => path.join(folder, exe))];
  return [...new Set(nodes)].filter((node) => node && fs.existsSync(node));
}

/** The ABI of a node, or null when it does not run. */
function abiOf(node: string): number | null {
  const asked = spawnSync(node, ['-p', 'process.versions.modules'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
  return asked.status === 0 ? Number(asked.stdout) : null;
}

/** The ABI better-sqlite3 needs when that is not the one of this process; null when it loads, or fails for another reason. */
export function nativeAbiMismatch(): number | null {
  try {
    const Database = createRequire(import.meta.url)('better-sqlite3'); // an import would fail before any code here runs
    new Database(':memory:').close();
    return null;
  } catch (error) {
    return requiredNativeAbi(error);
  }
}

/** The same, found out by another process: who has the addon mapped can be killed when npm compiles it anew in its place. */
function mismatchInChild(root: string): number | null {
  const look = "const D=require('module').createRequire(process.argv[1])('better-sqlite3'); new D(':memory:').close()";
  const { status, stderr } = spawnSync(process.execPath, ['-e', look, path.join(root, 'package.json')], { encoding: 'utf8', timeout: 2 * PROBE_TIMEOUT_MS });
  return status === 0 ? null : requiredNativeAbi(stderr);
}

/** A node for the installed addon: this one, or another that is installed; null, and a line that says so, when there is none. */
export function compatibleNode(label: string, need = nativeAbiMismatch()): string | null {
  if (need === null) return process.execPath;
  const node = candidateNodes().find((candidate) => candidate !== process.execPath && abiOf(candidate) === need);
  if (node) return node;
  console.error(`${label}: better-sqlite3 needs NODE_MODULE_VERSION ${need} but ${process.execPath} is ${process.versions.modules} and no `
    + `installed node matches — set MEMORY_BANK_NODE to a node with ABI ${need}`);
  return null;
}
/** For a process that lives long. */
export const compatibleNodeFor = (root: string, label: string): string | null => compatibleNode(label, mismatchInChild(root));

/**
 * Call it first in a program that a host starts, before stdin is read: under a node that does not fit the program goes on
 * as a child under one that does, with the same stdin, for as long as it takes, and ends as that one ends.
 */
export function ensureNativeAbi(label: string): void {
  const need = nativeAbiMismatch();
  if (need === null) return;
  if (process.env[REEXEC_ENV]) return console.error(`${label}: native ABI still mismatched after re-exec under ${process.execPath}`);
  const node = compatibleNode(label, need);
  if (!node) return;
  const run = spawnSync(node, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, [REEXEC_ENV]: '1' } });
  if (run.error) console.error(`${label}: re-exec under ${node} failed: ${run.error.message}`);
  process.exit(run.status ?? 1);
}

/** Run a program again whose stdin has been read already. Null when it did well, else why it did not. */
export function rerunWithInput(node: string, script: string, input: string, env: Record<string, string>, timeout: number): string | null {
  const run = spawnSync(node, [script], { input, stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, [REEXEC_ENV]: '1', ...env }, timeout });
  const failure = run.error ? (/ETIMEDOUT/.test(run.error.message) ? `timed out after ${timeout}ms` : run.error.message)
    : run.signal ? `killed by ${run.signal}` : run.status !== 0 ? `exit ${run.status}` : null;
  if (failure) console.error(`${path.basename(script)}: re-run under ${node} failed: ${failure}`);
  return failure;
}
