import * as fc from 'fast-check';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { archiveFileExists, readArchiveFile, summaryPathFor } from '../src/archive-io.js';
import { consolidateLockPath } from '../src/consolidate-health.js';
import { listConversations } from '../src/conversations.js';
import { EXCLUSION_MARKERS } from '../src/conversation-guard.js';
import { deleteExchanges, initDatabase } from '../src/db.js';
import { ensurePrivateFile, PERMS_MARKER, tightenConfigTreeOnce } from '../src/file-perms.js';
import { indexExchanges } from '../src/index-exchanges.js';
import { OBSERVER_PROMPT_PREFIX, WARMUP_MESSAGE } from '../src/noise.js';
import { WORKER_PROMPT_PREFIXES } from '../src/paths.js';
import { takeLock } from '../src/pid-lock.js';
import { clearConversationIndex, rebuildConversationIndex, RebuildNotConfirmedError, RebuildWouldLoseIndexError } from '../src/rebuild.js';
import { copiesOfExchanges, deleteBackedUp, writeRowBackup, type BackupCopy } from '../src/row-backup.js';
import { hasTable } from '../src/sql.js';
import { parseForIndex } from '../src/session-exclusion.js';
import { REFUSED_SUMMARY } from '../src/summarizer.js';
import { planRepair, RepairAbortedError, repairIndex, verifyIndex, type VerificationResult } from '../src/verify.js';
import { embedded } from './kit/embeddings.js';
import { forAll } from './kit/property.js';
import { addRevision, addRow, change, get, insertRaw, list, mostly, onDisk, type Row } from './kit/raw.js';
import { addFact, addTurn, factLayer } from './kit/rows.js';
import { breathe, diesAt, joinedAt, longestLock } from './kit/steps.js';
import { line, SESSION } from './kit/transcript.js';
import { machine, runNode, type Machine } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.setConfig({ testTimeout: 180_000 }); // on a busy machine: every run has a database on the disk
/** What the model says when a conversation is to be summarized; null: it fails. */
const model = vi.hoisted(() => ({ answer: 'a summary' as string | null }));
vi.mock('../src/summarizer.js', async (real) => ({
  ...(await real<object>()), summarizeConversation: async () => model.answer ?? Promise.reject(new Error('API Error: 500')),
}));

let printed: string[] = [];
beforeEach(() => {
  for (const method of ['log', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args) => { printed.push(args.join(' ')); });
});

/** What a person or a program can have said at the start of a turn. Only the first two are indexed. */
const QUESTIONS = {
  plain: (n: number) => line('user', `question ${n}`),
  tool: (n: number) => line('user', `question ${n} with tools`),
  worker: (n: number) => line('user', `${WORKER_PROMPT_PREFIXES[n % WORKER_PROMPT_PREFIXES.length]} ${n}`),
  warmup: () => line('user', WARMUP_MESSAGE, { isSidechain: true }),
  observer: (n: number) => line('user', `${OBSERVER_PROMPT_PREFIX} ${n}`),
};
type Kind = keyof typeof QUESTIONS;
/** How a turn is in the index: to its end, not at all, as it was before its last answer, or both. */
type Indexed = 'whole' | 'no' | 'short' | 'twice';
interface Turn { kind: Kind; text: number; answers: number; indexed: Indexed }
/** The forms a file of the archive has. */
type Form = 'plain' | 'zst' | 'both';
interface Conversation { file: string; turns: Turn[]; stored: Form; summary: Form | 'none'; marked: boolean }

const anyTurn: fc.Arbitrary<Turn> = fc.record({
  kind: fc.constantFrom<Kind>('plain', 'plain', 'plain', 'tool', 'tool', 'worker', 'warmup', 'observer'),
  text: fc.nat(6), answers: fc.integer({ min: 2, max: 3 }), indexed: fc.constantFrom<Indexed>('whole', 'whole', 'whole', 'no', 'short', 'twice'),
});
const FILES = ['-p/a.jsonl', '-p/b.jsonl', '-q/a.jsonl', '-p/s1/subagents/a.jsonl', '-p/s1/subagents/workflows/w1/a.jsonl'];
const anyConversation = (file: string): fc.Arbitrary<Conversation> => fc.record({
  file: fc.constant(file), turns: fc.array(anyTurn, { maxLength: 4 }), stored: fc.constantFrom<Form>('plain', 'zst', 'both'),
  summary: fc.constantFrom<Form | 'none'>('plain', 'zst', 'both', 'none'), marked: mostly(false, true),
});
const anyArchive = fc.subarray(FILES, { minLength: 1 }).chain((files) => fc.tuple(...files.map(anyConversation)));

/** A conversation of one turn. */
const plain = (file: string, indexed: Indexed, kind: Kind = 'plain'): Conversation =>
  ({ file, turns: [{ kind, text: 1, answers: 2, indexed }], stored: 'plain', summary: 'plain', marked: false });

const isIndexable = (turn: Turn): boolean => turn.kind === 'plain' || turn.kind === 'tool';
/** The first and the last line of every turn. */
function spans(turns: Turn[]): Array<Turn & { first: number; last: number }> {
  let lines = 0;
  return turns.map((turn) => {
    const first = lines + 1;
    lines += 1 + turn.answers;
    return { ...turn, first, last: lines };
  });
}
const transcript = ({ turns, marked }: Pick<Conversation, 'turns' | 'marked'>): string =>
  turns.map(({ kind, text, answers }) => QUESTIONS[kind](text) + Array.from({ length: answers }, (_, i) =>
    line('assistant', kind === 'tool' && i === 0 ? [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: {} }] : `answer ${text}.${i}`)).join('')).join('')
  + (marked ? line('user', EXCLUSION_MARKERS[0]) + line('assistant', 'ok') : '');

