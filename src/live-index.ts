import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { readAt } from './archive-io.js';
import { getArchiveDir, type AgentSource } from './paths.js';
import { startDetached } from './proc.js';
import { getSearchDb } from './search.js';
import { conversationSources, syncConversations } from './sync.js';
import { takeSyncLock } from './sync-lock.js';
import { messageOf } from './text.js';

/**
 * What is said in one session is found in the others seconds later, and not at the next session start. Every prompt
 * hook tells the server which transcript its session writes: the server looks at the sizes of those, and takes over the
 * text of what was added.
 *
 * A question is taken over at the next look, and so is an answer that has come to its end. A turn that goes on is read
 * from its start every time, so what is said on the way waits for as long as the turn had taken when it was read last:
 * all the readings of a turn together cost about as much as reading it twice.
 *
 * The server does so between two requests, so it does only what takes milliseconds. The vectors, the agents of a session,
 * whose findings are in its answers, and what is much to read are left to a sync in a process of its own. Each of those
 * takes about a second, so it waits for a long pause.
 */

/** The most that is read of a conversation at once: about 40 ms. A turn in which an agent works for hours can have more. */
const LITTLE_BYTES = 8 * 1024 * 1024; // configurable-ok

export interface LiveIndexOptions {
  sources: readonly AgentSource[];
  db: () => Database.Database;
  /** Start a sync that writes no summaries. */
  startSync: () => void;
  log: (line: string) => void;
  /**
   * How long after a change it looks again; in a long silence it looks less often, up to a tenth of that. And after how
   * long without a change it forgets a session: the next prompt names it again.
   */
  lookMs?: number;
  forgetMs?: number;
  /** A sync is started when nothing was taken over for `quietMs`, or `longestMs` after the first that it has to do. */
  rest?: { quietMs: number; longestMs: number };
}

/** Whether an answer came to its end behind this place. The line that says so has only a few others behind it. */
const isAnswered = (file: string, from: number): boolean =>
  readAt(file, (read, size) => read(Math.max(from, size - 65_536), 65_536).includes('"stop_reason":"end_turn"'));

export interface LiveIndex {
  /** The session that writes this transcript has a new prompt. */
  follow(transcript: string): void;
  stop(): void;
}

/** A transcript: how long it is and since when, how long it was when it was read, when its turn began, and until when it can wait. */
interface Followed { size: number; changedAt: number; read: number; began: number; due: number }

export function startLiveIndex({
  sources, db, startSync, log, lookMs = 2_000, forgetMs = 60 * 60_000, // configurable-ok
  rest = { quietMs: 15 * 60_000, longestMs: 120 * 60_000 }, // configurable-ok
}: LiveIndexOptions): LiveIndex {
  const sourceOf = (file: string): AgentSource | undefined => sources.find(({ sourceDir }) => file.startsWith(sourceDir + path.sep));
  /** What a conversation has more than the index had after the last sync. */
  const unreadBytes = (file: string): number => {
    const archived = path.join(getArchiveDir(), path.relative(sourceOf(file)!.sourceDir, file));
    const read = db().prepare('SELECT offset FROM archive_progress WHERE archive_path = ?').pluck().get(archived) as number | undefined;
    return (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) - (read ?? 0);
  };
  const followed = new Map<string, Followed>();
  /** Since when a sync has something to do, and when the last of it came; 0 when it has nothing to do. */
  let [firstAt, lastAt] = [0, 0];
  const leaveToSync = (file: string, problems: string[]): void => {
    lastAt = Date.now();
    firstAt ||= lastAt;
    for (const problem of problems) log(`live index: ${path.basename(file)} is left to the next sync: ${problem}`);
  };

  /** False while a sync runs: it may have been at this file before it changed. */
  const takeOver = async (file: string): Promise<boolean> => {
    const lock = takeSyncLock();
    if (!lock.acquired && !lock.problem) return false;
    const problems: string[] = [];
    let isDone = false;
    try {
      if (!lock.acquired) throw new Error(`cannot take the sync lock: ${lock.problem}`);
      if (unreadBytes(file) <= LITTLE_BYTES) {
        const { indexed, errors } = await syncConversations(sources, { only: file, vectorsLater: true, db: db() });
        problems.push(...errors.map(({ error }) => error));
        isDone = indexed === 0 && errors.length === 0;
      }
    } catch (error) {
      problems.push(messageOf(error));
    }
    if (lock.acquired) lock.release();
    if (!isDone) leaveToSync(file, problems);
    return true;
  };

  /** A turn begins. */
  const follow = (file: string): void => {
    const now = Date.now();
    followed.set(file, { size: 0, changedAt: now, read: 0, began: now, due: now });
  };
  const lookAt = async (file: string, seen: Followed): Promise<void> => {
    const now = Date.now();
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (size !== seen.size) Object.assign(seen, { size, changedAt: now });
    if (size === 0 || size === seen.read) {
      if (now - seen.changedAt >= forgetMs) followed.delete(file); // its next prompt names it again
      return;
    }
    if (now < seen.due && !isAnswered(file, seen.read)) return;
    Object.assign(seen, { read: size, due: now + (now - seen.began) });
    if (!await takeOver(file)) follow(file);
  };
  const look = async (): Promise<void> => {
    for (const [file, seen] of followed) {
      await lookAt(file, seen).catch((error: unknown) => {
        followed.delete(file);
        leaveToSync(file, [messageOf(error)]);
      });
    }
    const now = Date.now();
    if (firstAt === 0 || (now - lastAt < rest.quietMs && now - firstAt < rest.longestMs)) return;
    firstAt = 0;
    startSync();
  };

  let timer: NodeJS.Timeout | undefined;
  let nextAt = Infinity;
  let [isBusy, isStopped] = [false, false];
  /** Makes the next look come sooner when it is time for that, and never later. */
  const goOn = (): void => {
    if (isBusy || (followed.size === 0 && firstAt === 0)) return;
    const now = Date.now();
    const silence = now - Math.max(lastAt, ...[...followed.values()].map(({ changedAt }) => changedAt));
    const at = now + Math.min(10 * lookMs, Math.max(lookMs, silence / 10));
    if (at >= nextAt) return;
    clearTimeout(timer);
    nextAt = at;
    timer = setTimeout(() => {
      [isBusy, nextAt] = [true, Infinity];
      void look().catch((error: unknown) => log(`live index: ${messageOf(error)}`)).then(() => {
        isBusy = isStopped;
        goOn();
      });
    }, at - now).unref();
  };
  return {
    follow: (transcript) => {
      if (!transcript.endsWith('.jsonl') || !sourceOf(transcript)) return;
      follow(transcript);
      goOn();
    },
    stop: () => {
      isBusy = isStopped = true;
      clearTimeout(timer);
      followed.clear();
    },
  };
}

/** For a server: of the agents on this machine, unless MEMORY_BANK_LIVE_INDEX=0 leaves it all to the syncs. */
export function startLiveIndexOfServer(): LiveIndex | undefined {
  if (process.env.MEMORY_BANK_LIVE_INDEX === '0') return undefined;
  const startSync = (): void => { startDetached('dist/sync-cli.js', ['--index-only']); };
  return startLiveIndex({ sources: conversationSources(), db: getSearchDb, startSync, log: (line) => console.error(`[memory-bank] ${line}`) });
}
