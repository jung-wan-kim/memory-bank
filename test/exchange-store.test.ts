/**
 * The database and the turns in it: src/schema.ts, src/db.ts, src/sql.ts, src/index-exchanges.ts, src/fact-vectors.ts, src/reembed-selector.ts.
 * monotonicity-ok: the lock, the deletion, the handle for reading and the orders of replacements are looked at in the properties of what uses them now.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import * as fc from 'fast-check';
import { afterEach, expect, it, vi } from 'vitest';
import { deleteExchanges, initDatabase, insertExchange, isExchangeCurrent, openReadOnlyDatabase, TOOL_INPUT_MAX_CHARS } from '../src/db.js';
import { EMBEDDED_CHARS, EMBEDDING_VERSION, exchangeText, modelVersion } from '../src/embedding-version.js';
import { fillFactVectors } from '../src/fact-vectors.js';
import { fillVectors, indexExchanges, repointQueuedExchangeSources } from '../src/index-exchanges.js';
import { passagesOfTurn } from '../src/passages.js';
import { WORKER_PROMPT_PREFIXES } from '../src/paths.js';
import { buildReembedPending } from '../src/reembed-selector.js';
import { ensureSchema, FACTS_ACTIVE_INDEX_REDROP_MS, rebuildTextIndex } from '../src/schema.js';
import { DELETE_BATCH_MAX_MS, DELETE_BATCH_PAUSE_MS, inBatches } from '../src/sql.js';
import type { ConversationExchange } from '../src/types.js';
import { dropVector, embeddingToVecBlob, getVecQuant } from '../src/vectors.js';
import { during, embedded, vectorOf } from './kit/embeddings.js';
import { explore, sharedDb } from './kit/interleave.js';
import { forAll } from './kit/property.js';
import { proves } from './kit/prove.js';
import { addFact, addTurn, day, one } from './kit/rows.js';
import { anyText } from './kit/transcript.js';
import { emptyDb, machine, REPO, tempDir } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));

type Db = Database.Database;
const copyOf = (db: Db, options?: Database.Options): Db => {
  const copy = new Database(db.serialize(), options);
  sqliteVec.load(copy);
  return copy;
};
/** A copy that writes down what is asked of it. */
const watched = (db: Db): { db: Db; log: string[] } => {
  const log: string[] = [];
  return { db: copyOf(db, { verbose: (sql) => { log.push(String(sql)); } }), log };
};

/** All the index says of its turns, without what differs between two ways to the same state (times and inner numbers). */
const turnsOf = (db: Db): Record<string, unknown[]> => ({
  turns: db.prepare('SELECT * FROM exchanges ORDER BY id').all().map((row) => ({ ...row as object, last_indexed: 0 })),
  calls: db.prepare('SELECT * FROM tool_calls ORDER BY id').all(),
  vectors: db.prepare('SELECT id, hex(embedding) AS bytes FROM vec_exchanges ORDER BY id').all(),
  passages: db.prepare(`SELECT o.exchange_id, o.version, o.answers, p.seq, p.role, p.char_start, p.char_end, hex(t.hash) AS text
    FROM passage_owners o LEFT JOIN passages p ON p.owner = o.n LEFT JOIN passage_texts t ON t.id = p.text_id ORDER BY 1, 4`).all(),
});
/** FTS5 compares the text index with the text of the turns. */
const checkTextIndex = (db: Db): void => { db.exec(`INSERT INTO exchanges_fts(exchanges_fts, rank) VALUES('integrity-check', 1)`); };

/** A turn as it grows: the index sees it with the first `k` parts of its answer, or in other words when the file was rewritten. */
interface Turn { question: string; parts: Array<{ text: string; tools: string[] }> }
interface Seen { turn?: number; k: number; other?: string }
const LONG = 'long'.repeat(EMBEDDED_CHARS / 4); // what comes after it is not embedded
const TURN: Turn = { question: 'q', parts: ['one', LONG, 'three'].map((text) => ({ text, tools: ['Bash'] })) };
const anyWords = fc.oneof(anyText.filter((text) => /\S/.test(text)), fc.constantFrom('half \uD83D', '\uDE00 of a character'));
const anyTurn: fc.Arbitrary<Turn> = fc.record({
  question: anyWords,
  parts: fc.array(fc.record({ text: fc.oneof(anyWords, fc.constant(LONG)), tools: fc.subarray(['Read', 'Bash']) }), { minLength: 3, maxLength: 3 }),
});
function stateOf({ question, parts }: Turn, { turn = 0, k, other }: Seen): ConversationExchange {
  const [lineStart, said] = [10 * turn + 1, parts.slice(0, k)];
  const id = `a:${lineStart}-${lineStart + k}`;
  const worded = (what: string, text: string): string => (other === what ? `in other words ${text}` : text);
  return {
    id, project: '-proj', timestamp: day(turn), sessionId: 'session-a', archivePath: '/archive/-proj/a.jsonl', lineStart, lineEnd: lineStart + k,
    userMessage: worded('question', question), assistantMessage: worded('answer', said.map((part) => part.text).join('\n\n')),
    assistantLines: [{ start: 0, line: lineStart + 1 }],
    toolCalls: said.flatMap((part) => part.tools)
      .map((toolName, n) => ({ id: `${id}:${n}`, exchangeId: id, toolName, isError: false, timestamp: day(0) })),
  };
}
const put = (db: Db, exchange: ConversationExchange, vector: number[] | null = null): boolean =>
  insertExchange(db, exchange, vector, undefined, passagesOfTurn(exchange));