/** Writes a file in these forms and no other. */
function put(file: string, text: string, form: Form): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const name of [file, `${file}.zst`]) fs.rmSync(name, { force: true });
  if (form !== 'zst') fs.writeFileSync(file, text);
  if (form !== 'plain') fs.writeFileSync(`${file}.zst`, zlib.zstdCompressSync(text));
}
const store = (root: string, { file, stored, ...conversation }: Conversation): void => put(path.join(root, file), transcript(conversation), stored);

const rows = (db: Database.Database): Array<{ id: string; file: string; first: number; last: number }> => db.prepare(`
  SELECT id, archive_path AS file, line_start AS first, line_end AS last FROM exchanges ORDER BY archive_path, line_start, line_end`).all() as never;
/** Moves a folder, and puts a link in its place. */
function relocate(folder: string, to: string, link = to): void {
  fs.renameSync(folder, to);
  fs.symlinkSync(link, folder);
}
/** The older row that a version from before 1.8 has kept beside, or that is there instead of, the whole one. */
function addShorterRow(db: Database.Database, id: string): void {
  const row = db.prepare('SELECT * FROM exchanges WHERE id = ?').get(id) as Row;
  addRow(db, { ...row, id: `older-${id}`, line_end: Number(row.line_end) - 1, assistant_message: String(row.assistant_message).split('\n')[0] });
}
/** A machine whose archive holds these conversations and whose index holds of them what they say. */
async function used(conversations: Conversation[], codingAgent?: string): Promise<{ m: Machine; db: Database.Database }> {
  await breathe();
  delete process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS; // of the run before
  const { m, db } = onDisk();
  for (const conversation of conversations) store(m.archive, { ...conversation, marked: false });
  for (const { project, path: file } of listConversations(m.archive).files) {
    const { exchanges } = await parseForIndex(db, file, project);
    await indexExchanges(db, exchanges, { codingAgent });
    const { turns } = conversations.find((conversation) => file.endsWith(conversation.file))!;
    for (const { first, indexed } of spans(turns).filter(isIndexable)) {
      const { id } = rows(db).find((row) => row.file === file && row.first === first)!;
      if (indexed === 'short' || indexed === 'twice') addShorterRow(db, id);
      if (indexed === 'short' || indexed === 'no') deleteExchanges(db, [id]);
    }
  }
  for (const conversation of conversations) {
    if (conversation.marked) store(m.archive, conversation);
    if (conversation.summary !== 'none') put(summaryPathFor(path.join(m.archive, conversation.file)), 'an old summary', conversation.summary);
  }
  return { m, db };
}

const dump = (db: Database.Database): string => db.serialize().toString('latin1');
/** Within the archive, by whichever of its names. */
const names = (found: Array<{ path: string }>): string[] => found.map(({ path: file }) => file.replace(/.*conversation-archive\/?/, '')).sort();
const summed = (issues: VerificationResult): Record<string, unknown> => ({
  notIndexed: names(issues.notIndexed), outdated: names(issues.outdated), missingSummary: names(issues.missingSummary),
  orphaned: issues.orphaned.length, corrupted: names(issues.corrupted), indexable: issues.totals.indexable,
});
/** The text index of the turns is not made yet, as in a database of an older version. */
function unbuildTextIndex(db: Database.Database): void {
  db.exec(`INSERT INTO exchanges_fts(exchanges_fts) VALUES('delete-all')`);
  db.exec(`UPDATE fts_meta SET value = '0' WHERE key = 'exchanges_fts_built'`);
}
/** The search may use the text index, and what it finds by it is what the rows say. */
function checkTextIndex(db: Database.Database): void {
  expect(get(db, `SELECT value FROM fts_meta WHERE key = 'exchanges_fts_built'`)).toBe('1');
  db.exec(`INSERT INTO exchanges_fts(exchanges_fts, rank) VALUES('integrity-check', 1)`);
}
/** What verify has to say about an archive whose files are all there. */
function expected(conversations: Conversation[]): Record<string, unknown> {
  const some = conversations.filter(({ marked, turns }) => !marked && turns.some(isIndexable));
  const states = ({ turns }: Conversation): Indexed[] => turns.filter(isIndexable).map((turn) => turn.indexed);
  const of = (which: (conversation: Conversation) => boolean): string[] => some.filter(which).map(({ file }) => file).sort();
  return {
    notIndexed: of((c) => states(c).every((state) => state === 'no')),
    outdated: of((c) => states(c).some((state) => state !== 'no') && states(c).some((state) => state === 'no' || state === 'short')),
    missingSummary: of((c) => c.summary === 'none' && !c.file.includes('subagents')),
    orphaned: 0, corrupted: [], indexable: some.length,
  };
}
const backups = (m: Machine): string[] => (fs.existsSync(path.join(m.index, 'backups')) ? fs.readdirSync(path.join(m.index, 'backups')) : []);

