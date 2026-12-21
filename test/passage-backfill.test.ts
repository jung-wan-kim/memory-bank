import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase, insertExchange } from '../src/db.js';
import { parseConversation } from '../src/parser.js';
import { cutPendingTurns, dropUnusedPassageTexts, passageBackfillPending, recordPassageLines } from '../src/passage-backfill.js';
import { passagePlaces, passagesPending } from '../src/passage-search.js';
import { LINES_PENDING, LINES_RECORDED, LINES_UNAVAILABLE, passagesOfTurn } from '../src/passages.js';
import { vecAt } from './helpers/search-seed.js';

const REPO = path.resolve(__dirname, '..');
let dir: string;
let db: Database.Database;
const before = { db: process.env.MEMORY_BANK_DB_PATH, config: process.env.MEMORY_BANK_CONFIG_DIR };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-passage-backfill-'));
  process.env.MEMORY_BANK_CONFIG_DIR = path.join(dir, 'config');
  process.env.MEMORY_BANK_DB_PATH = path.join(dir, 'db.sqlite');
  db = initDatabase();
});
afterEach(() => {
  if (db.open) db.close();
  for (const [key, value] of [['MEMORY_BANK_DB_PATH', before.db], ['MEMORY_BANK_CONFIG_DIR', before.config]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const line = (role: 'user' | 'assistant', content: string) =>
  `${JSON.stringify({ type: role, timestamp: '2026-10-01T00:00:00.000Z', message: { role, content } })}\n`;
const long = (word: string) => `${word} says something. `.repeat(30).trim();

/** A transcript, indexed the way a version without the passage index did it. */
async function indexedBefore(name: string, content: string): Promise<string> {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  for (const exchange of await parseConversation(file, 'p', file)) insertExchange(db, exchange, vecAt(0.5));
  return file;
}
const linesState = () => db.prepare('SELECT lines, count(*) AS n FROM passage_owners GROUP BY lines ORDER BY lines').all();
const idOf = (file: string, lineStart = 1) => db.prepare('SELECT id FROM exchanges WHERE archive_path = ? AND line_start = ?').pluck().get(file, lineStart) as string;
const quick = { pauseMs: 0 };

describe('passage backfill', () => {
  it('ends with what indexing the turns with the current version gives', async () => {
    const text = line('user', long('question')) + line('assistant', long('first')) + '\n' + line('assistant', long('second')) + line('user', 'again') + line('assistant', 'yes');
    const file = await indexedBefore('a.jsonl', text);
    expect(passagesPending(db)).toBe(true);
    expect(passageBackfillPending(db)).toBe(true);

    expect(cutPendingTurns(db, quick)).toBe(2);
    expect(passagesPending(db)).toBe(false); // found by its words from here on
    expect(passageBackfillPending(db)).toBe(true); // the lines are still to come
    expect(new Set(passagePlaces(db, idOf(file)).filter((p) => p.role === 'assistant').map((p) => p.line))).toEqual(new Set([null]));

    expect(await recordPassageLines(db, quick)).toEqual({ files: 1, recorded: 2, unavailable: 0, errors: [] });
    expect(passageBackfillPending(db)).toBe(false);
    for (const exchange of await parseConversation(file, 'p', file)) {
      expect(passagePlaces(db, exchange.id)).toEqual(
        passagesOfTurn({ ...exchange, userLine: exchange.lineStart }).map(({ role, start, end, line: at }) => ({ role, start, end, line: at })));
    }
    // The second answer is on line 4: the empty line 3 counts.
    expect(new Set(passagePlaces(db, idOf(file)).map((p) => p.line))).toEqual(new Set([1, 2, 4]));
    expect(cutPendingTurns(db, quick)).toBe(0);
  });

  it('machine noise gets no passages and is not pending', () => {
    insertExchange(db, {
      id: 'warm', project: 'p', timestamp: '2026-10-01T00:00:00.000Z', userMessage: 'Warmup', assistantMessage: 'Ready to help.',
      archivePath: '/gone.jsonl', lineStart: 1, lineEnd: 2, isSidechain: true,
    }, vecAt(0.5));
    expect(cutPendingTurns(db, quick)).toBe(1);
    expect(passagePlaces(db, 'warm')).toEqual([]);
    expect(passageBackfillPending(db)).toBe(false);
  });

  it('a transcript that is gone, or holds something else by now, is given up on once', async () => {
    const gone = await indexedBefore('gone.jsonl', line('user', 'where') + line('assistant', 'nowhere'));
    const other = await indexedBefore('other.jsonl', line('user', 'one') + line('assistant', 'two'));
    fs.rmSync(gone);
    fs.writeFileSync(other, line('user', 'rewritten') + line('assistant', 'two'));
    cutPendingTurns(db, quick);

    const { errors, ...counts } = await recordPassageLines(db, quick);
    expect(counts).toEqual({ files: 2, recorded: 0, unavailable: 2 });
    expect(errors).toEqual([expect.stringContaining('gone.jsonl')]);
    expect(linesState()).toEqual([{ lines: LINES_UNAVAILABLE, n: 2 }]);
    expect(passageBackfillPending(db)).toBe(false);
    expect(passagePlaces(db, idOf(gone)).map((p) => p.line)).toEqual([1, null]); // the question's own line is known
  });

  it('turns cut by an older splitter are cut again', async () => {
    await indexedBefore('a.jsonl', line('user', 'one') + line('assistant', 'two'));
    cutPendingTurns(db, quick);
    await recordPassageLines(db, quick);
    db.prepare('UPDATE passage_owners SET version = 0').run();
    expect(passageBackfillPending(db)).toBe(true);
    expect(cutPendingTurns(db, quick)).toBe(1);
    expect(linesState()).toEqual([{ lines: LINES_PENDING, n: 1 }]);
  });

  it('stops when it is told to, and the next run does the rest', async () => {
    for (const name of ['a', 'b', 'c']) await indexedBefore(`${name}.jsonl`, line('user', `ask ${name}`) + line('assistant', `say ${name}`));
    expect(cutPendingTurns(db, { ...quick, stop: () => true })).toBe(0);
    cutPendingTurns(db, quick);
    let asked = 0;
    const part = await recordPassageLines(db, { ...quick, stop: () => ++asked > 2 });
    expect(part.recorded).toBeLessThan(3);
    const rest = await recordPassageLines(db, quick);
    expect(part.recorded + rest.recorded).toBe(3);
    expect(linesState()).toEqual([{ lines: LINES_RECORDED, n: 3 }]);
  });

  it('drops the texts of turns that are gone', async () => {
    await indexedBefore('a.jsonl', line('user', 'one') + line('assistant', 'two'));
    cutPendingTurns(db, quick);
    await recordPassageLines(db, quick);
    db.prepare('DELETE FROM exchanges').run();
    expect(passageBackfillPending(db)).toBe(true);
    expect(dropUnusedPassageTexts(db, quick)).toBe(2);
    expect(passageBackfillPending(db)).toBe(false);
  });

  it('the worker does it all, once at a time', async () => {
    const file = await indexedBefore('a.jsonl', line('user', 'one') + line('assistant', 'two'));
    db.close();
    const run = () => execFileSync(process.execPath, [path.join(REPO, 'scripts/passage-backfill-worker.js')], { encoding: 'utf8', env: process.env });
    expect(run()).toMatch(/cut 1 turns.*\n.*lines of 1 turns from 1 transcripts/);
    db = initDatabase();
    expect(passagePlaces(db, idOf(file)).map((p) => p.line)).toEqual([1, 2]);
    expect(run()).toBe(''); // nothing left to do

    const index = path.join(process.env.MEMORY_BANK_CONFIG_DIR!, 'conversation-index');
    expect(fs.existsSync(path.join(index, 'passage-backfill.lock'))).toBe(false);
    fs.writeFileSync(path.join(index, 'passage-backfill.lock'), String(process.pid));
    expect(run()).toMatch(/another run is in progress/);
  });
});