afterEach(() => { delete during.embedding; });

const anySeen = fc.record({ turn: fc.nat(2), k: fc.nat(3), other: fc.constantFrom('', '', 'question', 'answer'), late: fc.boolean() });
forAll('however a conversation is indexed while it grows, the index is that of its last state', [
  fc.array(anyTurn, { minLength: 1, maxLength: 3 }), fc.array(anySeen, { minLength: 1, maxLength: 7 }),
], async (turns, steps) => {
  const [{ db, log }, fresh, began] = [watched(emptyDb()), emptyDb(), Date.now()];
  const known = new Map<number, Seen & { waits: boolean }>();
  const state = (turn: number, seen: Seen): ConversationExchange => stateOf(turns[turn], { ...seen, turn });
  const textOf = ({ userMessage, assistantMessage, toolCalls }: ConversationExchange): string =>
    exchangeText(userMessage, assistantMessage, toolCalls!.map((call) => call.toolName)).toWellFormed();
  for (const { late, ...seen } of steps) {
    const turn = seen.turn % turns.length;
    const [before, now, asked] = [known.get(turn), state(turn, seen), embedded.length];
    if (seen.k === 0) {
      expect(deleteExchanges(db, [before ? state(turn, before).id : 'nobody', now.id])).toBe(2);
      known.delete(turn);
      continue;
    }
    const isShorter = before?.other === seen.other && seen.k < before.k; // a transcript only grows: it was read earlier
    const isSame = before?.other === seen.other && seen.k === before.k && !before.waits;
    const outcome = isShorter ? 'superseded' : isSame ? 'unchanged' : 'indexed';
    expect(await indexExchanges(db, [now], { vectorsLater: late, codingAgent: known.size === 0 ? 'codex' : undefined }))
      .toEqual({ filtered: 0, indexed: 0, unchanged: 0, superseded: 0, [outcome]: 1 });
    if (isShorter) continue;
    const hasVector = before && !before.waits && textOf(state(turn, before)) === textOf(now);
    expect(embedded.length - asked).toBe(hasVector || late ? 0 : 1);
    known.set(turn, { ...seen, waits: late && !hasVector });
    // Its text is as every Node stores it, so that what is read later can be told from what was written.
    expect([isExchangeCurrent(db, now.id, now), (now.userMessage + now.assistantMessage).isWellFormed()]).toEqual([!known.get(turn)!.waits, true]);
  }
  expect(await fillVectors(db)).toBe([...known.values()].filter(({ waits }) => waits).length);
  const last = [...known].map(([turn, seen]) => state(turn, seen));
  await indexExchanges(fresh, last, { codingAgent: 'codex' });
  expect(turnsOf(db)).toEqual(turnsOf(fresh));
  expect(one(db, 'SELECT count(*) FROM exchanges WHERE last_indexed BETWEEN ? AND ?', began, Date.now())).toBe(last.length);
  checkTextIndex(db);
  const written = db.prepare('SELECT * FROM exchanges').all();
  expect((await indexExchanges(db, last)).unchanged).toBe(last.length);
  expect(db.prepare('SELECT * FROM exchanges').all()).toEqual(written);
  expect(log.filter((sql) => /^BEGIN(?! IMMEDIATE)|(FROM|UPDATE) facts\b/.test(sql))).toEqual([]); // the lock before the first look, and not for long
}, { runs: 100 });

