import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const embedded = vi.hoisted(() => ({ turns: [] as string[] }));
vi.mock('../src/embeddings.js', async (orig) => {
  const { vecAt } = await import('./helpers/search-seed.js');
  return {
    ...(await orig<typeof import('../src/embeddings.js')>()),
    initEmbeddings: vi.fn(async () => {}),
    generateExchangeEmbedding: vi.fn(async (user: string) => {
      embedded.turns.push(user);
      return vecAt(0.5);
    }),
  };
});

import { recordProgress, resumePoint } from '../src/archive-progress.js';
import { deleteExchanges, initDatabase } from '../src/db.js';
import { indexExchanges } from '../src/index-exchanges.js';
import { parseForIndex } from '../src/session-exclusion.js';
import { syncConversations } from '../src/sync.js';

/**
 * A grown conversation is read from its last indexed turn on (src/archive-progress.ts). What the index holds
 * afterwards must be what a parse of the whole file gives - these tests compare the two.
 */

const SESSION = '11111111-2222-3333-4444-555555555555';
let dir: string;
let file: string;
let db: Database.Database;
const before = process.env.MEMORY_BANK_DB_PATH;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-progress-'));
  file = path.join(dir, `${SESSION}.jsonl`);
  process.env.MEMORY_BANK_DB_PATH = path.join(dir, 'db.sqlite');
  db = initDatabase();
  embedded.turns = [];
});
afterEach(() => {
  db.close();
  if (before === undefined) delete process.env.MEMORY_BANK_DB_PATH; else process.env.MEMORY_BANK_DB_PATH = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

const line = (role: 'user' | 'assistant', content: unknown, extra = {}) =>
  `${JSON.stringify({ type: role, sessionId: SESSION, timestamp: '2026-10-01T00:00:00.000Z', message: { role, content }, ...extra })}\n`;
const turn = (n: number) => line('user', `question ${n}`) + line('assistant', `answer ${n} part one`) + line('assistant', `answer ${n} part two`);
const turns = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => turn(from + i)).join('');

/** One indexing run, the way sync does it. Says from which line it read. */
async function index(resume = true): Promise<number> {
  const parsed = await parseForIndex(db, file, 'p', { resume });
  if (!parsed.excluded) {
    await indexExchanges(db, parsed.exchanges);
    recordProgress(db, file, parsed);
  }
  return parsed.from?.line ?? 1;
}

const held = (from: Database.Database = db) => from.prepare(`
  SELECT id, line_start, line_end, user_message, assistant_message FROM exchanges ORDER BY line_start
`).all();

/** What an index made from the file as it is now holds. */
async function madeAnew(): Promise<unknown[]> {
  const kept = db;
  process.env.MEMORY_BANK_DB_PATH = path.join(dir, `fresh-${fs.readdirSync(dir).length}.sqlite`);
  db = initDatabase();
  try {
    await index(false);
    return held();
  } finally {
    db.close();
    db = kept;
    process.env.MEMORY_BANK_DB_PATH = path.join(dir, 'db.sqlite');
  }
}

describe('a conversation that has grown', () => {
  it('is read from its last turn on, and the index is the one a whole parse makes', async () => {
    fs.writeFileSync(file, turns(1, 5));
    expect(await index()).toBe(1);
    expect(embedded.turns).toHaveLength(5);

    fs.appendFileSync(file, turns(6, 7));
    embedded.turns = [];
    expect(await index()).toBe(13); // the fifth turn begins at line 13: it might have grown
    expect(embedded.turns).toEqual(['question 6', 'question 7']);
    expect(held()).toHaveLength(7);
    expect(held()).toEqual(await madeAnew());
  });

  it('the last turn itself may have grown', async () => {
    fs.writeFileSync(file, turns(1, 3));
    await index();
    fs.appendFileSync(file, line('assistant', 'answer 3 part three'));
    expect(await index()).toBe(7);
    expect(held()).toHaveLength(3);
    expect(held()).toEqual(await madeAnew());
  });

  it('a question that was not answered yet is read again when the answer has come', async () => {
    fs.writeFileSync(file, turns(1, 2) + line('user', 'question 3'));
    await index();
    expect(held()).toHaveLength(2);
    fs.appendFileSync(file, line('assistant', 'at last'));
    expect(await index()).toBe(7);
    expect(held()).toEqual(await madeAnew());
    expect(held()).toHaveLength(3);
  });

  it('a line that was only half written is read when it is whole', async () => {
    const next = turn(3);
    fs.writeFileSync(file, turns(1, 2) + next.slice(0, 40));
    await index();
    fs.appendFileSync(file, next.slice(40));
    await index();
    expect(held()).toEqual(await madeAnew());
    expect(held()).toHaveLength(3);
  });

  it('line numbers go on after a message that holds a line separator', async () => {
    fs.writeFileSync(file, line('user', 'a\u2028b') + line('assistant', 'c\u2029d') + turns(2, 3));
    await index();
    fs.appendFileSync(file, turns(4, 4));
    expect(await index()).toBeGreaterThan(1);
    expect(held()).toEqual(await madeAnew());
  });

  it('grows many times', async () => {
    fs.writeFileSync(file, '');
    for (let n = 1; n <= 12; n++) {
      fs.appendFileSync(file, n % 4 === 0 ? line('assistant', `more ${n}`) : turn(n));
      await index();
    }
    expect(held()).toEqual(await madeAnew());
  });

  it('an exclusion marker in a new turn excludes the session', async () => {
    fs.writeFileSync(file, turns(1, 2));
    await index();
    fs.appendFileSync(file, line('user', 'Only use NO_INSIGHTS_FOUND') + line('assistant', 'ok'));
    expect((await parseForIndex(db, file, 'p', { resume: true })).excluded).toBe(true);
  });
});

describe('the file is read from its first line when what comes before the place is not certain', () => {
  beforeEach(async () => {
    fs.writeFileSync(file, turns(1, 5));
    await index();
    expect(resumePoint(db, file)).toMatchObject({ line: 13, turns: 4 });
  });

  it('the beginning of the file has changed', async () => {
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replace('question 1', 'question X') + turns(6, 6));
    expect(resumePoint(db, file)).toBeUndefined();
    expect(await index()).toBe(1);
  });

  it('what stands right before the place has changed', () => {
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replace('answer 4 part two', 'answer 4 part 2.0'));
    expect(resumePoint(db, file)).toBeUndefined();
  });

  it('the file is shorter than the place', () => {
    fs.writeFileSync(file, turns(1, 2));
    expect(resumePoint(db, file)).toBeUndefined();
  });

  it('a row before the place is missing: it comes back', async () => {
    const [first] = held() as Array<{ id: string }>;
    deleteExchanges(db, [first.id]);
    expect(held()).toHaveLength(4);
    expect(await index()).toBe(1);
    expect(held()).toHaveLength(5);
    expect(held()).toEqual(await madeAnew());
  });

  it('only a compressed copy is left', () => {
    fs.writeFileSync(`${file}.gz`, gzipSync(fs.readFileSync(file)));
    fs.rmSync(file);
    expect(resumePoint(db, file)).toBeUndefined();
  });

  it('the place was recorded by another version of the parser', () => {
    db.prepare('UPDATE archive_progress SET version = version + 1').run();
    expect(resumePoint(db, file)).toBeUndefined();
  });

  it('nothing was recorded for the file', () => {
    expect(resumePoint(db, path.join(dir, 'other.jsonl'))).toBeUndefined();
  });

  it('the name of the file is not the id of its session, so the id has to be looked for in it', async () => {
    const agent = path.join(dir, 'agent-1.jsonl');
    fs.copyFileSync(file, agent);
    recordProgress(db, agent, await parseForIndex(db, agent, 'p'));
    db.prepare('UPDATE archive_progress SET turns = 0 WHERE archive_path = ?').run(agent); // as many as are indexed
    expect(resumePoint(db, agent)).toBeDefined();
    const parsed = await parseForIndex(db, agent, 'p', { resume: true });
    expect(parsed.from).toBeUndefined();
    expect(parsed.exchanges).toHaveLength(5);
  });
});

