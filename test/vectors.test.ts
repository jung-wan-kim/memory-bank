/**
 * Vectors: how they are stored (src/vectors.ts), kept in order and given another format
 * (src/vec-compact.ts, src/vec-migrate-guard.ts, src/db-maintenance.ts and the commands in scripts/).
 * monotonicity-ok: a table that cannot be compacted, a conversion that is cut off and the statistics are parts of the properties below now.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { analyzeFactTables, reconcileFactVectors } from '../src/db-maintenance.js';
import { initDatabase } from '../src/db.js';
import { EMBEDDING_VERSION } from '../src/embedding-version.js';
import { fillVectors } from '../src/index-exchanges.js';
import { BASELINE_MARGIN } from '../src/inject-select.js';
import { compactSparseVecTables, convertVecTable, vecTableFill } from '../src/vec-compact.js';
import { judgeProcess, VEC_SCALE_MIN_VERSION } from '../src/vec-migrate-guard.js';
import {
  distanceTo, dropVector, embeddingToVecBlob, FACT_VEC_INT8_SCALE, factVecTableDdl, floatsOf, getVecQuant, nearest, putVector, storedVector, VEC_INT8_SCALE, type VecQuant,
} from '../src/vectors.js';
import { vectorOf } from './kit/embeddings.js';
import { explore, sharedDb } from './kit/interleave.js';
import { everyOf, forAll } from './kit/property.js';
import { proves } from './kit/prove.js';
import { addFact, addTurn, one } from './kit/rows.js';
import { emptyDb, machine, type Machine, putFile, runNode, tempDir } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));

type Db = Database.Database;
const FLOATS: VecQuant = { dtype: 'float32', scale: 1 };
const BYTES: VecQuant = { dtype: 'int8', scale: FACT_VEC_INT8_SCALE };
const COARSE: VecQuant = { dtype: 'int8', scale: VEC_INT8_SCALE };
const hexOf = (vector: ArrayLike<number>, format: VecQuant): string => embeddingToVecBlob(vector, format).toString('hex').toUpperCase();
const vectorsIn = (db: Db, table: string): Map<string, string> =>
  new Map(db.prepare(`SELECT id, hex(embedding) FROM ${table} ORDER BY id`).raw().all() as Array<[string, string]>);
/** A table of floats, as databases from before had them. */
const asFloats = (db: Db, table: string): void => { db.exec(`DROP TABLE ${table}; ${factVecTableDdl(table, 'FLOAT')}`); };

proves('at the scale of the facts no component is cut off, and no difference is too large to be squared', ({ Real, Int, And, Implies }) => {
  const [x, y, a, b] = [Real.const('x'), Real.const('y'), Int.const('a'), Int.const('b')];
  const isWithin = (value: typeof x, most: string) => And(value.le(most), value.ge(`-${most}`));
  const isComponent = (value: typeof x) => isWithin(value, '0.21'); // none of a vector of this model has ever been larger than 0.2057
  const rounds = (byte: typeof a, value: typeof x) => isWithin(value.mul(FACT_VEC_INT8_SCALE).sub(byte), '1/2');
  return Implies(And(isComponent(x), isComponent(y), rounds(a, x), rounds(b, y)), And(a.le(127), a.ge(-127), a.sub(b).le(181), a.sub(b).ge(-181)));
});
const anyBytes = fc.array(fc.integer({ min: -90, max: 91 }), { minLength: 384, maxLength: 384 });
forAll('and sqlite-vec is right about the distance of bytes that differ by no more than that', [anyBytes], (near) => {
  const far = near.map((x) => (x > 0 ? -90 : 91));
  const measured = one(emptyDb(), 'SELECT vec_distance_l2(vec_int8(?), vec_int8(?))', ...[near, far].map((v) => Buffer.from(Int8Array.from(v))));
  expect(measured).toBeCloseTo(Math.hypot(...near.map((x, i) => x - far[i])), 2);
}, { runs: 60 });
it('what the vectors are asked has an empty answer only when there is no such table: a failure is tried once more, and then told', () => {
  const failing = (db: Db, times: number): void => {
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => { if (times-- > 0) throw new Error('disk I/O error'); return prepare(sql); }) as typeof db.prepare;
  };
  const FAULTS: Array<[string, (db: Db) => unknown, 'nothing' | 'as ever' | RegExp]> = [
    ['no table', (db) => db.exec('DROP TABLE vec_facts'), 'nothing'], ['it is closed', (db) => db.close(), /not open/],
    ['a scale that cannot be', (db) => db.exec(`CREATE TABLE IF NOT EXISTS vec_int8_scale (table_name TEXT, scale REAL); INSERT INTO vec_int8_scale VALUES ('vec_facts', -1)`), /invalid scale/],
    ['it fails once', (db) => failing(db, 1), 'as ever'], ['it fails', (db) => failing(db, 99), /disk/],
  ];
  const vector = vectorOf('another fact');
  for (const [what, fault, expected] of FAULTS) {
    for (const ask of [nearest, distanceTo, storedVector] as Array<(...args: unknown[]) => unknown>) {
      const db = emptyDb();
      const id = addFact(db, { fact: 'a fact' });
      const args = ask === nearest ? [db, 'vec_facts', vector, 3] : [db, 'vec_facts', id, vector];
      const right = ask(...args);
      expect(right).toBeTruthy();
      fault(db);
      if (expected instanceof RegExp) expect(() => ask(...args), `${ask.name}: ${what}`).toThrow(expected);
      else expect(ask(...args), `${ask.name}: ${what}`).toEqual(expected === 'as ever' ? right : ask === nearest ? [] : null);
    }
  }
});
proves('rounding cannot move a similarity across the margin of the injection', ({ Real, And, Implies }) => {
  // Two rounded vectors differ from the exact ones by 1/scale at most in each of 384 numbers, so their distance does by the root of that.
  const [exact, rounded, off] = [Real.const('exact'), Real.const('rounded'), String(Math.sqrt(384) / FACT_VEC_INT8_SCALE)];
  const [change, limit] = [exact.mul(exact).sub(rounded.mul(rounded)), 2 * BASELINE_MARGIN];
  const isAlike = exact.le(String(Math.sqrt(2 * (1 - 0.7)))); // what is less alike than 0.7 is never shown
  const isNear = And(exact.ge(0), rounded.ge(0), rounded.sub(exact).le(off), exact.sub(rounded).le(off));
  return Implies(And(isAlike, isNear), And(change.le(String(limit)), change.ge(String(-limit))));
});

