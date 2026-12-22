import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { explore, sharedDb } from './kit/interleave.js';
import { forAll } from './kit/property.js';
import { anyText } from './kit/transcript.js';
import { addFact, addTurn, day, factLayer, factOf, vecAt } from './kit/rows.js';
import { emptyDb, machine, tempDir } from './kit/world.js';
import { unit } from './kit/embeddings.js';
import { listConversations } from '../src/conversations.js';
import { appendJsonLog, readJson, replaceFile } from '../src/files.js';
import { columnsOf, containing, ensureColumns, isLocked } from '../src/sql.js';
import { clip, head, oneLine, sentenceKey } from '../src/text.js';
import { whileUnchanged } from '../src/unchanged.js';
import { factVecTableDdl, nearest, putVector, storedVector, VEC_INT8_SCALE_TABLE, VEC0_KNN_K_MAX } from '../src/vectors.js';

describe('text', () => {
  forAll('a cut text is the beginning of the text, as long as it may be, and valid', [fc.string({ unit: 'binary', maxLength: 30 }), fc.nat(32)], (text, max) => {
    const cut = head(text, max);
    expect(text.startsWith(cut)).toBe(true);
    expect(cut.isWellFormed()).toBe(true);
    expect(cut.length).toBeGreaterThanOrEqual(Math.min(text.length, max) - 1);
    expect(cut.length).toBeLessThanOrEqual(max);
    if (max > 0) expect(clip(text, max)).toBe(text.length <= max ? text : `${head(text, max - 1)}…`);
  }, { runs: 1000 });

  forAll('white space and case do not make another sentence', [anyText, fc.constantFrom(' ', '\n', '\t', '\u2028', '  ')], (text, space) => {
    expect(sentenceKey(`${space}${text.replace(/ /g, space)}${space}`.toUpperCase().toLowerCase())).toBe(sentenceKey(text.toUpperCase()));
    expect(oneLine(text)).not.toMatch(/[\n\r\t]| {2}|^ | $/);
  });
});

describe('SQL', () => {
  const db = emptyDb();
  const anyPattern = fc.string({ unit: fc.constantFrom('%', '_', '\\', 'a', 'B', '한', "'"), maxLength: 6 });
  forAll('a LIKE pattern finds the texts that contain the words as they are written', [anyPattern, anyPattern], (text, words) => {
    const found = db.prepare(`SELECT ? LIKE ? ESCAPE '\\'`).pluck().get(text, containing(words));
    expect(Boolean(found)).toBe(text.toLowerCase().includes(words.toLowerCase()));
  }, { runs: 1000 });

  it('two processes can add the same columns at the same time', async () => {
    const start = emptyDb();
    start.exec('CREATE TABLE t(a TEXT)');
    const upgrade = (pid: number) => ({ pid, run: () => ensureColumns(sharedDb(), 't', { b: 'TEXT', c: 'INTEGER DEFAULT 0' }) });
    await explore({ processes: [upgrade(1), upgrade(2)], db: start.serialize(), atEnd: (view) => {
      expect(view.db((d) => columnsOf(d, 't'))).toEqual(['a', 'b', 'c']);
    } });
    expect(() => ensureColumns(start, 'missing', { b: 'TEXT' })).toThrow(/no such table/);
    expect([new Error('database is locked'), 'database table is locked', new Error('SQLITE_BUSY_SNAPSHOT'), new Error('no such table')].map(isLocked)).toEqual([true, true, true, false]);
  });
});

describe('numbers kept while nothing changes', () => {
  const step = fc.constantFrom('ask', 'ask', 'own', 'own undone', 'other', 'other undone', 'other while asked');
  forAll('they are what the database holds now, and are not worked out again for nothing', [fc.array(step, { maxLength: 25 })], (steps) => {
    const file = path.join(tempDir(), 'n.sqlite');
    const [own, other] = [new Database(file), new Database(file)];
    own.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (n)');
    let [held, changed, walks] = [0, true, 0];
    const add = (db: Database.Database, undo = false): void => {
      db.exec(`BEGIN; INSERT INTO t VALUES (1); ${undo ? 'ROLLBACK' : 'COMMIT'}`);
      held += undo ? 0 : 1;
      changed ||= !undo || db === own; // SQLite counts what this connection wrote, undone or not
    };
    const count = (whileAsked = (): void => {}): number => whileUnchanged(own, 'count', () => {
      walks++;
      const n = own.prepare('SELECT count(*) FROM t').pluck().get() as number;
      whileAsked();
      return n;
    });
    for (const what of steps) {
      if (what === 'ask') {
        const before = walks;
        expect(count()).toBe(held);
        if (!changed) expect(walks).toBe(before);
        changed = false;
      } else if (what === 'other while asked') count(() => add(other));
      else add(what.startsWith('own') ? own : other, what.endsWith('undone'));
    }
    own.close();
    other.close();
  }, { runs: 60 });
});