describe('verify and repair', () => {
  forAll('verify names the conversations whose turns are not all in the index to their end, whatever times and paths say, and a repair leaves none',
    [anyArchive, fc.boolean(), fc.array(fc.tuple(fc.nat(4), anyTurn), { maxLength: 3 }), fc.boolean()], async (generated, isIndexNewer, grown, isLinked) => {
      const conversations = structuredClone(generated); // it grows below
      const { m, db } = await used(conversations);
      db.prepare('UPDATE exchanges SET last_indexed = ?').run(isIndexNewer ? Date.now() + 1e6 : 0);
      db.prepare(`UPDATE exchanges SET embedding_version = 0, user_message = 'words of an older parser' WHERE rowid % 2 = 0`).run();
      if (isIndexNewer) unbuildTextIndex(db);
      if (isLinked) {
        process.env.MEMORY_BANK_CONFIG_DIR = `${m.dir}-link`;
        fs.symlinkSync(m.dir, `${m.dir}-link`);
      }
      const before = dump(db);
      expect(summed(await verifyIndex())).toEqual(expected(conversations));
      expect(dump(db)).toBe(before);

      // What it has read it does not read again, except when the file has changed.
      const changed = new Set(grown.map(([i, turn]) => {
        const conversation = conversations[i % conversations.length];
        conversation.turns.push({ ...turn, indexed: 'no' });
        store(m.archive, conversation);
        return conversation.file;
      }));
      const reads = vi.spyOn(fs, 'openSync');
      const issues = await verifyIndex();
      const wasRead = new Set(names(reads.mock.calls.map(([file]) => ({ path: String(file) }))).map((file) => file.replace(/\.zst$/, '')));
      reads.mockRestore();
      expect(conversations.filter(({ file, marked }) => !marked && !changed.has(file) && wasRead.has(file))).toEqual([]);
      expect(summed(issues)).toEqual(expected(conversations));

      expect((await repairIndex(issues, { yes: true, noSummaries: true })).failed).toEqual([]);
      checkTextIndex(db);
      const after = await verifyIndex();
      expect({ ...summed(after), missingSummary: [] }).toEqual({ ...expected(conversations), notIndexed: [], outdated: [], missingSummary: [] });
      const wanted = conversations.filter(({ marked }) => !marked).flatMap(({ file, turns }) =>
        spans(turns).filter(isIndexable).map(({ first, last }) => `${file}:${first}-${last}`));
      const there = rows(db).map(({ file, first, last }) => `${names([{ path: file }])}:${first}-${last}`);
      for (const turn of wanted) expect([turn, there.filter((other) => other === turn).length]).toEqual([turn, 1]);
      db.close();
    }, { runs: 60 });

  /** What can have become of a file whose rows are in the index. */
  const FATES = {
    there: () => {},
    compressed: (file: string) => put(file, fs.readFileSync(file, 'utf8'), 'zst'),
    gone: (file: string) => fs.rmSync(file),
    folderGone: (file: string) => fs.rmSync(path.dirname(file), { recursive: true }),
    folderLocked: (file: string) => fs.chmodSync(path.dirname(file), 0),
    diskAway: (file: string) => relocate(path.dirname(file), `${path.dirname(file)}-away`, '/not/there'),
    backAgain: (file: string) => fs.rmSync(file),
  };
  type Fate = keyof typeof FATES;
  const anyFate = fc.record({ fate: fc.constantFrom(...Object.keys(FATES) as Fate[]), isExcluded: mostly(false, true) });
  forAll('rows go only on request, only when their file is gone for good, and every row that goes is in a backup as it was last',
    [fc.array(anyFate, { minLength: 1, maxLength: 7 }), fc.boolean(), fc.oneof(fc.nat(60), fc.constant(/^DETACH/)), fc.boolean()],
    async (given, pruneMissing, step, isAway) => {
      const fates = given.map(({ fate }) => fate);
      const other = plain('-other/a.jsonl', 'whole', 'tool');
      const { m, db } = await used([other, ...fates.map((_, i) => ({ ...other, file: `-p${i}/a%'.jsonl` }))]);
      const files = fates.map((_, i) => path.join(m.archive, `-p${i}/a%'.jsonl`));
      fates.forEach((fate, i) => FATES[fate](files[i]));
      process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS = given.flatMap(({ isExcluded }, i) => (isExcluded ? [`-p${i}`] : [])).join(',');
      const goneAt = (...some: Fate[]): string[] => files.filter((_, i) => some.includes(fates[i]));

      const issues = await verifyIndex();
      expect(issues.orphaned.map((row) => row.path).sort()).toEqual(goneAt('gone', 'folderGone', 'backAgain').sort());
      expect(issues.corrupted).toHaveLength(given.filter(({ fate, isExcluded }) => fate === 'folderLocked' || (fate === 'diskAway' && !isExcluded)).length);
      fates.forEach((fate, i) => { if (fate === 'backAgain') fs.writeFileSync(files[i], transcript(other)); });
      // Another process indexes one of the turns again, with another text, while the repair is at work.
      const row = db.prepare('SELECT * FROM exchanges WHERE archive_path = ?').get(files[0]) as Record<string, unknown>;
      if (isAway) deleteExchanges(db, [String(row.id)]);
      await joinedAt(step, m.dbFile, (process) => {
        insertRaw(process, 'exchanges', row);
        process.prepare(`UPDATE exchanges SET assistant_message = 'new' WHERE id = ?`).run(row.id);
      }, () => repairIndex(issues, { pruneMissing, noSummaries: true }));

      const left = new Set(rows(db).map((row) => row.file));
      const wentAway = files.filter((file) => !left.has(file));
      expect(wentAway.filter((file) => file !== files[0])).toEqual(pruneMissing ? goneAt('gone', 'folderGone').filter((file) => file !== files[0]) : []);
      if (!pruneMissing || !goneAt('gone', 'folderGone').includes(files[0])) expect(left.has(files[0])).toBe(true);
      const copies = backups(m).map((name) => path.join(m.index, 'backups', name));
      expect(copies.length).toBe(pruneMissing && goneAt('gone', 'folderGone').length > 0 ? 1 : 0);
      for (const copy of copies) {
        db.prepare('ATTACH DATABASE ? AS bak').run(copy);
        const held = db.prepare(`SELECT assistant_message FROM bak.exchanges WHERE archive_path = ?`).pluck();
        const calls = db.prepare('SELECT count(*) FROM bak.tool_calls t JOIN bak.exchanges b ON b.id = t.exchange_id WHERE b.archive_path = ?').pluck();
        for (const file of wentAway.filter((gone) => gone !== files[0])) expect([held.all(file).length, calls.get(file)]).toEqual([1, 1]);
        if (wentAway.includes(files[0])) expect(held.get(files[0])).toBe('new');
      }
      goneAt('folderLocked').forEach((file) => fs.chmodSync(path.dirname(file), 0o700));
      delete process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS;
      db.close();
    }, { runs: 60 });

  it('an archive that is empty while rows of it are in the index is a disk that is not there, not deleted conversations', async () => {
    const { m, db } = await used([plain('-p/a.jsonl', 'whole')]);
    fs.renameSync(m.archive, `${m.archive}-away`);
    const issues = await verifyIndex();
    expect(summed(issues)).toMatchObject({ orphaned: 0, corrupted: [''] });
    await repairIndex(issues, { pruneMissing: true });
    expect(rows(db)).toHaveLength(1);
    db.close();
  });

  const anyCount = fc.oneof(fc.nat(30), fc.constantFrom(19, 20, 21, 99, 100, 101), fc.nat(2500));
  const anyTotal = fc.oneof(anyCount.map((n) => n * 20), fc.constantFrom(399, 400, 419, 420, 2000, 2020, NaN, undefined as unknown as number));
  forAll('a plan has to be confirmed exactly when it deletes, reads or asks a model for more than its share, however many files hold nothing',
    [anyCount, anyCount, anyCount, anyCount, anyTotal, anyTotal, fc.boolean(), fc.boolean()],
    (orphaned, notIndexed, outdated, noSummary, exchanges, indexable, pruneMissing, noSummaries) => {
      const files = (count: number, name = 'x') => Array.from({ length: count }, (_, i) => ({ project: '-p', path: `/${name}${i}.jsonl` }));
      const plan = planRepair({
        orphaned: files(orphaned).map(({ path: file }) => ({ uuid: file, path: file })), notIndexed: files(notIndexed), outdated: files(outdated, 'y'),
        missingSummary: files(noSummary, 'y'), corrupted: [], trailingBytes: [], totals: { exchanges, conversations: 1e6, indexable },
      }, { pruneMissing, noSummaries });
      const summaries = noSummaries ? 0 : Math.max(outdated, noSummary); // the same files: each is summarized once
      const isMuch = (count: number, total: number, most = Infinity): boolean => count > 20 && (count > most || !(count <= total * 0.05));
      expect([plan.reindex.size, plan.summarize.size]).toEqual([notIndexed + outdated, summaries]);
      expect(plan.overThreshold).toHaveLength(
        [pruneMissing && isMuch(orphaned, exchanges), isMuch(notIndexed + outdated, indexable), isMuch(summaries, indexable, 100)].filter(Boolean).length);
    }, { runs: 500 });

  it('a large plan that is not confirmed changes nothing', async () => {
    const { db } = await used(Array.from({ length: 21 }, (_, i) => plain(`-p/${i}.jsonl`, 'no')));
    const before = dump(db);
    await expect(repairIndex(await verifyIndex())).rejects.toThrow(RepairAbortedError);
    expect(dump(db)).toBe(before);
    db.close();
  });

  describe.each(['none', 'plain', 'zst'] as const)('with a summary that is %s', (before) => {
    it.each([
      ['answers', 'a new summary', { none: 'a new summary', plain: 'a new summary', zst: 'a new summary' }],
      ['declines', REFUSED_SUMMARY, { none: REFUSED_SUMMARY, plain: 'an old summary', zst: 'an old summary' }],
      ['fails', null, { none: null, plain: null, zst: null }],
    ] as const)('a model that %s: the turns are indexed, and no stale summary stays that nobody would make again', async (_, answer, after) => {
      model.answer = answer;
      const turns = ['whole', 'no'].flatMap((indexed) => plain('', indexed as Indexed).turns);
      const { m, db } = await used([{ ...plain('-p/a.jsonl', 'whole'), turns, summary: before }]);
      const summary = summaryPathFor(path.join(m.archive, '-p/a.jsonl'));
      expect((await repairIndex(await verifyIndex())).failed).toEqual([]);
      expect(rows(db)).toHaveLength(2);
      expect(archiveFileExists(summary) ? readArchiveFile(summary) : null).toBe(after[before]);
      db.close();
    });
  });
});