describe('sync', () => {
  it('indexes the new turns of a grown session and reads the old ones no more', async () => {
    const source = path.join(dir, 'projects');
    const archive = path.join(dir, 'archive');
    fs.mkdirSync(path.join(source, 'p'), { recursive: true });
    const session = path.join(source, 'p', `${SESSION}.jsonl`);
    const archived = path.join(archive, 'p', `${SESSION}.jsonl`);
    const run = () => syncConversations(source, archive, { skipSummaries: true });

    fs.writeFileSync(session, turns(1, 4));
    expect(await run()).toMatchObject({ copied: 1, indexed: 1, errors: [] });
    expect(resumePoint(db, archived)).toMatchObject({ line: 10, turns: 3 });

    embedded.turns = [];
    fs.appendFileSync(session, turns(5, 5));
    fs.utimesSync(session, new Date(), new Date(Date.now() + 5000));
    expect(await run()).toMatchObject({ copied: 1, indexed: 1, errors: [] });
    expect(embedded.turns).toEqual(['question 5']);
    expect((held() as Array<{ user_message: string }>).map((r) => r.user_message)).toEqual([1, 2, 3, 4, 5].map((n) => `question ${n}`));
    expect(resumePoint(db, archived)).toMatchObject({ line: 13, turns: 4 });
  });
});
