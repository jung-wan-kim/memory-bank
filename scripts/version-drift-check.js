#!/usr/bin/env node
/**
 * Whether a newer version of the plugin is around than the one this session runs, and whether older ones still work here.
 * scripts/session-start.js does this at every start of a session; run by itself it does the same.
 *
 *  1. The code of this version goes into the folders of older ones (live-apply.js).
 *  2. Workers of older versions are ended: one hung for 23 hours once and kept every newer one out. What they did is
 *     done again by the next. Servers belong to sessions that are open, and stay.
 *  3. A newer version is told of, wherever it is known from: installed, in the clone of the marketplace, or released.
 *
 * What there is to say is one line of JSON on stdout, for that is all Claude Code takes from an `async` hook. There is no
 * time in it: a text that is the same as the last one is not shown again. A release that could not be looked up is
 * 'unknown' in logs/version-drift.jsonl; nothing here says that this version is the newest.
 *
 * MEMORY_BANK_DRIFT_REMOTE: the repository to ask instead of that in package.json, or `off`.
 * MEMORY_BANK_DRIFT_SWEEP=0: end nothing (tests, for the list of processes is the real one).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isWithin } from '../dist/due.js';
import { appendJsonLog, readJson, replaceFile } from '../dist/files.js';
import { getIndexDir, privateDir } from '../dist/paths.js';
import { DETACHED, endProcess, INSTALL_DIR, isProgram, ownVersion, packageAt } from '../dist/proc.js';
import { messageOf } from '../dist/text.js';
import { compareVersions } from '../dist/version-guard.js';
import { liveApply } from './live-apply.js';

const HOUR = 60 * 60 * 1000;
const isNewer = (a, b) => Boolean(a && b) && compareVersions(a, b) > 0;

/** Where Claude Code has this plugin: <plugins>/cache/<marketplace>/<plugin>/<version>. A checkout asks about the usual place. */
function layout() {
  const [, plugins, marketplace, plugin] = /^(.*)[\\/]cache[\\/]([^\\/]+)[\\/]([^\\/]+)[\\/][^\\/]+$/.exec(INSTALL_DIR)
    ?? ['', path.join(os.homedir(), '.claude', 'plugins'), 'memory-bank-dev', 'memory-bank'];
  return { cache: path.join(plugins, 'cache', marketplace, plugin), clone: path.join(plugins, 'marketplaces', marketplace), marketplace, id: `${plugin}@${marketplace}` };
}

/** The newest version among the tags of a repository, or why it is not known. A tag like v1.2.0-beta is no release. */
function askForRelease(url) {
  const git = spawnSync('git', ['-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=5', 'ls-remote', '--tags', '--refs', '--', url], {
    encoding: 'utf8', timeout: 3_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, windowsHide: true, detached: process.platform !== 'win32',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, // it has no one to ask for a password
  });
  // git leaves its helpers behind when it is killed, holding the connection for as long as the other side likes. They are
  // in a group of their own. If this process is killed meanwhile, git gives up by itself after five slow seconds.
  try { if (git.pid) process.kill(-git.pid, 'SIGKILL'); } catch { /* nobody is left in it */ }
  if (git.error) return { latest: null, error: /ETIMEDOUT/.test(git.error.message) ? 'timed out after 3000ms' : git.error.message };
  if (git.status !== 0) return { latest: null, error: `git ls-remote exited ${git.status}: ${git.stderr.trim().split('\n')[0]}`.slice(0, 300) };
  const tags = [...git.stdout.matchAll(/\trefs\/tags\/v?(\d+\.\d+\.\d+)$/gm)].map(([, version]) => version);
  return tags.length > 0 ? { latest: tags.sort(compareVersions).at(-1) } : { latest: null, error: 'no version tags in the remote listing' };
}

/** The same, asked once a day. After an answer that could not be had it is asked again in an hour, for a machine can be offline. */
function newestRelease() {
  const asked = (process.env.MEMORY_BANK_DRIFT_REMOTE ?? '').trim();
  if (asked.toLowerCase() === 'off') return { status: 'off', latest: null };
  const { repository } = packageAt(INSTALL_DIR);
  const url = asked || (repository?.url ?? repository ?? '').replace(/^git\+/, '');
  if (!url) return { status: 'unknown', latest: null, error: 'no repository url in package.json' };

  const file = path.join(getIndexDir(), 'state', 'version-remote.json');
  let last = null;
  try { last = readJson(file); } catch { /* it is asked again */ }
  if (last?.url === url && isWithin(last.latest ? 24 * HOUR : HOUR, Date.parse(last.checked_at), Date.now())) {
    return last.latest ? { status: 'cached', latest: last.latest } : { status: 'unknown', latest: null, error: last.error ?? 'earlier check failed' };
  }
  const answer = askForRelease(url);
  try {
    privateDir(path.dirname(file));
    replaceFile(file, JSON.stringify({ url, checked_at: new Date().toISOString(), ...answer }));
  } catch (error) {
    console.error(`[memory-bank drift] cannot record the remote check: ${messageOf(error)}`);
  }
  return { status: answer.latest ? 'ok' : 'unknown', ...answer };
}

