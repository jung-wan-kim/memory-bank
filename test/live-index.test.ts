import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));

import { initDatabase } from '../src/db.js';
import { startInjectDaemon } from '../src/inject-daemon.js';
import { startLiveIndex } from '../src/live-index.js';
import { conversationSources, syncConversations } from '../src/sync.js';
import { takeSyncLock } from '../src/sync-lock.js';
import { pass, useClock } from './kit/clock.js';
import { shortConfig, talk } from './kit/daemon.js';
import { forAll } from './kit/property.js';
import { line, turn } from './kit/transcript.js';
import { machine, putFile, type Machine } from './kit/world.js';

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });

const uuid = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const until = async (what: string, isSo: () => boolean): Promise<void> => {
  for (const end = Date.now() + 10_000; !isSo();) {
    if (Date.now() > end) throw new Error(`it never came: ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
};
/** Without their ids, which are made of the path. */
const turnsIn = (db: Database.Database): unknown[] =>
  db.prepare('SELECT archive_path, line_start, line_end, user_message, assistant_message, embedding_version FROM exchanges ORDER BY archive_path, line_start').all();
/** The archive and the index after a sync of a machine that has these transcripts and nothing else. */
async function afterOneSync(from: Machine): Promise<unknown[]> {
  const other = machine();
  fs.cpSync(from.projects, other.projects, { recursive: true });
  await syncConversations(conversationSources());
  const db = initDatabase();
  const turns = turnsIn(db).map((row) => JSON.parse(JSON.stringify(row).replaceAll(other.dir, from.dir)));
  db.close();
  return turns;
}

const MUCH = line('user', [{ type: 'tool_result', content: 'x'.repeat(8 * 1024 * 1024) }]);
const act = fc.record({
  what: fc.constantFrom('a turn', 'a turn', 'more of the turn', 'a sub-agent', 'much', 'a sync runs', 'no conversation', 'a broken file'),
  session: fc.nat(2),
  pauseMs: fc.constantFrom(0, 0, 3, 30),
});

forAll('what is said is found while the session goes on, and with the sync it asks for the index is what one sync makes of it all', [fc.array(act, { minLength: 1, maxLength: 8 })], async (acts) => {
  const m = machine();
  const db = initDatabase();
  const project = path.join(m.projects, '-p');
  fs.mkdirSync(project, { recursive: true });
  let asked = 0;
  const live = startLiveIndex({
    sources: conversationSources(), db: () => db, startSync: () => { asked++; }, log: () => {},
    lookMs: 3, rest: { quietMs: 30, longestMs: 60 },
  });
  /** What was said, and in which files there is much. That is left to the sync, as the agents of a session are. */
  const said: Array<{ word: string; file: string }> = [];
  const long = new Set<string>();
  const broken = path.join(project, `${uuid(9)}.jsonl`); // nobody can tell how long it is
  for (const [n, { what, session, pauseMs }] of acts.entries()) {
    const word = `word${n}`;
    const file = path.join(project, what === 'a sub-agent' ? `${uuid(session)}/subagents/agent-${n}.jsonl` : `${uuid(session)}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (what === 'a sync runs') {
      const lock = takeSyncLock();
      if (lock.acquired) setTimeout(lock.release, 25);
    } else if (what === 'no conversation') {
      fs.appendFileSync(path.join(project, 'notes.txt'), word);
    } else if (what === 'a broken file') {
      fs.rmSync(broken, { force: true });
      fs.symlinkSync(broken, broken);
      live.follow(broken);
    } else if (what === 'more of the turn' && fs.existsSync(file)) {
      fs.appendFileSync(file, line('assistant', `more: ${word}`));
      said.push({ word, file });
    } else {
      if (what === 'much' || what === 'a sub-agent') long.add(file);
      if (what === 'a sub-agent') fs.appendFileSync(path.join(project, `${uuid(session)}.jsonl`), turn('a question', 'an agent is started'));
      fs.appendFileSync(file, turn(`a question ${word}`, 'an answer') + (what === 'much' ? MUCH : ''));
      said.push({ word, file });
    }
    live.follow(path.join(project, `${uuid(session)}.jsonl`)); // as its next prompt does
    if (pauseMs > 0) await new Promise((resolve) => { setTimeout(resolve, pauseMs); });
  }
  const find = db.prepare('SELECT 1 FROM exchanges_fts WHERE exchanges_fts MATCH ?');
  for (const { word, file } of said.filter((one) => !long.has(one.file))) await until(`${word} in ${path.basename(file)}`, () => find.get(word) !== undefined);
  if (said.length > 0) await until('a sync', () => asked > 0);
  // The next look at a conversation reads from its last turn on, however much was said before.
  const placeOf = db.prepare('SELECT line FROM archive_progress WHERE archive_path = ?').pluck();
  const lastTurnOf = db.prepare('SELECT max(line_start) FROM exchanges WHERE archive_path = ?').pluck();
  for (const { file } of said.filter((one) => !long.has(one.file))) {
    const archived = path.join(m.archive, path.relative(m.projects, file));
    await until(`the place in ${path.basename(file)}`, () => placeOf.get(archived) === lastTurnOf.get(archived));
  }
  live.stop();
  fs.rmSync(broken, { force: true });

  await syncConversations(conversationSources());
  const turns = turnsIn(db);
  db.close();
  expect(turns).toEqual(await afterOneSync(m));
}, { runs: 15, timeout: 60_000, examples: [[[{ what: 'much', session: 0, pauseMs: 0 }]], [[{ what: 'a broken file', session: 0, pauseMs: 0 }, { what: 'a turn', session: 0, pauseMs: 0 }]]] });