it('a turn is written whole or not at all, and so is a text index in a new format', async () => {
  const start = emptyDb();
  start.exec(`DROP TABLE exchanges_fts; CREATE VIRTUAL TABLE exchanges_fts
    USING fts5(user_message, assistant_message, content='exchanges', content_rowid='rowid', tokenize='porter unicode61')`);
  put(start, stateOf(TURN, { k: 1 }), vectorOf('one'));
  const state = (db: Db): unknown => [turnsOf(db), one(db, `SELECT sql LIKE '%detail=column%' FROM sqlite_master WHERE name = 'exchanges_fts'`)];
  for (const write of [(db: Db) => put(db, stateOf(TURN, { k: 2 }), vectorOf('two')), rebuildTextIndex]) {
    const whole = copyOf(start);
    write(whole);
    const states = [start, whole].map(state);
    await explore({
      processes: [{ pid: 1, run: () => write(sharedDb()) }], db: start.serialize(),
      check: ({ db }) => db((d) => { expect(states).toContainEqual(state(d)); checkTextIndex(d); }),
    });
  }
});

const anyLong = fc.tuple(fc.integer({ min: -20, max: 5 }), fc.constantFrom('😀', '한', 'x'))
  .map(([more, last]) => ({ text: 'a'.repeat(TOOL_INPUT_MAX_CHARS + more) + last.repeat(9) }));
forAll('of the input of a tool the beginning is kept, valid, and how much is left out', [
  fc.oneof(fc.jsonValue(), anyLong).filter(Boolean),
], (toolInput) => {
  const [db, turn] = [emptyDb(), stateOf(TURN, { k: 1 })];
  put(db, { ...turn, toolCalls: [{ id: 't', exchangeId: turn.id, toolName: 'Bash', toolInput, isError: false, timestamp: day(0) }] });
  const [stored, whole] = [one(db, 'SELECT tool_input FROM tool_calls') as string, JSON.stringify(toolInput)];
  const [, kept, left = 0] = /^([^]*?)(?:…\[truncated: (\d+) more chars\])?$/.exec(stored)!;
  expect(whole.startsWith(kept) && kept.isWellFormed() && kept.length + Number(left) === whole.length).toBe(true);
  expect(kept.length).toBeGreaterThanOrEqual(Math.min(whole.length, TOOL_INPUT_MAX_CHARS - 1));
  expect(kept.length).toBeLessThanOrEqual(TOOL_INPUT_MAX_CHARS);
}, { runs: 200 });

const EXTRACTED = 'INSERT OR REPLACE INTO extraction_log (session_id, processed_at, extracted) VALUES (?, ?, ?)';
const aDayLater = (db: Db): number => {
  db.prepare('UPDATE exchange_repoints SET queued_at = 0').run();
  return repointQueuedExchangeSources(db);
};
it('whatever becomes of a turn while facts are taken from it, in the end facts name the row that is there, once', async () => {
  const [first, second] = [1, 2].map((k) => stateOf(TURN, { k }).id);
  const sources = [[first], ['other', first, 'last', second], [second, 'other']];
  const extract = (): void => { // in the order of fact-extractor.ts
    const db = sharedDb();
    const read = db.prepare('SELECT id FROM exchanges').pluck().all();
    db.prepare(EXTRACTED).run('session-a', day(0), -3);
    db.transaction(() => {
      db.prepare(`INSERT INTO facts (id, fact, source_exchange_ids, created_at, updated_at) VALUES ('f', 'a fact', ?, ?, ?)`)
        .run(JSON.stringify(read), day(3), day(3));
      db.prepare(EXTRACTED).run('session-a', day(0), 1);
    })();
  };
  const states = [{ k: 2 }, { k: 3 }, { k: 1, other: 'question' }]; // the first is there already, so these are the shorter ways as well
  const ways = states.flatMap((a) => states.map((b) => [a, b]));
  for (const before of [null, -3, 5]) for (const way of ways) { // facts were never taken from the session, are right now, or have been
    const start = emptyDb();
    if (before !== null) start.prepare(EXTRACTED).run('session-a', day(0), before);
    for (const k of [1, 2]) put(start, stateOf(TURN, { k }));
    const facts = sources.map((list, i) => addFact(start, { fact: `fact ${i}`, sources: list, at: day(i) }));
    start.prepare(`INSERT INTO fact_revisions VALUES ('r', ?, 'old', 'new', NULL, ?, ?)`).run(facts[0], first, day(0));
    const index = (): void => way.forEach((seen) => {
      put(sharedDb(), stateOf(TURN, seen));
      repointQueuedExchangeSources(sharedDb());
    });
    await explore({
      processes: [{ pid: 1, run: extract }, { pid: 2, run: index }], db: start.serialize(),
      atEnd: ({ db }) => db((d) => {
        const there = one(d, 'SELECT id FROM exchanges') as string;
        const right = [...sources, [first]].map((list) => JSON.stringify([...new Set(list.map((id) => (id.startsWith('a:') ? there : id)))]));
        const named = (): unknown[] => d.prepare('SELECT source_exchange_ids FROM facts ORDER BY updated_at').pluck().all();
        repointQueuedExchangeSources(d);
        if (before === -3) expect(named()).toEqual(right); // the next run is enough when it was known that facts are being taken
        aDayLater(d);
        expect([...named(), one(d, 'SELECT source_exchange_id FROM fact_revisions')]).toEqual([...right, there]);
        expect([aDayLater(d), one(d, 'SELECT count(*) FROM exchange_repoints')]).toEqual([0, 0]);
      }),
    });
  }
});