describe('a compressed conversation that ends early', () => {
  const wholeTurn = anyTurn.map((turn): Turn => ({ ...turn, kind: 'plain', indexed: 'whole' }));
  forAll('is read to the end of a whole frame or not at all, and what is in the index of it stays',
    [fc.array(wholeTurn, { minLength: 1, maxLength: 3 }), fc.nat(), fc.uint8Array({ maxLength: 4 })], async (turns, cut, tail) => {
      const { m, db } = await used([{ ...plain('-p/a.jsonl', 'whole'), turns, stored: 'zst' }]);
      const file = path.join(m.archive, '-p/a.jsonl');
      // A frame for each turn, as appending to a compressed file makes them.
      const frames = turns.map((turn) => zlib.zstdCompressSync(transcript({ turns: [turn], marked: false })));
      const bytes = Buffer.concat(frames);
      const ends = frames.map((_, i) => frames.slice(0, i + 1).reduce((sum, frame) => sum + frame.length, 0));
      const length = cut % (bytes.length + 1);
      const whole = ends.filter((end) => end <= length).length;
      const isWhole = length === ends[whole - 1];
      fs.writeFileSync(`${file}.zst`, bytes.subarray(0, length));
      const read = async (): Promise<unknown> => [readArchiveFile(file), (await parseForIndex(db, file, '-p')).exchanges.length];
      if (isWhole) expect(await read()).toEqual([transcript({ turns: turns.slice(0, whole), marked: false }), whole]);
      else {
        expect(() => readArchiveFile(file)).toThrow();
        await expect(parseForIndex(db, file, '-p')).rejects.toThrow();
      }
      const before = rows(db);
      const issues = await verifyIndex();
      expect(names(issues.corrupted)).toEqual(isWhole ? [] : ['-p/a.jsonl']);
      await repairIndex(issues, { yes: true });
      expect(rows(db)).toEqual(before);

      // Bytes that are no frame are not the conversation's: they are counted, and the rest is read.
      if (isWhole && tail.length > 0) {
        fs.appendFileSync(`${file}.zst`, tail);
        expect(await verifyIndex()).toMatchObject({ corrupted: [], outdated: [], trailingBytes: [tail.length] });
      }
      db.close();
    }, { runs: 60 });
});