/**
 * The workers that run from the folder of an older version in this cache. What counts is the version in the folder and
 * not in its name, for live-apply.js puts newer code into it. A folder that is gone has its name only.
 */
function oldWorkers(cache, version) {
  if (process.platform === 'win32') return [];
  const pattern = `${cache}/`.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  const { stdout, error } = spawnSync('pgrep', [process.platform === 'linux' ? '-af' : '-lf', pattern], { encoding: 'utf8' });
  if (error) throw error;
  return stdout.split('\n').flatMap((line) => {
    const [before, ...after] = line.split(`${cache}/`);
    const [, folder, program] = /^([^/]+)\/(\S+)/.exec(after.join('')) ?? [];
    const pid = /^(\d+) .*\bnode( -\S+)* $/.exec(before)?.[1]; // a program that shows the file or edits it is none of them
    if (!pid || !DETACHED.includes(program)) return [];
    const theirs = packageAt(path.join(cache, folder))?.version ?? folder;
    return isNewer(version, theirs) ? [{ pid: Number(pid), version: theirs }] : [];
  });
}

async function endOldWorkers(cache, version) {
  const ended = await Promise.all(oldWorkers(cache, version).map(async (worker) => ({ ...worker, gone: await endProcess(worker.pid) })));
  if (ended.length === 0) return null;
  const left = ended.filter(({ gone }) => !gone).map(({ pid }) => pid);
  return `swept ${ended.length - left.length} stale-version worker(s) (running < v${version})${left.length > 0 ? ` — FAILED to stop pid(s): ${left.join(', ')}` : ''}`;
}

/** Do all of it. Returns the line for the session, or null when there is nothing to say. */
export async function checkVersion() {
  const version = ownVersion();
  if (!version) return null;
  const { cache, clone, marketplace, id } = layout();
  const [notices, headlines, errors] = [[], [], []];
  const tell = (text, headline = text) => {
    notices.push(`[memory-bank] ${text}`);
    headlines.push(`[memory-bank] ${headline}`);
  };
  const attempt = async (what, work) => {
    try { return await work(); } catch (error) { errors.push(`${what}: ${messageOf(error)}`); }
  };
  await attempt('live-apply', () => {
    const { applied, reason } = liveApply(INSTALL_DIR);
    const told = `live-applied v${version} to ${applied.length} older cache dir(s)`;
    if (applied.length > 0) tell(`${told}: ${applied.map(({ dir, from, to }) => `${dir}(${from}→${to})`).join(', ')}`, told);
  });
  if (process.env.MEMORY_BANK_DRIFT_SWEEP !== '0') {
    const swept = await attempt('sweep', () => endOldWorkers(cache, version));
    if (swept) tell(swept);
  }

  const installed = fs.existsSync(cache) ? fs.readdirSync(cache).filter((name) => /^\d+(\.\d+)*$/.test(name)).sort(compareVersions).at(-1) ?? null : null;
  const cloned = packageAt(clone)?.version ?? null;
  const remote = await attempt('release', newestRelease) ?? { status: 'unknown', latest: null };
  let newest = version;
  const update = `claude plugin update ${id}`;
  if (isNewer(installed, newest)) {
    newest = installed;
    notices.push(`[memory-bank] version drift: this session runs v${version} but v${installed} is installed. Restart the session (or run: ${update}) to apply.`);
  }
  if (isNewer(cloned, newest)) {
    notices.push(`[memory-bank] update available: v${cloned} is in the marketplace clone but v${newest} is installed (this session runs v${version}). `
      + `Run: ${update} — then restart the session.`);
    newest = cloned;
  }
  if (isNewer(remote.latest, newest)) {
    notices.push(`[memory-bank] update available upstream: v${remote.latest} is released but this machine has v${newest} at most (this session runs v${version}). `
      + `Run: claude plugin marketplace update ${marketplace} && ${update} — then restart the session.`);
    newest = remote.latest;
  }
  if (newest !== version) headlines.push(`[memory-bank] v${newest} available (this session runs v${version})`);

  for (const error of errors) console.error(`[memory-bank drift] ${error}`);
  appendJsonLog('version-drift', {
    version, cache_newest: installed, marketplace_version: cloned, remote_status: remote.status, remote_latest: remote.latest, remote_error: remote.error,
    notices, ...(errors.length > 0 && { errors }),
  });
  if (notices.length === 0) return null;
  return JSON.stringify({ systemMessage: headlines.join('\n'), hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: notices.join('\n') } });
}

if (isProgram(import.meta.url)) {
  const said = await checkVersion();
  if (said) console.log(said);
}