const [SLOTS, ROWS] = [1024, 4500];
/** The table of the turns has a column that is not ours, and the one of the categories is not there. */
const crowded = emptyDb();
crowded.exec(`DROP TABLE vec_categories; DROP TABLE vec_exchanges;
  CREATE VIRTUAL TABLE vec_exchanges USING vec0(id TEXT PRIMARY KEY, embedding int8[384], +note TEXT)`);
crowded.transaction(() => {
  const add = crowded.prepare('INSERT INTO vec_facts (id, embedding) VALUES (?, vec_int8(?))');
  for (let i = 0; i < ROWS; i++) add.run(`f${i}`, Buffer.from(Int8Array.from({ length: 384 }, (_, n) => ((i * 31 + n * 17) % 61) - 30)));
  crowded.exec(`INSERT INTO vec_exchanges (id, embedding, note) SELECT id, vec_int8(embedding), 'n' FROM vec_facts;
    DELETE FROM vec_exchanges WHERE id NOT LIKE '%9'`);
})();
const crowdedBytes = crowded.serialize();
forAll('a sparse table loses its empty slots and nothing else, a chunk at a time, whatever becomes of the others', [
  fc.array(fc.nat(100), { minLength: 5, maxLength: 5 }), fc.nat(30),
], (kept, rewritten) => {
  const log: string[] = [];
  const db = new Database(crowdedBytes, { verbose: (sql) => { log.push(String(sql)); } });
  sqliteVec.load(db);
  const isKept = (i: number): boolean => (i * 7919) % 100 < kept[Math.floor(i / SLOTS)];
  db.transaction(() => { for (let i = 0; i < ROWS; i++) if (!isKept(i)) dropVector(db, 'vec_facts', `f${i}`); })();
  for (let i = 0; i < rewritten; i++) putVector(db, 'vec_facts', `f${i * 3}`, vectorOf(`${i}`));
  const state = (): unknown => [
    vectorsIn(db, 'vec_facts'), db.prepare('SELECT id FROM vec_facts_rowids ORDER BY id').pluck().all(),
    nearest(db, 'vec_facts', vectorOf('1 2 3'), 5).map(({ distance }) => distance),
  ];
  const [before, fill] = [state(), vecTableFill(db, 'vec_facts')!];
  const isSparse = fill.ratio < 0.8 && fill.slots - fill.rows >= SLOTS;
  log.length = 0;
  expect(compactSparseVecTables(db, { pauseMs: 0 })).toMatchObject([
    { table: 'vec_exchanges', action: 'failed', error: expect.stringMatching(/unsupported vec0 schema/) },
    { table: 'vec_facts', action: isSparse ? 'compacted' : 'skipped' }, { table: 'vec_facts_kr', action: 'skipped' },
    { table: 'vec_categories', action: 'skipped', reason: 'absent' },
  ]);
  const moved = log.join('\n').split(/^BEGIN IMMEDIATE$/m).slice(1).map((sql) => sql.match(/^DELETE FROM vec_facts /gm)?.length ?? 0);
  expect(isSparse ? moved.every((n) => n <= SLOTS) : moved.length === 0).toBe(true);
  expect(state()).toEqual(before);
  const { rows, slots } = vecTableFill(db, 'vec_facts')!;
  expect(slots).toBeLessThanOrEqual(Math.max(1.25 * rows, rows + SLOTS - 1));
}, { runs: 10 });