describe('rebuild', () => {
  it('does not begin while facts are being consolidated', async () => {
    const { m, db } = await used([plain('-p/a.jsonl', 'whole')]);
    const lock = takeLock(consolidateLockPath());
    const before = dump(db);
    await expect(rebuildConversationIndex({ yes: true })).rejects.toThrow(/nothing was changed.*consolidated \(pid \d+\)/);
    expect([dump(db), backups(m)]).toEqual([before, []]);
    if (lock.acquired) lock.release();
    await rebuildConversationIndex({ yes: true });
    expect(takeLock(consolidateLockPath()).acquired).toBe(true);
    db.close();
  });

  /** What can happen to a conversation after it was indexed. */
  type Later = 'nothing' | 'grew' | 'shrank' | 'gone' | 'damaged';
  function happens(later: Later, conversation: Conversation, archive: string): void {
    if (later === 'grew') conversation.turns.at(-1)!.answers++;
    if (later === 'shrank') conversation.turns.pop();
    store(archive, later === 'damaged' ? { ...conversation, stored: 'zst' } : conversation);
    if (later === 'damaged') fs.truncateSync(path.join(archive, `${conversation.file}.zst`), 9);
    if (later === 'gone') for (const end of ['', '.zst']) fs.rmSync(path.join(archive, conversation.file + end), { force: true });
  }
  interface FullRow { id: string; file: string; first: number; last: number; text: string; agent: string; indexed: number; vector: string | null }
  const fullRows = (db: Database.Database): FullRow[] => db.prepare(`
    SELECT id, archive_path AS file, line_start AS first, line_end AS last, coding_agent AS agent, last_indexed AS indexed,
      user_message || assistant_message AS text, (SELECT hex(embedding) FROM vec_exchanges v WHERE v.id = e.id) AS vector
    FROM exchanges e ORDER BY rowid`).all() as FullRow[];
  /** Everything a rebuild keeps as it is: the fact layer but for the sources, and the extraction log. */
  const keptLayer = (db: Database.Database): unknown => JSON.parse(JSON.stringify([factLayer(db), db.prepare('SELECT * FROM extraction_log').all()],
    (column, value) => (/^source_exchange_id/.test(column) ? null : value)));
  const isInBackup = (m: Machine, { id, text }: { id: string; text: string }): boolean => backups(m).some((name) => {
    const copy = new Database(path.join(m.index, 'backups', name), { readonly: true });
    const isHeld = 'SELECT 1 FROM exchanges WHERE id = ? AND user_message || assistant_message = ?';
    try { return hasTable(copy, 'exchanges') && get(copy, isHeld, id, text) === 1; } finally { copy.close(); }
  });
  const LATE: Row & { id: string } = { id: 'late', user_message: 'late', assistant_message: '', archive_path: '/away/late.jsonl' };

  const anyLater = fc.oneof(fc.constantFrom<Later>('nothing', 'grew'), mostly<Later>('nothing', 'shrank', 'gone', 'damaged'));
  const anyLaters = fc.array(anyLater, { minLength: FILES.length, maxLength: FILES.length });
  const anyPicks = fc.array(fc.array(fc.nat(99), { maxLength: 3 }), { maxLength: 4 });
  const joined = fc.record({ how: fc.constant('joined'), step: fc.nat(300) });
  const dies = fc.record({ how: fc.constant('dies'), step: fc.nat(14) });
  const anyMeeting = fc.oneof(fc.constant({ how: 'alone', step: 0 }), joined, joined, dies, dies);
  forAll('makes every turn of the archive again, brings each source to the row of its turn, and what cannot come back is refused or in a backup',
    [anyArchive, anyLaters, anyPicks, fc.boolean(), anyMeeting, mostly(true, false)],
    async (generated, laters, named, allowIndexLoss, { how, step }, hasTextIndex) => {
      const conversations = structuredClone(generated); // it is changed below
      const { m, db } = await used(conversations.map((c) => ({ ...c, summary: 'plain' })), 'codex');
      const old = rows(db);
      const turnOf = new Map(old.map(({ id, file, first }) => [id, { file, first }]));
      if (old.length > 0) {
        insertRaw(db, 'exchange_repoints', { from_id: 'replaced', to_id: old[0].id, queued_at: 0 });
        turnOf.set('replaced', turnOf.get(old[0].id)!);
      }
      insertRaw(db, 'extraction_log', { session_id: SESSION, processed_at: 't', extracted: 1, saved: 1 }); // as every session that facts name
      const ids = [...turnOf.keys(), 'of nobody'];
      const facts = named.map((picks, i) => {
        const sources = [...new Set(picks.map((n) => ids[n % ids.length]))];
        const id = addFact(db, { fact: `fact ${i}`, sources });
        return { id, sources, revisions: sources.map((source) => addRevision(db, id, 'b', source)) };
      });
      db.prepare('UPDATE exchanges SET last_indexed = rowid').run();
      const isBuilt = hasTextIndex || how === 'joined'; // no turn can be changed before the text index is built
      if (!isBuilt) unbuildTextIndex(db);
      const fates = new Map(conversations.map((c, i) => {
        const later = c.turns.length > 0 ? laters[i] : 'nothing';
        happens(later, c, m.archive);
        return [path.join(m.archive, c.file), { later, marked: c.marked, isReadable: later !== 'gone' && later !== 'damaged', spans: spans(c.turns) }];
      }));
      const [before, layer, state, inode] = [fullRows(db), keptLayer(db), dump(db), fs.statSync(m.dbFile).ino];
      const lost = before.filter(({ file, last }) => {
        const { isReadable, marked, spans: turns } = fates.get(file)!;
        return !isReadable || (!marked && last > (turns.at(-1)?.last ?? 0));
      });

      const wanted = [...fates].flatMap(([file, { marked, isReadable, spans: turns }]) =>
        (marked || !isReadable ? [] : turns.filter(isIndexable).map(({ first, last }) => `${file}:${first}-${last}`))).sort();
      const turnsIn = (found: FullRow[]): string[] => found.map(({ file, first, last }) => `${file}:${first}-${last}`).sort();

      printed = [];
      await expect(rebuildConversationIndex()).rejects.toThrow(RebuildNotConfirmedError);
      const listed = before.filter(({ file }) => fates.get(file)!.later !== 'gone').length;
      expect(printed.join('\n')).toContain(`at most ${listed} of the ${before.length} cleared exchanges`);
      const rebuild = (): Promise<unknown> => rebuildConversationIndex({ yes: true, allowIndexLoss });
      if (lost.length > 0 && !allowIndexLoss) {
        await expect(rebuild()).rejects.toThrow(RebuildWouldLoseIndexError);
        expect([dump(db), backups(m)]).toEqual([state, []]);
        return;
      }

      embedded.length = 0;
      let rewritten: string | undefined;
      if (how === 'alone') await rebuild();
      else if (how === 'joined') {
        // Another process marks a session, stores a turn of a file that is gone, and writes one of the lost turns again.
        let isOver = false;
        let wasOpen = false;
        const write = (other: Database.Database): void => {
          const lock = takeLock(consolidateLockPath());
          if (lock.acquired) lock.release();
          wasOpen ||= lock.acquired && !isOver && list(other, 'SELECT id FROM exchanges').length < before.length;
          addRow(other, LATE);
          insertRaw(other, 'extraction_log', { session_id: 'late', processed_at: 't', extracted: 0, saved: 0 });
          if (lost.length > 0 && change(other, 'exchanges', lost[0].id, { user_message: '', assistant_message: 'more' }) > 0) rewritten = lost[0].id;
        };
        const isDone = await joinedAt(step, m.dbFile, write, () => rebuild().then(() => { isOver = true; }, (error) => {
          if (allowIndexLoss || !(error instanceof RebuildWouldLoseIndexError)) throw error;
        })).then(() => isOver);
        expect(wasOpen).toBe(false); // to a consolidation, which asks the turns of two facts which is the newer one
        expect(db.prepare(`DELETE FROM extraction_log WHERE session_id = 'late'`).run().changes).toBe(1);
        if (!isDone) {
          expect(fullRows(db)).toEqual([...before, expect.objectContaining({ id: 'late' })]); // which could not have come back
          return;
        }
        expect(fullRows(db).some(({ id }) => id === 'late') || isInBackup(m, { id: 'late', text: 'late' })).toBe(true);
      } else if (await diesAt(step, rebuild)) {
        if (isBuilt) checkTextIndex(db);
        addRow(db, LATE);
        for (const row of lost) expect(fullRows(db).some(({ id }) => id === row.id) || isInBackup(m, row)).toBe(true);
        db.prepare(`DELETE FROM exchanges WHERE id = 'late'`).run();
        await repairIndex(await verifyIndex(), { yes: true, noSummaries: true });
        checkTextIndex(db);
        expect(turnsIn(fullRows(db))).toEqual(expect.arrayContaining(wanted));
        await rebuild();
      }

      // The rows of the archive, and nothing else but what the other process has written after it was copied.
      const others = fullRows(db).filter(({ id, text }) => id === 'late' || (id === rewritten && text === 'more')).map(({ id }) => id);
      const after = fullRows(db).filter(({ id }) => !others.includes(id));
      expect(turnsIn(after)).toEqual(wanted);
      for (const { id, text } of lost) expect(others.includes(id) || isInBackup(m, { id, text: id === rewritten ? 'more' : text })).toBe(true);
      expect([keptLayer(db), fs.statSync(m.dbFile).ino]).toEqual([layer, inode]);
      const now = (source: string): string => {
        const turn = turnOf.get(source);
        return after.find(({ file, first }) => file === turn?.file && first === turn.first)?.id ?? (source === 'replaced' ? old[0].id : source);
      };
      for (const { id, sources, revisions } of facts) {
        expect(JSON.parse(get(db, 'SELECT source_exchange_ids FROM facts WHERE id = ?', id) as string)).toEqual([...new Set(sources.map(now))]);
        expect(revisions.map((revision) => get(db, 'SELECT source_exchange_id FROM fact_revisions WHERE id = ?', revision))).toEqual(sources.map(now));
      }

      // The vector and the time of a text that was there are the ones it had, and nothing is embedded that had one.
      const vectors = new Map(before.filter((row) => row.vector).map((row) => [row.text, row.vector]));
      for (const { id, file, text, vector, agent, indexed } of after) {
        expect(vector).toEqual(vectors.get(text) ?? expect.any(String));
        if (before.some((row) => row.file === file)) expect(agent).toBe('codex');
        const same = before.find((row) => row.id === id && row.text === text);
        if (same && how !== 'dies') expect(indexed).toBe(same.indexed);
      }
      if (how !== 'dies') expect(embedded).toHaveLength(after.filter(({ text }) => !vectors.has(text)).length);
      checkTextIndex(db);
      db.close();
    }, { runs: 120 });
});

