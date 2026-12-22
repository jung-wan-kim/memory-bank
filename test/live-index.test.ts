import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));

import { initDatabase } from '../src/db.js';
import { startInjectDaemon } from '../src/inject-daemon.js';
import { startLiveIndex } from '../src/live-index.js';
import { conversationSources, syncConversations } from '../src/sync.js';
import { takeSyncLock } from '../src/sync-lock.js';
import { shortConfig, talk } from './kit/daemon.js';
import { forAll } from './kit/property.js';
import { line, turn } from './kit/transcript.js';
import { machine, type Machine } from './kit/world.js';

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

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

const MUCH = 'x'.repeat(1024 * 1024);
const act = fc.record({
  what: fc.constantFrom('a turn', 'a turn', 'more of the turn', 'a sub-agent', 'much', 'a sync runs', 'no conversation'),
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
    lookMs: 3, text: { quietMs: 5, longestMs: 40 }, rest: { quietMs: 30, longestMs: 60 },
  });
  /** What was said, and in which files there is much, which is left to the sync. */
  const said: Array<{ word: string; file: string }> = [];
  const long = new Set<string>();
  for (const [n, { what, session, pauseMs }] of acts.entries()) {
    const word = `word${n}`;
    const file = path.join(project, what === 'a sub-agent' ? `${uuid(session)}/subagents/agent-${n}.jsonl` : `${uuid(session)}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (what === 'a sync runs') {
      const lock = takeSyncLock();
      if (lock.acquired) setTimeout(lock.release, 25);
    } else if (what === 'no conversation') {
      fs.appendFileSync(path.join(project, 'notes.txt'), word);
    } else if (what === 'more of the turn' && fs.existsSync(file)) {
      fs.appendFileSync(file, line('assistant', `more: ${word}`));
      said.push({ word, file });
    } else {
      if (what === 'much') long.add(file);
      fs.appendFileSync(file, turn(`a question ${word}`, what === 'much' ? MUCH : 'an answer'));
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

  await syncConversations(conversationSources());
  const turns = turnsIn(db);
  db.close();
  expect(turns).toEqual(await afterOneSync(m));
}, { runs: 15, timeout: 60_000 });

it.each([['in the database of the server', {}, true], ['in another one', { TEST_DB_PATH: '/other.sqlite' }, false]])(
  'the hook of a prompt says which conversation goes on: %s', async (_, env, isFollowed) => {
    const m = machine();
    const { dir, socket } = shortConfig();
    process.env.MEMORY_BANK_CONFIG_DIR = dir;
    const transcript = path.join(m.projects, '-p', `${uuid(1)}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, turn('a question apricot', 'an answer'));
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