describe('vectors', () => {
  const vector = fc.array(fc.integer({ min: -100, max: 100 }), { minLength: 384, maxLength: 384 }).map((v) => unit(v.map((x, i) => x + (i === 0 ? 0.5 : 0))));
  const format = fc.constantFrom<[('int8' | 'FLOAT'), number | null]>(['FLOAT', null], ['int8', null], ['int8', 600]);
  forAll('a search finds what was stored, in the order of the stored vectors, in every format', [format, fc.array(vector, { minLength: 1, maxLength: 12 }), vector, fc.integer({ min: 1, max: 15 })], ([type, scale], stored, query, k) => {
    const db = emptyDb();
    db.exec(`DROP TABLE vec_facts; ${factVecTableDdl('vec_facts', type)}`);
    if (scale) db.exec(`CREATE TABLE IF NOT EXISTS ${VEC_INT8_SCALE_TABLE}(table_name TEXT PRIMARY KEY, scale REAL NOT NULL); INSERT INTO ${VEC_INT8_SCALE_TABLE} VALUES ('vec_facts', ${scale})`);
    stored.forEach((v, i) => { putVector(db, 'vec_facts', String(i), query); putVector(db, 'vec_facts', String(i), v); });
    const read = stored.map((_, i) => storedVector(db, 'vec_facts', String(i))!);
    const step = type === 'FLOAT' ? 1e-7 : 0.5 / (scale ?? 127) + 1e-9;
    read.forEach((v, i) => v.forEach((x, d) => expect(Math.abs(x - stored[i][d])).toBeLessThanOrEqual(step)));
    const asked = type === 'FLOAT' ? query : query.map((x) => Math.round(x * (scale ?? 127)) / (scale ?? 127));
    const distance = read.map((v) => Math.hypot(...v.map((x, d) => x - asked[d])));
    const hits = nearest(db, 'vec_facts', query, k);
    expect(hits).toHaveLength(Math.min(k, stored.length));
    const best = distance.slice().sort((a, b) => a - b);
    hits.forEach((hit, i) => { expect(hit.distance).toBeCloseTo(best[i], 4); expect(distance[Number(hit.id)]).toBeCloseTo(best[i], 4); });
    db.close();
  }, { runs: 60 });

  it('a table that is not there holds nothing, and a scale that cannot be is an error', () => {
    const db = emptyDb();
    expect(() => nearest(db, 'vec_facts', new Array(384).fill(0), VEC0_KNN_K_MAX + 1)).toThrow(/too large/);
    db.exec(`DROP TABLE vec_facts; CREATE TABLE IF NOT EXISTS ${VEC_INT8_SCALE_TABLE}(table_name TEXT PRIMARY KEY, scale REAL NOT NULL); INSERT INTO ${VEC_INT8_SCALE_TABLE} VALUES ('vec_facts_kr', 0)`);
    expect(nearest(db, 'vec_facts', [1], 3)).toEqual([]);
    expect(() => nearest(db, 'vec_facts_kr', [1], 3)).toThrow(/invalid scale/);
  });
});