/** A database on the disk with n turns, each with a tool call. */
function indexed(n: number): { m: Machine; db: Database.Database; ids: string[] } {
  const { m, db } = onDisk();
  const ids = Array.from({ length: n }, (_, i) => addTurn(db, { archivePath: `/away/${i}.jsonl`, toolCalls: [] }));
  for (const id of ids) insertRaw(db, 'tool_calls', { id: `call of ${id}`, exchange_id: id, tool_name: 'Read', is_error: 0, timestamp: 't' });
  return { m, db, ids };
}

describe('a backup of rows', () => {
  forAll('holds what was asked for as it was at one moment, while others write, or there is no file; a file that is there is not touched',
    [fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), fc.nat(12)], async (chosen, step) => {
      const { m, db, ids } = indexed(chosen.length);
      const file = path.join(m.dir, `it's a "backup"`, 'rows.sqlite');
      const wanted = [...ids.filter((_, i) => chosen[i]), 'late'];
      const backUp = (more: BackupCopy[] = []): Record<string, number> => writeRowBackup(db, file, [...copiesOfExchanges(wanted), ...more]);
      expect(() => backUp([{ table: 'x', select: 'SELECT * FROM no_such_table' }])).toThrow('no_such_table');
      expect(fs.existsSync(file)).toBe(false);
      const holder = new Database(m.dbFile);
      holder.exec('BEGIN IMMEDIATE'); // a large backup takes a minute, and must neither wait for the lock nor take it
      expect(backUp()).toEqual({ exchanges: wanted.length - 1, tool_calls: wanted.length - 1 });
      holder.close();
      const bytes = fs.readFileSync(file);
      expect(() => backUp()).toThrow('EEXIST');
      expect(fs.readFileSync(file).equals(bytes)).toBe(true);
      fs.rmSync(file);

      const counts = await joinedAt(step, m.dbFile, (other) => {
        addRow(other, { id: 'late' });
        insertRaw(other, 'tool_calls', { id: 'late call', exchange_id: 'late', tool_name: 'Read', timestamp: 't' });
      }, () => backUp());
      const copy = new Database(file, { readonly: true });
      const held = list(copy, 'SELECT id FROM exchanges ORDER BY id');
      expect(list(copy, 'SELECT exchange_id FROM tool_calls ORDER BY exchange_id')).toEqual(held);
      expect([held.length, held.filter((id) => id !== 'late')]).toEqual([counts.exchanges, wanted.slice(0, -1).sort()]);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      copy.close();
      db.close();
    }, { runs: 40 });
});