forAll('what takes long is done in short transactions with room between them', [
  fc.nat(12), fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 900 }),
], (count, maxItems, costOfOne) => {
  const [db, items, batches, waits] = [emptyDb(), Array.from({ length: count }, (_, i) => i), [[]] as number[][], [] as number[]];
  let clock = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  vi.spyOn(Atomics, 'wait').mockImplementation(((...[, , , ms]: number[]) => { waits.push(ms); return 'timed-out'; }) as never);
  const write = (item: number): void => {
    clock += costOfOne;
    if (db.inTransaction) batches.at(-1)!.push(item);
  };
  expect(inBatches(db, items, write, { maxItems, onBatch: () => { if (!db.inTransaction) batches.push([]); } })).toBe(count);
  expect(batches.flat()).toEqual(items);
  const most = Math.min(maxItems, Math.ceil(DELETE_BATCH_MAX_MS / costOfOne));
  expect(batches.slice(0, -1).filter(({ length }) => length < 1 || length > most)).toEqual([]);
  expect(waits).toEqual(batches.slice(2).map(() => DELETE_BATCH_PAUSE_MS));
}, { runs: 100 });
proves('a process that waits for the lock finds it free between two of them, long before it gives up', ({ Int, And, Or, Implies }) => {
  // SQLite looks again at most 100 ms after the last time (sqliteDefaultBusyCallback), and gives up after 5 s.
  const [batch, look] = [Int.const('batch'), Int.const('look')];
  const looks = Array.from({ length: Math.ceil((DELETE_BATCH_MAX_MS + DELETE_BATCH_PAUSE_MS) / 100) + 1 }, (_, n) => look.add(100 * n));
  const isFree = (at: typeof look) => And(at.ge(batch), at.lt(batch.add(DELETE_BATCH_PAUSE_MS)), at.lt(5000));
  return Implies(And(batch.ge(0), batch.le(DELETE_BATCH_MAX_MS), look.ge(0), look.le(100)), Or(...looks.map(isFree)));
});

const anyStatement = fc.constantFrom(
  `INSERT OR REPLACE INTO exchanges (id, project, timestamp, user_message, assistant_message, archive_path, line_start, line_end)
    VALUES (@id, '-p', 't', @text, @text, '/f', 1, 2)`,
  'UPDATE exchanges SET assistant_message = @text WHERE id = @id', 'DELETE FROM exchanges WHERE id = @id AND length(@text) > 0',
  'UPDATE exchanges SET embedding = NULL, embedding_version = 7, session_id = @text WHERE id = @id',
);
forAll('whatever other programs do to the turns, the text index and the passages follow, whether the index had been built or not', [
  fc.boolean(), fc.array(fc.tuple(anyStatement, fc.constantFrom('x', 'y', 'z'), anyWords), { maxLength: 8 }),
], (built, steps) => {
  const db = emptyDb();
  for (const id of ['x', 'y']) addTurn(db, { id, userMessage: `question ${id}` });
  if (!built) db.exec(`INSERT INTO exchanges_fts(exchanges_fts) VALUES('delete-all')`); // as it is when the turns are older than it
  db.pragma('recursive_triggers = ON');
  const inside = (): unknown => db.prepare('SELECT * FROM exchanges_fts_data').all();
  for (const [sql, id, text] of steps) {
    const before = inside();
    const { changes } = db.prepare(sql).run({ id, text });
    if (/session_id/.test(sql)) expect(inside()).toEqual(before);
    if (changes > 0 && /^(INSERT|DELETE)/.test(sql)) expect(one(db, 'SELECT 1 FROM passage_owners WHERE exchange_id = ?', id)).toBeUndefined();
    expect(one(db, 'SELECT count(*) FROM passages WHERE owner NOT IN (SELECT n FROM passage_owners)')).toBe(0);
  }
  if (built) checkTextIndex(db);
  expect(rebuildTextIndex(db)).toBe(one(db, 'SELECT count(*) FROM exchanges'));
  checkTextIndex(db);
}, { runs: 120 });

