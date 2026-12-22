import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { takeLock } from './pid-lock.js';

const ARGS = {
  install: ['install', '--prefer-offline', '--no-audit', '--no-fund'],
  rebuild: ['rebuild'], // compiles anew the native modules an install left broken
};

/** Is there while npm is at work in the folder. */
export const npmLock = (folder: string): string => path.join(folder, '.npm.lock');

/** Run npm in an install, one at a time: who comes second waits for the first. Whether it worked, as far as is known. */
export async function npm(folder: string, what: keyof typeof ARGS, why: string, say: (text: string) => void): Promise<boolean> {
  let lock = takeLock(npmLock(folder));
  const isSecond = !lock.acquired && !lock.problem;
  while (!lock.acquired && !lock.problem) {
    await sleep(250);
    lock = takeLock(npmLock(folder));
  }
  if (!lock.acquired) return false;
  if (isSecond) {
    lock.release();
    return true;
  }
  say(`running npm ${what} (${why})...`);
  const shell = process.platform === 'win32'; // npm is a batch file there, which only a shell starts
  const child = spawn(shell ? `npm ${ARGS[what].join(' ')}` : 'npm', shell ? [] : ARGS[what], {
    cwd: folder, stdio: ['ignore', 'ignore', 'inherit'], shell, windowsHide: true, timeout: 300_000,
  });
  const stop = (): void => { child.kill(); };
  process.on('exit', stop);
  child.on('error', () => { /* 'close' follows */ });
  const code = await new Promise((resolve) => { child.on('close', resolve); });
  process.off('exit', stop);
  lock.release();
  say(code === 0 ? `npm ${what} done.` : `npm ${what} FAILED.`);
  return code === 0;
}