it.each([
  ['a rebuild clears the index', async (db: Database.Database, ids: string[]) => { clearConversationIndex(db, ids); }],
  ['a clean-up deletes what it has backed up', async (db: Database.Database, ids: string[], file: string) => {
    writeRowBackup(db, file, copiesOfExchanges(ids));
    deleteBackedUp(db, ids, file);
  }],
])('while %s, no process that waits for the write lock waits for more than a second', async (_, work) => {
  const { m, db, ids } = indexed(120);
  // What takes a second or so on a large index, and what a single row costs.
  const cost = (sql: string): number => (sql.includes(`'rebuild'`) ? 900 : 5);
  expect(await longestLock(cost, () => work(db, ids, path.join(m.dir, 'rows.sqlite')))).toBeLessThan(1000);
  expect(rows(db)).toEqual([]);
  db.close();
});

describe('what is written is for the owner only', () => {
  const mode = (file: string): number => fs.statSync(file).mode & 0o777;
  /** The folders and files of an install that are the plugin's own to close, and the others. */
  const OWN = ['index', 'index/sync', 'index/logs', 'conversation-archive', 'index/db.sqlite', 'index/sync/facts.jsonl', 'index/logs/a.jsonl'];
  const ALL = [...OWN, 'index/bin', 'conversation-archive/-p', 'index/bin/client', 'conversation-archive/-p/a.jsonl'];
  const isFolder = (name: string): boolean => !/\.|client/.test(name);
  const anyModes = fc.array(fc.constantFrom(0o644, 0o600, 0o755, 0o700, 0o640), { minLength: ALL.length, maxLength: ALL.length });
  forAll('one pass closes the folders and files of an older install, follows no link but the one the index itself is, and runs once',
    [anyModes, fc.constantFrom('', 'index', 'index/logs')], (modes, link) => {
      const { dir } = machine();
      const at = (name: string): string => path.join(dir, name);
      ALL.filter(isFolder).forEach((name) => fs.mkdirSync(at(name), { recursive: true }));
      ALL.filter((name) => !isFolder(name)).forEach((name) => fs.writeFileSync(at(name), 'x'));
      if (link) relocate(at(link), at('elsewhere'));
      const given = ALL.map((name, i) => (isFolder(name) ? modes[i] | 0o700 : modes[i]));
      ALL.forEach((name, i) => fs.chmodSync(at(name), given[i]));
      tightenConfigTreeOnce(at('index'));
      ALL.forEach((name, i) => {
        const isBehindLink = link === 'index/logs' && name.startsWith(link);
        const isProgram = !isFolder(name) && (given[i] & 0o111) !== 0;
        expect([name, mode(at(name))]).toEqual([name, OWN.includes(name) && !isBehindLink && !isProgram ? given[i] & 0o700 : given[i]]);
      });
      expect(fs.existsSync(at(`index/${PERMS_MARKER}`))).toBe(true);
      expect(tightenConfigTreeOnce(at('index'))).toBeNull();
    }, { runs: 60 });

  it('a new database and what SQLite keeps next to it, wherever it is; the folder somebody gave stays as it is', () => {
    const before = process.umask(0o022);
    try {
      const m = machine();
      const given = path.join(m.dir, 'given');
      fs.mkdirSync(given);
      for (const file of [m.dbFile, path.join(given, 'db.sqlite')]) {
        process.env.MEMORY_BANK_DB_PATH = file;
        const db = initDatabase();
        addTurn(db);
        for (const end of ['', '-wal', '-shm']) expect(mode(file + end)).toBe(0o600);
        db.close();
      }
      expect([mode(m.index), mode(given)]).toEqual([0o700, 0o755]);
      fs.chmodSync(m.dbFile, 0o644);
      ensurePrivateFile(m.dbFile);
      expect([mode(m.dbFile), fs.statSync(m.dbFile).size > 0]).toEqual([0o644, true]);
    } finally {
      process.umask(before);
      delete process.env.MEMORY_BANK_DB_PATH;
    }
  });

  it('a link to a folder that is not there is reported, and tried again the next time', () => {
    const { dir } = machine();
    fs.symlinkSync('/not/there', path.join(dir, 'conversation-index'));
    const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    for (const _ of [1, 2]) expect(tightenConfigTreeOnce(path.join(dir, 'conversation-index'))?.failed).toHaveLength(1);
    expect(said).toHaveBeenCalledTimes(2);
    said.mockRestore();
  });
});