it('a table that gets another format holds every vector as it is by then, whatever others do and whoever dies', async () => {
  const rewrite = (db: Db): void => {
    for (const [id, text] of [['a', 'again'], ['a', ''], ['a', 'at last'], ['c', 'new']]) {
      db.transaction(() => (text ? putVector(db, 'vec_exchanges', id, vectorOf(text)) : dropVector(db, 'vec_exchanges', id))).immediate();
    }
  };
  const search = (db: Db): void => {
    const [first, ...others] = nearest(db, 'vec_exchanges', vectorOf('b'), 3);
    expect([first.id, first.distance < 0.1, others.length]).toEqual(['b', true, 1]);
  };
  for (const [from, write] of [[FLOATS, rewrite], [FLOATS, fillVectors], [FLOATS, search], [COARSE, search]] as const) {
    const start = emptyDb();
    if (from === FLOATS) asFloats(start, 'vec_exchanges');
    for (const id of ['a', 'b']) {
      addTurn(start, { id, userMessage: id, assistantMessage: 'x' });
      putVector(start, 'vec_exchanges', id, vectorOf(id));
    }
    start.exec('UPDATE exchanges SET embedding_version = 0');
    const alone = new Database(start.serialize());
    sqliteVec.load(alone);
    await write(alone);
    const vectors = [...vectorsIn(alone, 'vec_exchanges').keys()].map((id) => [id, storedVector(alone, 'vec_exchanges', id)!] as const);
    const numbersOf = (stored: Buffer): ArrayLike<number> => (from === FLOATS ? floatsOf(stored) : Array.from(new Int8Array(stored), (x) => x / from.scale));
    const convert = (): number => convertVecTable(sharedDb(), 'vec_exchanges', BYTES, (stored) => embeddingToVecBlob(numbersOf(stored), BYTES));
    const { states } = await explore({
      processes: [{ pid: 1, run: convert }, { pid: 2, run: () => write(sharedDb()) }], db: start.serialize(), crashes: 1,
      atEnd: ({ db, done }) => db((d) => {
        const format = getVecQuant(d, 'vec_exchanges');
        if (done.has(1)) expect(format).toEqual(BYTES);
        if (done.has(2)) expect(vectorsIn(d, 'vec_exchanges')).toEqual(new Map(vectors.map(([id, numbers]) => [id, hexOf(numbers, format)])));
      }),
    });
    expect(states).toBeGreaterThan(9);
  }
});

const FACTS = everyOf({
  active: [true, false], version: [EMBEDDING_VERSION, EMBEDDING_VERSION - 1], vector: [true, false], exact: ['whole', 'none', 'short'], korean: [true, false],
});
forAll('only active facts and turns that are there have vectors, and a fact gets back the one it had', [
  fc.array(fc.constantFrom(...FACTS), { maxLength: 6 }), fc.nat(3),
], (facts, orphans) => {
  const [db, tables] = [emptyDb(), ['vec_facts', 'vec_facts_kr', 'vec_exchanges']];
  const turn = addTurn(db);
  const [kept, keptKorean] = [new Map<string, string>(), [] as string[]];
  let missing = 0;
  for (const [i, { active, version, vector, exact, korean }] of facts.entries()) {
    const id = addFact(db, { fact: `fact ${i}`, kr: korean ? '사실' : null });
    db.prepare('UPDATE facts SET is_active = ?, embedding_version = ? WHERE id = ?').run(Number(active), version, id);
    if (exact !== 'whole') db.prepare('UPDATE facts SET embedding = ? WHERE id = ?').run(exact === 'none' ? null : Buffer.alloc(8), id);
    if (!vector) dropVector(db, 'vec_facts', id);
    const isLost = active && !vector && version === EMBEDDING_VERSION;
    if (isLost && exact !== 'whole') missing++;
    if (active && (vector || (isLost && exact === 'whole'))) kept.set(id, hexOf(vectorOf(`fact ${i}`), COARSE));
    if (active && korean) keptKorean.push(id);
  }
  for (let i = 0; i < orphans; i++) for (const table of tables) putVector(db, table, `gone ${i}`, vectorOf('x'));
  const contents = (): string[][] => tables.map((table) => [...vectorsIn(db, table).keys()]);
  const [before, outcomes, after] = [contents(), reconcileFactVectors(db), contents()];
  const gone = (from: string[], to: string[]): number => from.filter((id) => !to.includes(id)).length;
  expect(outcomes).toEqual(tables.slice(0, orphans > 0 ? 3 : 2).map((table, i) => (
    { table, removed: gone(before[i], after[i]), reinserted: gone(after[i], before[i]), missing_no_embedding: i === 0 ? missing : 0 })));
  expect(after).toEqual([[...kept.keys()].sort(), keptKorean.sort(), [turn]]);
  expect(vectorsIn(db, 'vec_facts')).toEqual(kept);
  expect(reconcileFactVectors(db).map(({ removed, reinserted }) => removed + reinserted)).toEqual([0, 0]);
  const { stat_rows } = analyzeFactTables(db);
  expect(one(db, 'SELECT count(*) FROM sqlite_stat1')).toBe(stat_rows); // none of the conversations, which are far larger
}, { runs: 60, examples: FACTS.map((only) => [[only], 1]) });

