import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { getArchiveDir, type AgentSource } from './paths.js';
import { INSTALL_DIR } from './proc.js';
import { getSearchDb } from './search.js';
import { conversationSources, syncConversations } from './sync.js';
import { takeSyncLock } from './sync-lock.js';
import { whenQuiet } from './when-quiet.js';

/**
 * What is said in one session is found in the others seconds later, and not at the next session start. Every prompt
 * hook tells the server which transcript its session writes: the server looks at the sizes of those, and takes over the
 * text of what was added.
 *
 * It does so between two requests, so it does only what takes milliseconds. The vectors, and what is much to read, are
 * left to a sync in a process of its own, which is started when it has been quiet for longer.
 */

/** The most that is read of a conversation at once: about 20 ms. A turn in which an agent works for an hour has more. */
const LITTLE_BYTES = 1024 * 1024; // configurable-ok

export interface LiveIndexOptions {
  sources: readonly AgentSource[];
  db: () => Database.Database;
  /** Start a sync that writes no summaries. */
  startSync: () => void;
  log: (line: string) => void;
  /** How often it looks, and after how long without a change it forgets a session: the next prompt names it again. */
  lookMs?: number;
  forgetMs?: number;
  /** Agents write a line at a time, and each line changes what is indexed of the turn it belongs to. */
  text?: { quietMs: number; longestMs: number };
  rest?: { quietMs: number; longestMs: number };
}

/** The transcript of a session and those of the agents it started. */
function filesOf(transcript: string): string[] {
  const agents = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  const names = fs.existsSync(agents) ? fs.readdirSync(agents, { recursive: true, encoding: 'utf8' }) : [];
  return [transcript, ...names.filter((name) => name.endsWith('.jsonl')).map((name) => path.join(agents, name))];
}

export interface LiveIndex {
  /** The session that writes this transcript goes on. */
  follow(transcript: string): void;
  stop(): void;
}

export function startLiveIndex({
  sources, db, startSync, log, lookMs = 2_000, forgetMs = 60 * 60_000, // configurable-ok
  text = { quietMs: 2_000, longestMs: 30_000 }, // configurable-ok
  rest = { quietMs: 60_000, longestMs: 600_000 }, // configurable-ok
}: LiveIndexOptions): LiveIndex {
  const sourceOf = (file: string): AgentSource | undefined => sources.find(({ sourceDir }) => file.startsWith(sourceDir + path.sep));
  /** What a conversation has more than the index had after the last sync. */
  const unreadBytes = (file: string): number => {
    const archived = path.join(getArchiveDir(), path.relative(sourceOf(file)!.sourceDir, file));
    const read = db().prepare('SELECT offset FROM archive_progress WHERE archive_path = ?').pluck().get(archived) as number | undefined;
    return (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) - (read ?? 0);
  };

  const forSync = whenQuiet(async () => { startSync(); return true; }, rest);
  const texts = whenQuiet(async (files) => {
    const lock = takeSyncLock();
    if (!lock.acquired) {
      if (lock.problem) log(`live index: cannot take the sync lock: ${lock.problem}`);
      return false; // a sync runs, and may have been at these files before they changed
    }
    try {
      for (const file of files) {
        if (unreadBytes(file) > LITTLE_BYTES) {
          forSync.add(file);
          continue;
        }
        const { indexed, errors } = await syncConversations(sources, { only: file, vectorsLater: true });
        if (indexed > 0 || errors.length > 0) forSync.add(file);
        for (const { error } of errors) log(`live index: ${path.basename(file)} is left to the next sync: ${error}`);
      }
      return true;
    } finally {
      lock.release();
    }
  }, text);

  const followed = new Map<string, { changedAt: number; sizes: Map<string, number> }>();
  const look = (): void => {
    for (const [transcript, seen] of followed) {
      for (const file of filesOf(transcript)) {
        const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
        if (size === undefined || seen.sizes.get(file) === size) continue;
        seen.sizes.set(file, size);
        seen.changedAt = Date.now();
        texts.add(file);
      }
      if (Date.now() - seen.changedAt >= forgetMs) followed.delete(transcript);
    }
  };
  const timer = setInterval(look, lookMs).unref();
  return {
    follow: (transcript) => {
      if (transcript.endsWith('.jsonl') && sourceOf(transcript) && !followed.has(transcript)) {
        followed.set(transcript, { changedAt: Date.now(), sizes: new Map() });
      }
    },
    stop: () => {
      clearInterval(timer);
      texts.stop();
      forSync.stop();
    },
  };
}

/** For a server: of the agents on this machine, unless MEMORY_BANK_LIVE_INDEX=0 leaves it all to the syncs. */
export function startLiveIndexOfServer(): LiveIndex | undefined {
  if (process.env.MEMORY_BANK_LIVE_INDEX === '0') return undefined;
  const startSync = (): void => {
    const sync = spawn(process.execPath, [path.join(INSTALL_DIR, 'dist', 'sync-cli.js'), '--index-only'], { detached: true, stdio: 'ignore', windowsHide: true });
    sync.on('error', (error) => console.error(`[memory-bank] live index: no sync could be started: ${error.message}`));
    sync.unref();
  };
  return startLiveIndex({ sources: conversationSources(), db: getSearchDb, startSync, log: (line) => console.error(`[memory-bank] ${line}`) });
}