describe('the commands', () => {
  it.each([
    [['verify'], 1, /Index rows whose file is gone: 1 \(of 2\)/, 'same'],
    [['rebuild'], 1, /Preserved: 1 facts[^]*Cleared: 2 exchanges[^]*nothing was changed\. Pass --yes/, 'same'],
    [['rebuild', '--yes'], 1, /rebuild refused — nothing was changed\. 1 indexed exchange\(s\) from 1 file\(s\) cannot be re-created[^]*--allow-index-loss/, 'same'],
    [['rebuild', '--yes', '--allow-index-loss'], 0, /Backed up 1 exchange\(s\)[^]*Cleared 2 exchanges and 0 tool calls/, 1],
    [['repair'], 0, /1 index row\(s\) point at a file that is gone — kept/, 'same'],
    [['repair', '--prune-missing'], 0, /Backed up 1 exchange row\(s\)[^]*Deleted 1 index row\(s\) whose archive file is gone/, 1],
    [['repair', '--prune-mising'], 1, /--prune-mising/, 'same'],
    [['rebuild', '--yes', '--yes'], 1, /--yes/, 'same'],
  ] as const)('index-cli %j ends with %i', async (args, status, said, left) => {
    const { m, db } = await used([plain('-p/a.jsonl', 'whole'), plain('-p/b.jsonl', 'whole')]);
    addFact(db, { fact: 'a fact' });
    fs.rmSync(path.join(m.archive, '-p/b.jsonl'));
    const before = dump(db);
    const ran = runNode('dist/index-cli.js', [...args]);
    expect([ran.status, ran.out + ran.err]).toEqual([status, expect.stringMatching(said)]);
    if (left === 'same') expect([dump(db), backups(m)]).toEqual([before, []]);
    else expect(rows(db)).toHaveLength(left);
    db.close();
  });
});