it('of a process every state is judged: which code it runs, and whether it began after that was installed', () => {
  for (const version of [null, '1.7.6', VEC_SCALE_MIN_VERSION, '1.10.0']) for (const hours of [-1, 1]) for (const file of ['dist/x.js', 'cli/x.mjs']) {
    const root = tempDir('code');
    const installed = new Date(Date.now() - process.uptime() * 1000 + hours * 3_600_000);
    if (version) fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'memory-bank', version }));
    if (version) fs.utimesSync(path.join(root, 'package.json'), installed, installed);
    const { ok, reason } = judgeProcess(process.pid, `/usr/bin/node ${root}/${file} --facts-only`);
    const isNew = version !== null && version !== '1.7.6' && hours < 0;
    expect([version, hours, ok, reason]).toEqual([version, hours, isNew, expect.stringContaining(version ?? 'no readable package.json')]);
  }
  expect(judgeProcess(process.pid, 'sqlite3 /x/db.sqlite').ok).toBe(false);
});
proves('a process that is taken for new began after its code was installed', ({ Int, And, Implies }) => {
  // ps tells the second it began in, and that has to be 2 s after the time of the file (proc.ts startedAfter)
  const [began, second, installed] = [Int.const('began'), Int.const('second'), Int.const('installed')];
  return Implies(And(second.mul(1000).le(began), began.lt(second.mul(1000).add(1000)), second.mul(1000).gt(installed.add(2000))), began.gt(installed));
});