const V = EMBEDDING_VERSION;
const isStale = (version: number): boolean => version < V || (version > V && version > 999); // one of a later release stays
const anyRow = fc.record({
  text: fc.constantFrom('one', 'two', '하나 둘', `${WORKER_PROMPT_PREFIXES[0]} x`), kr: fc.constantFrom(null, '', '사실 하나'),
  version: fc.constantFrom(0, V - 1, V, V + 1, 999, 1000, 700_000), vector: fc.nat(3).map(Boolean), krVector: fc.boolean(), exact: fc.nat(3).map(Boolean), active: fc.nat(3).map(Boolean), half: fc.boolean(),
});
/** What another process does while the model works on the `at`-th text: to the row it is of, or to another one. */
const anyChange = fc.option(fc.record({
  at: fc.nat(4), row: fc.option(fc.nat(5), { nil: undefined, freq: 2 }), how: fc.constantFrom(...(['text', 'text', 'gone', 'later'] as const)),
}), { nil: undefined, freq: 4 });
interface Row { embedding_version: number; embedding: Buffer | null; is_active: number; [text: string]: unknown }

forAll('a run gives every turn and every active fact that needs one the vector of its text, and changes nothing else', [
  fc.constantFrom('exchanges', 'facts'), fc.array(anyRow, { maxLength: 6 }), anyChange,
], async (kind, rows, change) => {
  const [{ db, log }, isTurns] = [watched(emptyDb()), kind === 'exchanges'];
  const [tables, fill] = isTurns ? [['vec_exchanges'], fillVectors] : [['vec_facts', 'vec_facts_kr'], fillFactVectors];
  const update = (id: string, what: string): void => { db.prepare(`UPDATE ${kind} SET ${what} WHERE id = ?`).run(id); };
  const write = (n: number, userMessage: string): string => addTurn(db, {
    id: `t${n}`, userMessage, archivePath: '/f', lineStart: n, timestamp: day(n), vector: vectorOf('something else'),
    toolCalls: ['Write', 'Bash'].map((toolName, i) => ({ id: `t${n}:${1 - i}`, exchangeId: `t${n}`, toolName, isError: false, timestamp: day(0) })),
  });
  const ids = rows.map(({ text, kr, version, vector, krVector, exact, active, half }, n) => {
    const id = isTurns ? write(n, text) : addFact(db, { fact: `${text} ${n}`, kr, near: 'something else', krVector });
    update(id, `embedding_version = ${version}, ${isTurns ? 'last_indexed = 5' : `is_active = ${active}${exact ? '' : ', embedding = NULL'}`}`);
    if (!vector) dropVector(db, tables[0], id);
    // Half of a character as an older version stored it on Node 22: what is read is not what is there.
    if (half) db.prepare(`UPDATE ${kind} SET ${isTurns ? 'user_message' : 'fact'} = CAST(? AS TEXT) WHERE id = ?`).run(Buffer.concat([Buffer.from(`${text} ${n}`), Buffer.of(0xED, 0xA0, 0xBD)]), id);
    return id;
  });

  const vectorsOf = (id: string): unknown[] => tables.map((table) => one(db, `SELECT embedding FROM ${table} WHERE id = ?`, id));
  const rowOf = (id: string): Row | undefined => db.prepare(`SELECT * FROM ${kind} WHERE id = ?`).get(id) as Row | undefined;
  const textsOf = (row: Row): string[] =>
    (isTurns ? [exchangeText(`${row.user_message}`, `${row.assistant_message}`, ['Write', 'Bash'])] : [row.fact, row.fact_kr]) as string[];
  const needed: string[] = [];
  /** What a row has to have in the end, going by what it has now. */
  const goal = (id: string): unknown[] => {
    const [now, row] = [vectorsOf(id), rowOf(id)];
    if (!row || (isTurns ? String(row.user_message).startsWith(WORKER_PROMPT_PREFIXES[0]) : !row.is_active)) return now;
    const isWhole = now[0] && (isTurns || (row.embedding && (!row.fact_kr || now[1])));
    if (isWhole && !isStale(row.embedding_version)) return now;
    needed.unshift(textsOf(row)[0]);
    return textsOf(row).map((text, i) => (text ? embeddingToVecBlob(vectorOf(text), getVecQuant(db, tables[i])) : undefined));
  };
  const ways = {
    text: (id: string) => {
      if (isTurns) write(ids.indexOf(id), 'changed');
      update(id, `embedding_version = 1, ${isTurns ? 'last_indexed = 5' : `fact_kr = '바뀐 문장'`}`);
    },
    gone: (id: string) => { if (isTurns) deleteExchanges(db, [id]); else update(id, 'is_active = 0'); },
    later: (id: string) => update(id, `embedding_version = ${V + 1}`),
  };
  const goals = new Map(ids.map((id) => [id, goal(id)]));
  let asked = 0;
  embedded.length = 0;
  during.embedding = (text) => {
    if (!change || asked++ !== change.at) return;
    const id = change.row === undefined ? ids.find((it) => textsOf(rowOf(it)!).includes(text)) : ids[change.row];
    if (!id) return;
    ways[change.how](id);
    goals.set(id, goal(id));
  };
  await fill(db);
  if (!change && isTurns) expect(embedded).toEqual(needed); // newest first, and as it was first embedded
  delete during.embedding;
  await fill(db);
  expect(await fill(db)).toBe(0);
  expect(new Map(ids.map((id) => [id, vectorsOf(id)]))).toEqual(goals);
  if (isTurns) expect(one(db, 'SELECT count(*) FROM exchanges WHERE last_indexed <> 5')).toBe(0);
  expect(log.filter((sql) => /^BEGIN(?! IMMEDIATE)/.test(sql))).toEqual([]);
}, { runs: 600 });