describe('conversation folders', () => {
  const name = fc.constantFrom('a', 'b', '11111111-2222-3333-4444-555555555555', 'subagents', 'workflows', 'agent-1.jsonl', 'journal.jsonl', 'x.jsonl', 'x.jsonl.zst', 'notes.txt', '-tmp-memory-bank-llm');
  /** The rule, said once more: of the parts below the root. */
  const isConversation = ([project, ...rest]: string[]): boolean => {
    const file = rest.at(-1);
    if (!file || !/\.jsonl(\.zst)?$/.test(file) || project.endsWith('-memory-bank-llm')) return false;
    return rest.length === 1 || (rest[1] === 'subagents' && rest.length > 2 && !file.startsWith('journal.'));
  };
  forAll('exactly the conversations are listed, at any depth, each once', [fc.uniqueArray(fc.array(name, { minLength: 1, maxLength: 6 }), { selector: (p) => p.join('/'), maxLength: 25 })], (paths) => {
    const root = tempDir('tree');
    const made = paths.filter((parts) => {
      const file = path.join(root, ...parts);
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '', { flag: 'wx' });
        return true;
      } catch { return false; } // a file is where this one needs a folder, or the other way round
    });
    const { files, unreadable } = listConversations(root, ['b']);
    const wanted = made.filter((parts) => parts[0] !== 'b' && isConversation(parts)).map((parts) => path.join(root, ...parts).replace(/\.zst$/, ''));
    expect(files.map((f) => f.path).sort()).toEqual([...new Set(wanted)].sort());
    for (const f of files) expect(f.project).toBe(path.relative(root, f.path).split(path.sep)[0]);
    expect(unreadable).toEqual([]);
  }, { runs: 200 });

  it('a link that leads nowhere and a folder that may not be read are reported, and the rest is listed', () => {
    const root = tempDir('tree');
    fs.mkdirSync(path.join(root, 'p', 's', 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(root, 'p', 'x.jsonl'), '');
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'gone'));
    fs.symlinkSync(path.join(root, 'p'), path.join(root, 'linked'));
    fs.chmodSync(path.join(root, 'p', 's', 'subagents'), 0);
    const { files, unreadable } = listConversations(root, []);
    fs.chmodSync(path.join(root, 'p', 's', 'subagents'), 0o700);
    expect(files.map((f) => path.relative(root, f.path))).toEqual(['linked/x.jsonl', 'p/x.jsonl']);
    expect(unreadable.map((u) => path.relative(root, u.path))).toEqual(['gone', 'linked/s/subagents', 'p/s/subagents']);
    expect(listConversations(path.join(root, 'nothing'))).toEqual({ files: [], unreadable: [], excluded: [], temporary: [] });
  });
});

describe('files', () => {
  it('a file is replaced whole, and a failed replacement leaves it and nothing else', () => {
    const file = path.join(tempDir('files'), 'state.json');
    expect(readJson(file)).toBeNull();
    replaceFile(file, '{"n":1}');
    expect(readJson(file)).toEqual({ n: 1 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.mkdirSync(`${file}.d`);
    expect(() => replaceFile(`${file}.d`, 'x')).toThrow();
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(['state.json', 'state.json.d']);
    fs.writeFileSync(file, '{');
    expect(() => readJson(file)).toThrow();
  });

  forAll('a log keeps the newest lines and stays small', [fc.array(fc.nat(400), { minLength: 1, maxLength: 30 })], (sizes) => {
    const { index } = machine();
    sizes.forEach((size, n) => appendJsonLog('t', { n, text: 'x'.repeat(size) }, { maxBytes: 1000 }));
    const lines = (name: string) => (fs.existsSync(path.join(index, 'logs', name)) ? fs.readFileSync(path.join(index, 'logs', name), 'utf8').trim().split('\n').map((l) => JSON.parse(l).n as number) : []);
    const kept = [...lines('t.jsonl.1'), ...lines('t.jsonl')];
    expect(kept).toEqual(sizes.map((_, n) => n).slice(-kept.length));
    expect(fs.statSync(path.join(index, 'logs', 't.jsonl')).size).toBeLessThanOrEqual(1000 + 500);
  }, { runs: 40 });
});

describe('rows', () => {
  it('a fact and a turn are in the database as they were given', () => {
    const db = emptyDb();
    const id = addFact(db, { fact: 'The API is served at v2', kr: 'API 는 v2 로 제공한다', project: null, at: day(3), count: 4, sources: ['a'] });
    expect(factOf(db, id)).toMatchObject({ fact: 'The API is served at v2', scope_type: 'global', created_at: day(3), consolidated_count: 4, source_exchange_ids: ['a'] });
    expect(Object.entries(factLayer(db)).map(([table, rows]) => [table, rows.length])).toEqual([['facts', 1], ['fact_revisions', 0], ['ontology_relations', 0], ['vec_facts', 1], ['vec_facts_kr', 1]]);
    const turn = addTurn(db, { userMessage: '배포를 어떻게 하나', vector: vecAt(0.1) });
    expect(nearest(db, 'vec_exchanges', vecAt(0), 1)[0].id).toBe(turn);
    expect(db.prepare('SELECT count(*) FROM passage_owners').pluck().get()).toBe(1);
  });
});
