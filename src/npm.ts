import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getIndexDir, privateDir } from './paths.js';
import { isHeld, takeLock } from './pid-lock.js';
import { startDetached } from './proc.js';
import { messageOf } from './text.js';

const ARGS = {
  install: ['install', '--prefer-offline', '--no-audit', '--no-fund'],
  rebuild: ['rebuild'], // compiles anew the native modules an install left broken
};

/** Is there while npm is at work in the folder. */
export const npmLock = (folder: string): string => path.join(folder, '.npm.lock');

/**
 * Run npm in an install, one at a time: who comes second waits for the first, and does it when that one was ended midway.
 * Whether it worked, or null when the first one did it: how that went is not known.
 */
export async function npm(folder: string, what: keyof typeof ARGS, why: string, say: (text: string) => void): Promise<boolean | null> {
  let lock = takeLock(npmLock(folder));
  const isSecond = !lock.acquired && !lock.problem;
  while (!lock.acquired && !lock.problem) {
    await sleep(250);
    lock = takeLock(npmLock(folder));
  }
  if (!lock.acquired) {
    say(`npm ${what} cannot run: ${lock.problem}`);
    return false;
  }
  if (isSecond && !lock.wasLeft) {
    lock.release();
    return null;
  }
  const worked = await run(folder, what, why, say);
  // npm does not run the install scripts of a package that it finds unpacked: what they make is missing until a rebuild.
  if (worked && what === 'install' && lock.wasLeft) await run(folder, 'rebuild', 'an install was ended midway', say);
  lock.release();
  return worked;
}

async function run(folder: string, what: keyof typeof ARGS, why: string, say: (text: string) => void): Promise<boolean> {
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
  say(code === 0 ? `npm ${what} done.` : `npm ${what} FAILED.`);
  return code === 0;
}

/**
 * The same, by a process that goes on when this one is ended. An install can take minutes. A host gives a server half a
 * minute to answer and ends it then, and who closes a terminal ends all that runs in it. npm takes back what it has done
 * when it is ended, so the next session would begin anew, and the one after that. One that is at work already is waited
 * for in this process, so that a session that is ended meanwhile leaves nothing more behind.
 */
export async function npmThatGoesOn(folder: string, what: keyof typeof ARGS, why: string, say: (text: string) => void): Promise<boolean> {
  try {
    const lock = npmLock(folder);
    if (isHeld(lock)) {
      say('npm is at work here already: waiting for it');
      do await sleep(250); while (isHeld(lock));
      if (!fs.existsSync(lock)) return true;
    }
    const log = path.join(privateDir(path.join(getIndexDir(), 'logs')), 'npm.log');
    say(`npm ${what} (${why}) runs in the background and goes on when this session ends, log: ${log}`);
    const child = startDetached('scripts/deps-heal.js', [folder, what, why], { log });
    child?.ref();
    const code = child && await new Promise((resolve) => { child.on('close', resolve); });
    say(code === 0 ? `npm ${what} done.` : `npm ${what} FAILED.`);
    return code === 0;
  } catch (error) {
    say(`npm ${what} cannot be started: ${messageOf(error)}`);
    return false;
  }
}