describe('the commands', () => {
  let m: Machine;
  let env: Record<string, string>;
  beforeEach(() => {
    m = machine();
    env = { MEMORY_BANK_PROCESS_SCAN_ROOT: m.dir, MEMORY_BANK_PLUGIN_CACHE_DIR: path.join(m.dir, 'cache') };
  });
  const run = (script: string, args: string[], status: number, says: RegExp): void => {
    const ran = runNode(`scripts/${script}`, args, { env });
    expect([ran.status, ran.out + ran.err]).toEqual([status, expect.stringMatching(says)]);
  };
  const look = <T>(use: (db: Db) => T): T => {
    const db = initDatabase();
    try { return use(db); } finally { db.close(); }
  };
  /** Three facts and a turn, with the vectors of the given tables as floats. */
  const seeded = (...floats: string[]): string[] => look((db) => {
    for (const table of floats) asFloats(db, table);
    addTurn(db);
    return ['one', 'two', 'three'].map((fact) => addFact(db, { fact, kr: `${fact} 하나` }));
  });
  const contents = (): Array<[VecQuant, Map<string, string>]> =>
    look((db) => ['vec_facts', 'vec_facts_kr', 'vec_exchanges'].map((table) => [getVecQuant(db, table), vectorsIn(db, table)]));

  it('fact vectors become bytes behind a backup, not while old code is around, and floats again', () => {
    const migrate = (args: string[], status: number, says: RegExp): void => run('migrate-vec-facts-int8.mjs', args, status, says);
    const [first, second, third] = seeded('vec_facts', 'vec_facts_kr');
    const [before, backups] = [contents(), path.join(m.index, 'backups')];
    migrate(['--dry-run'], 0, /vec_facts: float32, 3 rows → int8@430\n[^]*vec_categories: int8@127 — kept[^]*dry-run: 2 table\(s\) would change/);
    const old = path.join(m.dir, 'cache', 'market', 'memory-bank', '1.7.6');
    putFile(path.join(old, 'package.json'), '{"name":"memory-bank","version":"1.7.6"}');
    putFile(path.join(old, 'dist', 'x.js'), 'setInterval(() => {}, 1000)');
    const running = spawn(process.execPath, [path.join(old, 'dist', 'x.js')]);
    onTestFinished(() => { running.kill(); });
    migrate([], 2, /BLOCKS — runs 1\.7\.6[^]*install dir .*1\.7\.6: BLOCKS[^]*refused: 1 process\(es\) and 1 installed/);
    running.kill();
    expect([contents(), fs.existsSync(backups)]).toEqual([before, false]);
    env.MEMORY_BANK_PLUGIN_CACHE_DIR = path.join(m.dir, 'other');
    migrate([], 0, /backup: .* \(verified\)\n[^]*vec_facts: ✅ 3 rows → int8@430\nvec_facts_kr: ✅ 3 rows/);
    look((db) => {
      expect([getVecQuant(db, 'vec_facts'), nearest(db, 'vec_facts', vectorOf('two'), 1)[0].id]).toEqual([BYTES, second]);
      putVector(db, 'vec_facts', first, vectorOf('rewritten'));
      putVector(db, 'vec_facts', 'later', vectorOf('later'));
      dropVector(db, 'vec_facts', third);
    });
    const backup = path.join(backups, fs.readdirSync(backups)[0]);
    migrate(['--restore', backup, '--dry-run'], 1, /--dry-run/); // it has no preview
    migrate(['--restore', backup], 0, /vec_facts: ✅ float32 3 rows \(from backup 1, rewritten since 1 and added since 1 dequantized, 1 deleted/);
    look((db) => {
      expect([getVecQuant(db, 'vec_facts'), vectorsIn(db, 'vec_facts').get(second)]).toEqual([FLOATS, before[0][1].get(second)]);
      for (const [id, text] of [[first, 'rewritten'], ['later', 'later']]) {
        expect(nearest(db, 'vec_facts', vectorOf(text), 1)[0]).toEqual({ id, distance: expect.closeTo(0, 1) });
      }
    });
    fs.writeFileSync(backup, fs.readFileSync(backup).subarray(0, -30));
    migrate(['--restore', backup], 1, /unexpected end|damaged/);
  });

  it('the others do what there is to do, once, and nothing when they are only asked what they would do', () => {
    const [first] = seeded('vec_exchanges');
    look((db) => {
      for (const id of ['t1', 't2', 't3']) addTurn(db, { id });
      dropVector(db, 'vec_facts', first);
      db.exec(`UPDATE exchanges SET embedding_version = 0; DELETE FROM passages; DELETE FROM passage_owners;
        INSERT INTO exchanges_fts(exchanges_fts) VALUES('delete-all'); UPDATE fts_meta SET value = '0' WHERE key = 'exchanges_fts_built'`);
    });
    const before = contents();
    for (const script of ['migrate-vec-int8.mjs', 'migrate-fts-detail-column.mjs', 'compact-vec-tables.mjs']) run(script, ['--dry-run'], 0, /./);
    expect(contents()).toEqual(before);
    const commands: Array<[string, string[], RegExp]> = [
      ['migrate-vec-int8.mjs', [], /final: 4 rows, dtype=int8/], ['migrate-vec-int8.mjs', [], /already int8/],
      ['migrate-fts-detail-column.mjs', [], /already detail=column/], ['compact-vec-tables.mjs', [], /vec_facts: skipped — only 1022 free slots/],
      ['backfill-fts.mjs', [], /indexed 4 exchanges/], ['reembed-worker.js', ['--facts-only'], /facts: done \(1\)\n.*reembed: complete/],
      ['reembed-worker.js', ['--max-exchanges', '3'], /exchanges: done this run \(3, remaining 1\)/],
      ['reembed-worker.js', [], /exchanges: done this run \(1, remaining 0\)/], ['reembed-worker.js', [], /start .*\n.*reembed: complete/],
      ['passage-backfill-worker.js', [], /cut 4 turns in [^]*lines of 0 turns from 4 transcripts/], ['passage-backfill-worker.js', [], /^$/],
    ];
    for (const [script, args, says] of commands) run(script, args, 0, says);
    expect(look((db) => [getVecQuant(db, 'vec_exchanges'), one(db, `SELECT value FROM fts_meta WHERE key = 'exchanges_fts_built'`)])).toEqual([COARSE, '1']);
  });
});