forAll('a prompt of a worker is known by its beginning, whatever characters are in it', [
  fc.string({ unit: 'grapheme', minLength: 1, maxLength: 5 }), fc.string({ unit: 'grapheme', maxLength: 5 }), fc.boolean(),
], (prefix, rest, isPrompt) => {
  const db = emptyDb();
  const text = isPrompt ? prefix + rest : rest;
  addTurn(db, { userMessage: text });
  const { clause, params } = buildReembedPending(V + 1, [prefix]);
  expect(one(db, `SELECT count(*) FROM exchanges e WHERE ${clause}`, ...params)).toBe(text.startsWith(prefix) ? 0 : 1);
}, { runs: 200, examples: [['😀', 'x', true], ['😀', 'x', false]] });

const anyNames = fc.uniqueArray(fc.string({ maxLength: 40 }), { minLength: 200, maxLength: 200 });
forAll('every model has a number of its own, and no other one has that of a release', [anyNames], (names) => {
  const numbers = names.map(modelVersion);
  expect(new Set(numbers).size).toBe(names.length);
  expect(numbers.every((n) => Number.isSafeInteger(n) && n >= 1000)).toBe(true);
  expect(names.map(modelVersion)).toEqual(numbers);
}, { runs: 20, examples: [[['BAAI/mxbai-embed-large', 'sentence-transformers/arctic-embed-small-multilingual', 'constructor', '__proto__']]] });

it('vectors with the same number are of the same texts', () => {
  const texts = [exchangeText('u', 'a'), exchangeText('u', 'a', ['Read', 'Bash']), exchangeText('x'.repeat(EMBEDDED_CHARS - 9), 'a', ['Bash'])];
  const print = createHash('sha256').update(texts.join('|')).digest('hex').slice(0, 16);
  expect([EMBEDDING_VERSION, print], 'Something else is embedded of a turn now. Give the model another number, so that every vector is made anew, and put both here').toEqual([3, 'cbdac9a1a96ae656']);
});

const today = emptyDb();
const schemaOf = (db: Db): unknown => ({
  made: (db.prepare(`SELECT name, sql FROM sqlite_master WHERE type <> 'table' OR sql LIKE '%VIRTUAL%' OR name LIKE 'passage%' ORDER BY name`)
    .raw().all() as string[][]).filter(([name]) => name !== 'idx_exchanges_path_line').map(([name, sql]) => [name, sql?.replace(/\s+/g, '')]),
  columns: db.prepare(`SELECT m.name, c.name, c.type, c."notnull", c.dflt_value, c.pk FROM sqlite_master m, pragma_table_info(m.name) c
    WHERE m.sql LIKE 'CREATE TABLE%' ORDER BY 1, 2`).raw().all(),
  version: db.pragma('user_version'),
});
const statements = (sql: string): string[] => today.prepare(sql).pluck().all() as string[];
const DROP_INDEXES = statements(`SELECT 'DROP ' || upper(type) || ' ' || name FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL`);
const DROP_COLUMNS = statements(`SELECT 'ALTER TABLE ' || m.name || ' DROP COLUMN ' || c.name FROM sqlite_master m, pragma_table_info(m.name) c
  WHERE m.name IN ('exchanges', 'tool_calls', 'facts', 'extraction_log') AND c.pk = 0 AND (c."notnull" = 0 OR c.dflt_value NOT NULL)`);