const [LOOK, PAUSE, LONGEST, FORGET] = [10_000, 900_000, 7_200_000, 1_200_000];
/** How long it can take until the next look after so long a silence. */
const paceAfter = (silence: number): number => Math.min(10 * LOOK, Math.max(LOOK, silence / 10));
/** What is written, how often, and how many seconds later the next of it. */
const step = fc.tuple(fc.constantFrom('a question', 'more', 'more', 'an answer'), fc.constantFrom(1, 10, 25, 120, 800, 3_000), fc.constantFrom(1, 1, 2, 25));

forAll('a question and the end of an answer are read at the next look, all else before the turn has taken twice as long, and a turn of any length a few times; a sync comes after a long pause or two hours', [
  fc.array(step, { maxLength: 8, size: 'max' }),
], async (steps) => {
  useClock();
  const { projects } = machine();
  const file = path.join(projects, '-p', `${uuid(1)}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const [read, synced]: number[][] = [[], []];
  // Without a database everything is left to the sync, which is all that is asked here.
  const live = startLiveIndex({
    sources: conversationSources(), db: () => { throw new Error('none'); }, lookMs: LOOK, forgetMs: FORGET, startSync: () => { synced.push(Date.now()); }, log: () => { read.push(Date.now()); },
  });
  const written: Array<{ what: string; at: number; began: number }> = [];
  let [began, at] = [0, 0];
  for (const [what, seconds] of [['a question', 1] as const, ...steps.flatMap(([kind, pause, times]) => Array(times).fill([kind, pause] as const))]) {
    if (what !== 'a question' && Date.now() - at >= FORGET) continue; // forgotten until its next prompt
    if (what === 'a question') {
      live.follow(file);
      began = Date.now();
    }
    at = Date.now();
    fs.appendFileSync(file, line('assistant', what, what === 'an answer' ? { message: { role: 'assistant', content: what, stop_reason: 'end_turn' } } : {}));
    written.push({ what, at, began });
    await pass(seconds * 1_000);
  }
  const looks = vi.spyOn(fs, 'statSync');
  await pass(LONGEST + at - began); // what was said last on the way waits for that long
  expect(looks.mock.calls.filter(([one]) => one === file).length, 'looks in a long silence').toBeLessThan(FORGET / LOOK / 2 + (at - began) / LOOK / 10);
  expect(vi.getTimerCount(), 'with nothing to do').toBe(0);
  live.stop();
  live.follow(file);
  expect(vi.getTimerCount(), 'after the end').toBe(0);
  let [wait, rest] = [0, read];
  for (const [i, { what, at, began: from }] of written.entries()) {
    wait = what === 'a question' ? LOOK : Math.max(paceAfter(at - written[i - 1].at), wait - at + written[i - 1].at); // what comes meanwhile is read with it
    expect(read.find((t) => t > at)! - at, `${what} at ${at - from}`).toBeLessThanOrEqual(what === 'more' ? at - from + paceAfter(at - from) : wait);
  }
  for (const from of new Set(written.map((one) => one.began))) {
    const turn = written.filter((one) => one.began === from);
    const until = written.find((one) => one.began > from)?.at ?? Infinity;
    const [answers, took] = [turn.filter(({ what }) => what === 'an answer').length, Math.max(LOOK, turn.at(-1)!.at - from)];
    expect(read.filter((t) => t > from && t <= until).length).toBeLessThanOrEqual(4 + answers + Math.log2(took / LOOK));
  }
  for (const at of synced) {
    const [before, after] = [rest.filter((t) => t <= at), rest.filter((t) => t > at)];
    const due = Math.min(before.at(-1)! + PAUSE, before[0] + LONGEST);
    expect(at >= due && at <= due + 10 * LOOK).toBe(true);
    rest = after;
  }
  expect(rest).toEqual([]);
}, { timeout: 60_000 });

it.each([['in the database of the server', {}, true], ['in another one', { TEST_DB_PATH: '/other.sqlite' }, false]])(
  'the hook of a prompt says which conversation goes on: %s', async (_, env, isFollowed) => {
    const m = machine();
    const { dir, socket } = shortConfig();
    process.env.MEMORY_BANK_CONFIG_DIR = dir;
    const transcript = path.join(m.projects, '-p', `${uuid(1)}.jsonl`);
    putFile(transcript, turn('a question apricot', 'an answer'));
    const daemon = startInjectDaemon();
    await vi.waitFor(() => expect(daemon.owning()).toBe(true));
    const stdin = JSON.stringify({ prompt: '응', cwd: '/p', session_id: uuid(1), transcript_path: transcript });
    await talk(socket, [`${JSON.stringify({ stdin, env, cwd: '/' })}\n`]);
    const db = initDatabase();
    const isFound = (): boolean => db.prepare("SELECT 1 FROM exchanges_fts WHERE exchanges_fts MATCH 'apricot'").get() !== undefined;
    if (isFollowed) await until('the answer', isFound);
    else await new Promise((resolve) => { setTimeout(resolve, 6_000); });
    expect(isFound()).toBe(isFollowed);
    db.close();
    await daemon.close();
  });