const DROP_TABLES = ['exchanges_fts', 'vec_facts', 'fts_meta', 'exchange_repoints', 'vec_int8_scale',
  'passages', 'passages_fts', 'passage_owners', 'passage_texts'].map((table) => `DROP TABLE ${table}`);
/** A database of an older version: without some of the tables, columns, indexes and triggers, or with other ones. */
const anyOlder = fc.record({
  indexes: fc.subarray(DROP_INDEXES), columns: fc.subarray(DROP_COLUMNS), tables: fc.subarray(DROP_TABLES),
  hasOldTrigger: fc.boolean(), turns: fc.nat(2), isRestored: fc.boolean(),
  relations: fc.array(fc.tuple(fc.constantFrom('SUPPORTS', 'CONTRADICTS', 'INFLUENCES'), fc.boolean()), { maxLength: 6 }),
}).map(({ indexes, columns, tables, hasOldTrigger, turns, isRestored, relations }) => {
  const db = emptyDb();
  for (let i = 0; i < turns; i++) addTurn(db, { userMessage: `question ${i}` });
  if (isRestored) db.exec('UPDATE exchanges SET rowid = rowid + 1000; UPDATE exchanges SET rowid = rowid - 999'); // a dump numbers them anew
  const [a, b] = [addFact(db, { fact: 'a' }), addFact(db, { fact: 'b' })];
  const always = ['DROP INDEX idx_ontology_relations_triple', 'DROP TRIGGER exchanges_fts_au'];
  for (const statement of new Set([...(columns.length > 0 ? DROP_INDEXES : indexes), ...always, ...columns, ...tables])) db.exec(statement);
  if (hasOldTrigger) db.exec('CREATE TRIGGER exchanges_fts_au AFTER UPDATE ON exchanges BEGIN SELECT 1; END');
  const relate = db.prepare('INSERT INTO ontology_relations (id, source_fact_id, relation_type, target_fact_id) VALUES (?, ?, ?, ?)');
  for (const [i, [type, isBack]] of relations.entries()) relate.run(`r${i}`, isBack ? b : a, type, isBack ? a : b);
  db.pragma('user_version = 0');
  return db;
});
const isWhole = (db: Db): void => {
  expect(schemaOf(db)).toEqual(schemaOf(today));
  const missing = one(db, 'SELECT count(*) FROM exchanges WHERE rowid NOT IN (SELECT id FROM exchanges_fts_docsize)');
  expect(one(db, `SELECT value FROM fts_meta WHERE key = 'exchanges_fts_built'`)).toBe(missing ? '0' : '1');
  if (!missing) checkTextIndex(db);
  else expect(one(db, 'SELECT count(*) FROM exchanges_fts_docsize')).toBe(0); // it can be about other rows
};

forAll('an older database gets all of the schema, keeps its rows, and is only read from then on', [anyOlder], (older) => {
  const { db, log } = watched(older);
  const relations = db.prepare('SELECT source_fact_id || relation_type || target_fact_id, id FROM ontology_relations ORDER BY rowid DESC').raw().all();
  const turns = db.prepare('SELECT id, user_message FROM exchanges').raw().all() as string[][];
  const hasTurnIndex = (): boolean => one(db, `SELECT 1 FROM sqlite_master WHERE name = 'idx_exchanges_path_line'`) === 1;
  const isExpected = hasTurnIndex() || turns.length === 0; // it is made while there are no turns: later it takes minutes
  ensureSchema(db);
  expect(hasTurnIndex()).toBe(isExpected);
  expect(log.filter((sql) => /^BEGIN/.test(sql))).toEqual(['BEGIN IMMEDIATE']);
  isWhole(db);
  expect(db.prepare('SELECT id, user_message FROM exchanges').raw().all()).toEqual(turns);
  const first = new Map(relations as Array<[string, string]>); // of each kind between two facts
  expect(db.prepare('SELECT id FROM ontology_relations ORDER BY id').pluck().all()).toEqual([...first.values()].sort());
  ensureSchema(copyOf(db, { readonly: true })); // throws when it writes
  deleteExchanges(db, turns.map(([id]) => id), 1, { pauseMs: 0 }); // throws when the text index is about other rows
}, { runs: 80 });

forAll('any number of processes can open it at once', [anyOlder], async (db) => {
  const opener = (pid: number) => ({ pid, run: () => ensureSchema(sharedDb()) });
  await explore({ processes: [opener(1), opener(2)], db: db.serialize(), crashes: 1, atEnd: (view) => { if (view.done.size > 0) view.db(isWhole); } });
}, { runs: 5 });

it('a database that is up to date opens at once while another process writes, and what older versions put back waits', () => {
  const { dbFile } = machine();
  expect(openReadOnlyDatabase()).toBeNull();
  const maker = new Database(dbFile);
  maker.exec('BEGIN IMMEDIATE'); // another process is just making it: SQLite refuses the change to WAL at once then
  vi.spyOn(Atomics, 'wait').mockImplementation((() => { if (maker.inTransaction) maker.exec('COMMIT'); return 'timed-out'; }) as never);
  const db = initDatabase();
  addTurn(db, { project: '-Users-me-app', cwd: '/Users/me/app' });
  addFact(db, { fact: 'f' });
  // When this version dropped the index the last time, as far as it is written down, in ms from now.
  for (const isLocked of [true, false]) for (const dropped of [null, NaN, 3_600_000, -1000, -FACTS_ACTIVE_INDEX_REDROP_MS - 1000]) {
    db.exec(`DROP INDEX IF EXISTS idx_facts_active; CREATE INDEX idx_facts_active ON facts(is_active); DELETE FROM fts_meta WHERE key LIKE 'idx%';
      UPDATE facts SET scope_project = '-Users-me-app'`);
    if (dropped !== null) db.prepare('INSERT INTO fts_meta VALUES (?, ?)').run('idx_facts_active_dropped_at', String(Date.now() + dropped));
    if (isLocked) db.exec('BEGIN IMMEDIATE');
    const started = Date.now();
    const [other, reader] = [initDatabase(), openReadOnlyDatabase()!];
    expect(one(reader, 'SELECT fact FROM facts')).toBe('f');
    expect(Date.now() - started).toBeLessThan(2000); // a wait takes 5 s
    if (isLocked) db.exec('ROLLBACK');
    expect(() => reader.exec('DELETE FROM facts')).toThrow(/readonly/);
    const settings = ['busy_timeout', 'journal_size_limit', 'recursive_triggers'].map((what) => other.pragma(what, { simple: true }));
    expect(settings).toEqual([5000, 64 * 1024 * 1024, 1]);
    const isIndexed = one(other, `SELECT count(*) FROM sqlite_master WHERE name = 'idx_facts_active'`);
    expect([dropped, isIndexed]).toEqual([dropped, isLocked || dropped === -1000 ? 1 : 0]);
    expect(one(other, 'SELECT scope_project FROM facts')).toBe(isLocked ? '-Users-me-app' : '/Users/me/app');
    for (const handle of [other, reader]) handle.close();
  }
  db.close();
});

it('a database can be made by several processes at once, opened with every journal that SQLite has, or be in memory, and nothing that runs the model is loaded for it', async () => {
  const [{ dbFile }, cwd, folder] = [machine(), tempDir('memory'), tempDir('journals')];
  const held = ['delete', 'truncate', 'persist', 'memory', 'off', 'wal'].map((journal) => {
    const db = new Database(path.join(folder, journal));
    db.pragma(`journal_mode = ${journal}`);
    return db.exec('CREATE TABLE of_somebody (x)');
  });
  const make = `const { initDatabase } = await import(${JSON.stringify(path.join(REPO, 'dist/db.js'))}); while (Date.now() < ${Date.now() + 1500});
    const db = initDatabase(); console.log(db.pragma('journal_mode', { simple: true }), process.report.getReport().sharedObjects.filter((file) => /onnx/.test(file)).length); db.close();`;
  const run = (file: string): Promise<string> => new Promise((done) => {
    const env = { ...process.env, MEMORY_BANK_DB_PATH: file };
    execFile(process.execPath, ['--input-type=module', '-e', make], { env, cwd, timeout: 20_000 }, (_, out, err) => done(out + err));
  });
  expect(await Promise.all([...Array(6).fill(dbFile), ...held.map((db) => db.name), ':memory:'].map(run))).toEqual([...Array(12).fill('wal 0\n'), 'memory 0\n']);
  expect(fs.readdirSync(cwd)).toEqual([]);
  isWhole(initDatabase());
});
