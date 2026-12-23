// monotonicity-ok: the seven cases that were here are inputs of the properties below
import type { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as zlib from 'node:zlib';
import Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The process can die, or be told to end, before any step that others would see. Of a dead one nothing is written any more. */
const life = vi.hoisted(() => ({ steps: 0, diesAt: Infinity, endedAt: Infinity }));
const mortal = vi.hoisted(() => <A extends unknown[], R>(step: (...args: A) => R) => (...args: A): R => {
  if (++life.steps === life.endedAt && !process.emit('SIGTERM')) life.diesAt = 0; // nobody listens yet
  if (life.steps >= life.diesAt) throw new Error('the process has died');
  return step(...args);
});
vi.mock('node:fs', async (original) => {
  const real = (await original<{ default: Record<string, never> }>()).default;
  const isSeen = /^(copyFile|rename|write|writeFile|rm|link|mkdir|chmod|f?utimes)Sync$/;
  const steps = Object.entries(real).filter(([name]) => isSeen.test(name)).map(([name, run]) => [name, mortal(run)]);
  const module = { ...real, ...Object.fromEntries(steps) };
  return { ...module, default: module };
});
const opened = vi.hoisted(() => [] as Database.Database[]);
vi.mock('../src/db.js', async (original) => {
  const real = await original<typeof import('../src/db.js')>();
  return { ...real, initDatabase: () => {
    const db = real.initDatabase();
    opened.push(db);
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => { const s = prepare(sql); return Object.assign(s, { run: mortal(s.run.bind(s)) }); }) as typeof db.prepare;
    return db;
  } };
});
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
type Message = Record<string, unknown>;
const model = vi.hoisted(() => ({ asked: [] as Array<{ prompt: string; options: Message }>, now: 0, most: 0, says: (_prompt: string): Message[] => [] }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: async function* (question: { prompt: string; options: Message }) {
  model.asked.push(question);
  model.most = Math.max(model.most, ++model.now);
  await new Promise((resolve) => { setImmediate(resolve); });
  model.now--;
  yield* model.says(question.prompt);
} }));
/** What the command starts in the background: noted, not started. */
const started = vi.hoisted(() => [] as Array<{ args: string[]; options: object }>);
vi.mock('node:child_process', async (original) => ({
  ...await original<object>(), spawn: (_: string, args: string[], options: object) => { started.push({ args, options }); return { on() {}, unref() {} }; },
}));
const givenTokenLimit = vi.hoisted(() => process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS);

import { archiveConversation } from '../src/archive-copy.js';
import { summaryPathFor } from '../src/archive-io.js';
import { EXCLUSION_MARKERS, parseGuarded } from '../src/conversation-guard.js';
import { listConversations } from '../src/conversations.js';
import { EMBEDDING_VERSION } from '../src/embedding-version.js';
import { indexConversations, indexSession, indexUnprocessed } from '../src/indexer.js';
import { OBSERVER_PROMPT_PREFIX, shouldIndexExchange } from '../src/noise.js';
import { parseConversation } from '../src/parser.js';
import { WORKER_PROMPT_PREFIXES } from '../src/paths.js';
import { takeLock } from '../src/pid-lock.js';
import { ownVersion } from '../src/proc.js';
import { stageSessionExclusion } from '../src/session-exclusion.js';
import { preindexSession } from '../src/session-preindex.js';
import { REFUSED_SUMMARY, summarizeConversation } from '../src/summarizer.js';
import { summarizeConversations } from '../src/summaries.js';
import { conversationSources, syncConversations } from '../src/sync.js';
import { during, embedded } from './kit/embeddings.js';
import { forAll } from './kit/property.js';
import { line, queued, turn } from './kit/transcript.js';
import { jsonLines, machine, putFile, REPO, type Machine } from './kit/world.js';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 }); // on a busy machine: a test that is cut off goes on, and into the next one
const uuid = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
let m: Machine;
let clock = 1_000;
/** A second agent whose transcripts have the same names. A third one names the folder of the first. */
const otherAgent = (): string => path.join(m.dir, 'other-agent');
function newMachine(): void {
  if (m) fs.rmSync(m.dir, { recursive: true, force: true }); // there are thousands
  m = machine();
  delete process.env.TEST_PROJECTS_DIR;
  process.env.MEMORY_BANK_AGENT_SOURCES = JSON.stringify([{ name: 'codex', sourceDir: otherAgent() }, { name: 'the same', sourceDir: m.projects }]);
}
/** Settings for the endpoint of the model, and what its program calls them. */
const ENDPOINT = [['BASE_URL', 'ANTHROPIC_BASE_URL'], ['TOKEN', 'ANTHROPIC_AUTH_TOKEN'], ['TIMEOUT_MS', 'API_TIMEOUT_MS']]
  .map(([name, itsName]) => [`MEMORY_BANK_API_${name}`, itsName]);
/** How the model ends a turn. */
const result = (text: string, more: Message = {}): Message =>
  ({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: text, ...more });
beforeEach(() => {
  for (const method of ['log', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  Object.assign(model, { asked: [], most: 0, says: () => [result('<summary>all of it</summary>')] });
});
afterEach(() => {
  during.embedding = undefined;
  for (const name of ['CONVERSATION_SEARCH_EXCLUDE_PROJECTS', 'MEMORY_BANK_AGENT_SOURCES', 'MEMORY_BANK_SYNC_MIN_INTERVAL_S']) delete process.env[name];
  for (const [name] of ENDPOINT) delete process.env[name];
});

function put(file: string, content: string, seconds = clock += 10): void {
  putFile(file, content);
  fs.utimesSync(file, seconds, seconds);
}
const query = <T>(sql: string, ...args: unknown[]): T[] => {
  if (!fs.existsSync(m.dbFile)) return [];
  const db = new Database(m.dbFile);
  try { return db.prepare(sql).all(...args) as T[]; } finally { db.close(); }
};
/** Everything in the archive as text, by path. */
function archived(): Map<string, string> {
  const files = fs.existsSync(m.archive) ? fs.readdirSync(m.archive, { recursive: true, withFileTypes: true }) : [];
  return new Map(files.filter((f) => f.isFile()).map((f) => {
    const file = path.join(f.parentPath, f.name);
    const bytes = fs.readFileSync(file);
    return [file, (file.endsWith('.zst') ? zlib.zstdDecompressSync(bytes) : bytes).toString()];
  }));
}
const archivedLines = (): Set<string> => new Set([...archived().values()].flatMap((text) => text.split('\n').slice(0, -1)));

/** The index has of every archived conversation the turns that are in the file, each with its text and a vector. */
async function expectIndexIsTheArchive(): Promise<void> {
  for (const { path: file } of listConversations(m.archive).files) {
    const [project] = path.relative(m.archive, file).split(path.sep);
    const turns = (await parseConversation(file, project, file)).filter(shouldIndexExchange);
    const rows = query(`
      SELECT id, project, line_start, line_end, user_message, assistant_message, embedding_version, id IN (SELECT id FROM vec_exchanges_rowids) AS vector
      FROM exchanges WHERE archive_path = ? ORDER BY line_start`, file);
    expect(rows, file).toEqual(turns.map((t) => ({
      id: t.id, project, line_start: t.lineStart, line_end: t.lineEnd, user_message: t.userMessage, assistant_message: t.assistantMessage,
      embedding_version: EMBEDDING_VERSION, vector: 1,
    })));
  }
}

/** The transcript of a session. `cut`: bytes of the last line that are not written yet. */
interface Transcript { file: string; lines: string[]; cut: number; seconds: number }
/** Two of five turns do not belong into the index. */
const QUESTIONS = ['question', 'question', OBSERVER_PROMPT_PREFIX, 'question', WORKER_PROMPT_PREFIXES[0]];
let made = 0;
const CHANGES: Record<string, (t: Transcript) => void> = {
  'grows': ({ lines }) => { made++; lines.push(...turn(`${QUESTIONS[made % 5]} ${made}`, `answer ${made}`).split(/(?<=\n)/)); },
  'has half a line more': (t) => { CHANGES.grows(t); t.cut = 20; },
  'is told more while the agent is at work': ({ lines }) => { lines.push(queued(`and also ${++made}`)); },
  // It is longer then, and what was the last answer is not there any more.
  'gets another end': (t) => { t.lines.splice(-1, 1, line('assistant', `another answer ${++made}`), line('assistant', 'and one more')); },
  // The first record is long, as in real ones: it says which conversation it is.
  'is another one': (t) => { t.lines = [`${JSON.stringify({ type: 'system', id: ++made, text: 'x'.repeat(5000) })}\n`]; CHANGES.grows(t); },
  'is touched': () => {},
};
function change(t: Transcript, how: string, when = 'later'): void {
  const isThere = fs.existsSync(t.file);
  if (!isThere) CHANGES['is another one'](t);
  t.cut = 0;
  CHANGES[how](t);
  t.seconds = isThere && when !== 'later' ? t.seconds - { same: 0, earlier: 5 }[when]! : clock += 10;
  const content = t.lines.join('');
  put(t.file, content.slice(0, content.length - t.cut), t.seconds);
}
const PLACES = [
  `-p/${uuid(1)}.jsonl`, '-p/notes.jsonl', `-p/${uuid(1)}/subagents/agent-a.jsonl`, `-p/${uuid(1)}/subagents/workflows/wf_1/agent-b.jsonl`,
  `-q.jsonl.d/${uuid(2)}.jsonl`,
];
const newTranscripts = (): Transcript[] => [...PLACES.map((place) => path.join(m.projects, place)), path.join(otherAgent(), PLACES[4])]
  .map((file) => ({ file, lines: [], cut: 0, seconds: 0 }));

const inTurn = async (ids: string[], run: (id: string) => Promise<unknown>): Promise<void> => { for (const id of ids) await run(id); };
/** Every way into the index. Those that take one session are given each of the ids. */
const WAYS: Record<string, (ids: string[]) => Promise<unknown>> = {
  'sync': () => syncConversations(conversationSources()),
  'index-all': () => indexConversations(1, true),
  'index-cleanup': () => indexUnprocessed(1, true),
  'index-session': (ids) => inTurn(ids, (id) => indexSession(id, 1, true)),
  'preindex': (ids) => inTurn(ids, preindexSession),
  'each file': () => inTurn([m.projects, otherAgent()].flatMap((root) => listConversations(root, []).files.map((file) => file.path)), (only) =>
    syncConversations(conversationSources(), { only })),
};

/** What else happens to a transcript, its copy in the archive and the index. A compressor sets its own time: now, which is later than all times here. */
const EVENTS: Record<string, (t: Transcript, copy: string) => unknown> = {
  'is deleted': (t) => fs.rmSync(t.file, { force: true }),
  'is compressed next to the plain one': (_, copy) => fs.existsSync(copy) && fs.writeFileSync(`${copy}.zst`, zlib.zstdCompressSync(fs.readFileSync(copy))),
  'is compressed in the archive': (t, copy) => { if (EVENTS['is compressed next to the plain one'](t, copy) !== false) fs.rmSync(copy); },
  'is copied to the other agent': () => {
    const [from, to] = [m.projects, otherAgent()].map((folder) => path.join(folder, PLACES[4]));
    if (fs.existsSync(from)) put(to, fs.readFileSync(from, 'utf8'));
  },
  'index lost': () => fs.rmSync(m.dbFile, { force: true }),
  'index kept aside': () => fs.existsSync(m.dbFile) && fs.copyFileSync(m.dbFile, `${m.dbFile}.kept`),
  'older index comes back': () => fs.existsSync(`${m.dbFile}.kept`) && fs.copyFileSync(`${m.dbFile}.kept`, m.dbFile),
  'rows deleted': (t) => query(`DELETE FROM exchanges WHERE unicode(id) % 3 = ${t.lines.length % 3} RETURNING id`),
};
/** Harm to an archived conversation, or to what the index has of all: the next sync makes it good when its source is still there. */
const HARM: typeof EVENTS = {
  'is lost from the archive': (_, copy) => { for (const file of [copy, `${copy}.zst`]) fs.rmSync(file, { force: true }); },
  'is damaged in the archive': (_, copy) => fs.truncateSync(copy, Math.floor(fs.statSync(copy).size / 2)),
  'is packed by a compressor that had read it before it grew': (t, copy) => {
    fs.truncateSync(copy, fs.statSync(copy).size - 100);
    EVENTS['is compressed in the archive'](t, copy);
  },
  'indexed by rules that left more out': (t) => {
    if (!fs.existsSync(m.dbFile)) return;
    const db = new Database(m.dbFile);
    db.exec(`
      CREATE TEMP TABLE was AS SELECT * FROM archive_progress;
      DELETE FROM exchanges WHERE unicode(id) % 3 = ${t.lines.length % 3};
      UPDATE archive_progress AS p SET version = 1, source = (SELECT source FROM was WHERE archive_path = p.archive_path);`);
    db.close();
  },
};
/** What can come in between while a turn is embedded. */
const MEANWHILE: Record<string, (t: Transcript, copy: string) => void> = {
  'without a model': () => { throw new Error('no model'); },
  'while it grows': (t, copy) => {
    during.embedding = undefined;
    change(t, 'grows');
    archiveConversation(t.file, copy).catch(() => {}); // by another run, which is killed then
  },
};
const place = fc.nat(PLACES.length);
const anyStep = fc.oneof(
  { weight: 8, arbitrary: fc.record({ what: fc.constantFrom(...Object.keys(CHANGES)), place, how: fc.constantFrom('later', 'later', 'same', 'earlier') }) },
  { weight: 5, arbitrary: fc.record({ what: fc.constantFrom(...Object.keys(EVENTS), ...Object.keys(HARM)), place, how: fc.constant('') }) },
  { weight: 6, arbitrary: fc.record({ what: fc.constantFrom('sync', ...Object.keys(WAYS)), place, how: fc.constantFrom('', '', ...Object.keys(MEANWHILE)) }) },
);

describe('the archive and the index', () => {
  forAll('nothing archived is lost, and at last the archive has all there is, the index has the archive, and a run without news writes nothing', [
    fc.array(anyStep, { minLength: 4, maxLength: 14 }), fc.constantFrom('', ...Object.keys(HARM)), fc.constantFrom('sync', 'index-all', 'index-cleanup'),
  ], async (steps, lastHarm, lastWay) => {
    newMachine();
    made = 0;
    for (const stray of ['a.txt', 'a.json', 'a.jsonl.bak']) put(path.join(m.projects, '-p', stray), line('user', 'no transcript'));
    put(path.join(m.archive, `${PLACES[0]}.index-pending.d/stranger`), ''); // a mark of an older version, and nobody's
    const transcripts = newTranscripts();
    let before = new Set<string>();
    const expectNothingLost = (): void => {
      const now = archivedLines();
      expect([...before].filter((l) => !now.has(l))).toEqual([]);
      before = now;
    };
    const copyOf = (at: number): string => path.join(m.archive, PLACES[Math.min(at, 4)]);
    /** Does harm to what the source still has, and says whether it did. */
    const harm = (what: string, t: Transcript, copy: string): boolean => {
      const held = archived().get(copy);
      // The name of a file that was deleted is free. One of the other agent's may get it, and then rows of the old one stay.
      const mayGoToOther = what === 'is lost from the archive' && transcripts.filter((other, i) => copyOf(i) === copy && fs.existsSync(other.file)).length > 1;
      const isInSource = held !== undefined && !mayGoToOther && fs.existsSync(t.file) && fs.readFileSync(t.file, 'utf8').startsWith(held);
      if (isInSource) HARM[what](t, copy);
      if (isInSource) before = archivedLines();
      return isInSource;
    };
    for (const { what, place: at, how } of steps) {
      const [t, copy] = [transcripts[at], copyOf(at)];
      if (what in CHANGES) change(t, what, how);
      EVENTS[what]?.(t, copy);
      const isHarmed = what in HARM && harm(what, t, copy);
      if (how in MEANWHILE) during.embedding = () => MEANWHILE[how](t, copy);
      if (what in WAYS || isHarmed) await WAYS[isHarmed ? 'sync' : what]([uuid(1)]);
      during.embedding = undefined;
      expectNothingLost();
    }

    const there = transcripts.filter((t) => fs.existsSync(t.file));
    for (const t of lastHarm ? there : []) harm(lastHarm, t, copyOf(transcripts.indexOf(t)));
    await WAYS[lastWay]([]);
    expectNothingLost();
    const texts = [...archived()].filter(([file]) => /\.jsonl(\.zst)?$/.test(file)).map(([, text]) => text);
    for (const { file } of there) expect(texts.some((text) => text.startsWith(fs.readFileSync(file, 'utf8'))), file).toBe(true);
    for (const file of archived().keys()) if (file.endsWith('.jsonl')) expect(fs.statSync(file).mode & 0o077, file).toBe(0);
    await expectIndexIsTheArchive();

    const rowsOf = (table: string) => query(`SELECT * FROM ${table} ORDER BY 1`);
    const state = () => [rowsOf('exchanges'), rowsOf('archive_progress'), [...archived().keys()].map((file) => fs.statSync(file).ctimeMs), embedded.length];
    const settled = state();
    expect(await syncConversations(conversationSources())).toMatchObject({ copied: 0, skipped: there.length, indexed: 0, errors: [], read: [] });
    expect(state()).toEqual(settled);

    const grown = there.find(({ file }) => !file.includes('notes')); // of a file without an id in its name all is read
    for (const isAppended of grown ? [false, true] : []) {
      change(grown!, 'grows');
      const [rows, vectors] = [rowsOf('exchanges').length, embedded.length];
      const { turns } = await syncConversations(conversationSources());
      expect(embedded.length - vectors, 'only what is new is embedded').toBe(rowsOf('exchanges').length - rows);
      if (isAppended) expect(turns, 'read from the last turn on').toBeLessThan(3);
    }
  // Two agents have the same conversation, and each of them was looked at on its own.
  }, { runs: 60, examples: [[[{ what: 'is another one', place: 4, how: 'later' }, { what: 'is copied to the other agent', place: 4, how: '' }, { what: 'each file', place: 0, how: '' }], '', 'sync']] });
});

it('an index of a version that did not see what is said while the agent is at work gets it with the next sync', async () => {
  newMachine();
  const [{ file }] = newTranscripts();
  put(file, line('user', 'review the draft') + line('assistant', 'I read it.') + queued('leave the cover out') + line('assistant', 'It is out.'));
  await syncConversations(conversationSources());
  const turns = () => query('SELECT line_start, line_end, user_message, assistant_message FROM exchanges ORDER BY line_start');
  const [review, cover] = [{ line_start: 1, user_message: 'review the draft' }, { line_start: 3, line_end: 4, user_message: 'leave the cover out', assistant_message: 'It is out.' }];
  expect(turns()).toEqual([{ ...review, line_end: 2, assistant_message: 'I read it.' }, cover]);

  const db = new Database(m.dbFile);
  const source = db.prepare('SELECT source FROM archive_progress').pluck().get();
  db.exec(`DELETE FROM exchanges WHERE line_start = 3; UPDATE exchanges SET line_end = 4, assistant_message = 'I read it.' || char(10, 10) || 'It is out.'`);
  db.prepare('UPDATE archive_progress SET version = 2, source = ?').run(source);
  db.close();
  await syncConversations(conversationSources());
  expect(turns()).toEqual([{ ...review, line_end: 4, assistant_message: 'I read it.\n\nIt is out.' }, cover]); // what is there of a turn is not made less
});

/** What programs leave in the archive that are killed while they write there: versions up to 1.10, this one, and one that wrote a summary. */
const LEFT = ['.mb-stage-a1B2c3/content', `${uuid(1)}.jsonl.tmp`, `${uuid(1)}-summary.txt.${uuid(7)}.tmp`];
const LEFT_IN = ['-p', `-p/${uuid(1)}/subagents`, '-gone/x/subagents/wf'];
forAll('what a killed program left in the archive is gone a day later, was no conversation before, and nothing else goes', [
  fc.subarray(LEFT_IN.flatMap((dir) => LEFT.map((name) => `${dir}/${name}`)), { minLength: 1 }), fc.constantFrom(0, 23, 25, 1000), fc.constantFrom(0, 25), fc.boolean(),
], async (left, hours, sinceLastLook, hasNews) => {
  newMachine();
  vi.useRealTimers();
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(now - sinceLastLook * 3_600_000);
  const [t] = newTranscripts();
  change(t, 'grows');
  await syncConversations(conversationSources());
  const others = ['-p/of another program.tmp', `-p/${uuid(1)}/subagents/agent-a.jsonl.index-pending.d/.mb-stage-a1B2c3`]; // this is a mark of an older version
  for (const name of [...others, ...left]) put(path.join(m.archive, name), turn('left', 'answer'));
  const before = [...archived().keys()];
  vi.setSystemTime(now + hours * 3_600_000);
  if (hasNews) change(t, 'grows');
  expect((await syncConversations(conversationSources())).errors).toEqual([]);
  const after = archived();
  expect(before.filter((file) => !after.has(file)).sort()).toEqual(hours > 24 ? left.map((name) => path.join(m.archive, name)).sort() : []);
  expect(query(`SELECT 1 FROM exchanges WHERE user_message = 'left'`)).toEqual([]);
}, { runs: 25 });

describe('what is kept out', () => {
  const PROJECTS = ['-app', '-app-2', '앱', 'an app', 'memory-bank-llm', '-tmp-x-memory-bank-llm', '-memory-bank-llm-notes'];
  forAll('a project on the list, and those of the workers of this plugin, get into no archive and no index in any way; all others do', [
    fc.uniqueArray(fc.constantFrom(...PROJECTS), { minLength: 2, maxLength: 5 }),
    fc.subarray(['-app', '앱', 'an app', '-APP-2', 'gone']), fc.boolean(), fc.constantFrom(...Object.keys(WAYS)),
  ], async (projects, list, inFile, way) => {
    newMachine();
    if (inFile) put(path.join(m.index, 'exclude.txt'), `\uFEFF# not these\r\n\r\n${list.join('\r\n')}\r\n# -app-2\n`);
    else process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS = list.join(' , ');
    projects.forEach((name, n) => put(path.join(m.projects, name, `${uuid(n)}.jsonl`), turn('question', 'answer')));
    await WAYS[way](projects.map((_, n) => uuid(n)));
    delete process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS;
    const wanted = projects.filter((name) => !list.includes(name) && !/(^|-)memory-bank-llm$/.test(name)).sort();
    expect(listConversations(m.archive, []).files.map((file) => file.project)).toEqual(wanted);
    expect(query<{ project: string }>('SELECT project FROM exchanges ORDER BY project').map((row) => row.project)).toEqual(wanted);
  }, { runs: 40 });

  /** How many turns the index has at the end of a session that has two, when it was taken out like this. */
  const TURNS: Record<string, number> = { 'never': 2, 'later': 1, 'by a note': 1, 'at once': 0 };
  const anySession = fc.record({ excluded: fc.constantFrom(...Object.keys(TURNS)), subagent: fc.constantFrom('none', 'plain', 'marked') });
  forAll('a session with a marker in a question stays out for good, with its sub-agent; a marker that only the sub-agent was given takes out that one', [
    fc.array(anySession, { minLength: 1, maxLength: 3 }),
    fc.array(fc.constantFrom('sync', 'index-all', 'index-cleanup'), { minLength: 3, maxLength: 3 }), fc.constantFrom(...EXCLUSION_MARKERS),
  ], async (sessions, ways, marker) => {
    newMachine();
    const marked = turn(`${marker} please`, 'fine');
    const wanted: Record<string, number> = {};
    const write = (isLast: boolean): void => sessions.forEach(({ excluded, subagent }, n) => {
      const more = isLast ? turn('more', 'answer') : ''; // and no marker any more, but the one of the sub-agent
      put(path.join(m.projects, `-p/${uuid(n)}.jsonl`), turn('question', 'answer') + (excluded === 'at once' && !isLast ? marked : '') + more);
      wanted[`-p/${uuid(n)}`] = TURNS[excluded];
      if (subagent === 'none') return;
      put(path.join(m.projects, `-p/${uuid(n)}/subagents/agent-a.jsonl`), turn('question', 'answer') + (subagent === 'marked' ? marked : '') + more);
      wanted[`-p/${uuid(n)}/subagents/agent-a`] = subagent === 'marked' ? 0 : TURNS[excluded];
    });
    write(false);
    await WAYS[ways[0]]([]);
    const link = path.join(m.dir, 'link.sqlite'); // the note is left by a program that opened the database under another name
    fs.symlinkSync(m.dbFile, link);
    sessions.forEach(({ excluded }, n) => {
      if (excluded === 'later') fs.appendFileSync(path.join(m.projects, `-p/${uuid(n)}.jsonl`), marked);
      if (excluded === 'by a note') stageSessionExclusion(uuid(n), link);
    });
    await WAYS[ways[1]]([]);
    write(true);
    await WAYS[ways[2]]([]);
    const rows = query<{ name: string; turns: number }>(`
      SELECT replace(replace(archive_path, ? || '/', ''), '.2.jsonl', '.jsonl') AS name, count(DISTINCT user_message) AS turns
      FROM exchanges GROUP BY 1`, m.archive);
    for (const name of Object.keys(wanted)) expect(rows.find((row) => row.name === `${name}.jsonl`)?.turns ?? 0, name).toBe(wanted[name]);
  }, { runs: 40 });

  it.each<[string, (at: string) => void, RegExp, string[]]>([
    ['a link to a disk that is not there', (at) => fs.symlinkSync(path.join(m.dir, 'no disk'), at), /ENOENT/, ['-a', '-z']],
    ['a link that leads to itself', (at) => fs.symlinkSync(at, at), /ELOOP/, ['-a', '-z']],
    ['a folder that nobody may read', (at) => fs.mkdirSync(at, { mode: 0 }), /EACCES/, ['-a', '-z', '-p/s', '-p/s/subagents', '-p/s/subagents/wf']],
  ])('%s is an error, and all others are taken; the next run looks again', async (_, make, error, names) => {
    for (const root of ['projects', 'archive'] as const) for (const name of names) {
      newMachine();
      put(path.join(m.projects, `-p/${uuid(1)}.jsonl`), turn('question', 'answer'));
      put(path.join(m.archive, `-p/${uuid(2)}.jsonl`), turn('question', 'answer'));
      const at = path.join(m[root], name);
      fs.mkdirSync(path.dirname(at), { recursive: true });
      make(at);
      for (let run = 0; run < 2; run++) {
        const { errors } = await syncConversations(conversationSources());
        expect(new Set(errors.map((e) => JSON.stringify([e.file.startsWith(at), error.test(e.error)])))).toEqual(new Set(['[true,true]']));
        expect(query('SELECT 1 FROM exchanges')).toHaveLength(2);
      }
      if (fs.lstatSync(at).isDirectory()) fs.chmodSync(at, 0o700);
      fs.rmSync(at, { recursive: true });
      expect((await syncConversations(conversationSources())).errors).toEqual([]);
    }
  });

  it('indexing one session finds the file with its whole id, says what came of it and leaves the environment as it was', async () => {
    const id = uuid(1);
    const files = (): string[] => [path.join(m.projects, `-p/${id}.jsonl`), path.join(otherAgent(), `-p/${uuid(2)}/subagents/${id}.jsonl`)];
    const invalid = ['', 'abc', id.slice(0, 8), `${id}0`, `../${id}`, `${id}.jsonl`];
    for (const asked of [...invalid, uuid(3), id]) for (const there of [[], [0], [1], [0, 1]]) {
      newMachine();
      for (const n of there) put(files()[n], turn(`file ${n}`, 'answer'));
      const isFound = asked === id && there.length > 0;
      const environment = { ...process.env };
      const status = isFound ? 'indexed' : 'no_transcript';
      expect(await preindexSession(asked), `${asked} ${there}`).toEqual({ status: invalid.includes(asked) ? 'invalid_session_id' : status });
      expect({ ...process.env }).toEqual(environment);
      expect(query('SELECT user_message AS text FROM exchanges')).toEqual(isFound ? [{ text: `file ${there[0]}` }] : []);
    }
    put(files()[0], turn('file 0', 'answer') + turn(EXCLUSION_MARKERS[0], 'fine'));
    expect(await preindexSession(id)).toEqual({ status: 'excluded_marker' });
    during.embedding = () => { throw new Error('no model'); };
    put(path.join(m.projects, `-p/${uuid(4)}.jsonl`), turn('question', 'answer'));
    expect(await preindexSession(uuid(4))).toEqual({ status: 'failed', error: 'no model' });
    expect(process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(givenTokenLimit); // what is imported does not set it either
  });
});

describe('summaries', () => {
  const HOUR = 3_600_000;
  const anyTalk = fc.record({
    kind: fc.constantFrom('talk', 'talk', 'talk', 'only noise', 'excluded', 'excluded while it is asked', 'sub-agent'),
    failures: fc.constantFrom(0, 0, 1, 2, 99), hoursOld: fc.constantFrom(0, 0.75, 1.5),
  });
  forAll('one run writes as many as it may, three at a time, those that failed least first; in the end every quiet conversation has one, whatever fails', [
    fc.array(anyTalk, { minLength: 1, maxLength: 7 }), fc.integer({ min: 1, max: 4 }),
  ], async (talks, limit) => {
    newMachine();
    let now = Date.UTC(2026, 9, 1);
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(now);
    const conversations = talks.map(({ kind, failures, hoursOld }, n) => {
      const name = kind === 'sub-agent' ? `-p/${uuid(99)}/subagents/agent-${n}.jsonl` : `-p/${uuid(n)}.jsonl`;
      const quietAt = now + (1 - hoursOld) * HOUR;
      const question = { 'only noise': OBSERVER_PROMPT_PREFIX, 'excluded': EXCLUSION_MARKERS[0] }[kind as string] ?? 'question';
      const timestamp = new Date(now - hoursOld * HOUR).toISOString();
      put(path.join(m.projects, name), line('user', question, { timestamp }) + line('assistant', `it is number ${n}. ${'x'.repeat(100)}`, { timestamp }));
      return { n, kind, failures, dueAt: quietAt, failed: 0, isDone: !/^talk|while/.test(kind), summary: summaryPathFor(path.join(m.archive, name)) };
    });
    const numberIn = (prompt: string): number => Number(/it is number (\d+)/.exec(prompt)![1]);
    model.says = (prompt) => {
      const { n, kind, failures, failed } = conversations[numberIn(prompt)];
      if (kind === 'excluded while it is asked') stageSessionExclusion(uuid(n));
      return [failed < failures ? result('API Error: 529 overloaded', { is_error: true }) : result(`<summary>all of ${n}</summary>`)];
    };
    const { files } = await syncConversations(conversationSources());
    for (let round = 0; round < 3 || conversations.some((c) => !c.isDone && c.kind === 'talk' && c.failures < 99); round++) {
      expect(round).toBeLessThan(60);
      const isTaken = round === 1; // by another run
      const lock = isTaken ? takeLock(path.join(m.index, 'sync-summaries.lock')) : undefined;
      const due = conversations.filter((c) => !isTaken && !c.isDone && c.dueAt <= now).sort((a, b) => a.failed - b.failed).slice(0, limit);
      const failing = due.filter((c) => c.failed < c.failures);
      Object.assign(model, { asked: [], most: 0 });
      const run = { copied: 0, skipped: 0, indexed: 0, summarized: 0, errors: [] as Array<{ file: string; error: string }> };
      await summarizeConversations(files, run, { limit });
      if (lock?.acquired) lock.release();
      expect([model.asked.map(({ prompt }) => numberIn(prompt)), model.most]).toEqual([due.map((c) => c.n), Math.min(3, due.length)]);
      expect(run.errors.map(({ error }) => error.split(':')[0])).toEqual(failing.map(() => 'Summary generation failed'));
      for (const c of due) c.isDone = !failing.includes(c) || c.kind !== 'talk';
      for (const c of failing) c.dueAt = now + HOUR * 2 ** Math.min(c.failed++, 7);
      vi.setSystemTime(now += (round < 2 ? 0.5 : 5) * HOUR);
    }
    for (const { n, kind, failures, summary } of conversations) {
      expect(fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : undefined, kind).toBe(kind === 'talk' && failures < 99 ? `all of ${n}` : undefined);
    }
    expect(query('SELECT 1 FROM exchanges')).toHaveLength(talks.filter(({ kind }) => kind !== 'only noise' && kind !== 'excluded').length);
  }, { runs: 25 });

  it.each(['index-all', 'index-cleanup', 'index-session'])('%s writes all that are missing, however new; where one fails, its turns are indexed all the same', async (way) => {
    newMachine();
    const names = Array.from({ length: 12 }, (_, n) => uuid(n));
    names.forEach((name, n) => put(path.join(m.projects, `-p/${name}.jsonl`), turn(`question ${n}.`, 'answer '.repeat(20))));
    const noise = uuid(99); // the index has nothing of it, so there is nothing to summarize
    put(path.join(m.projects, `-p/${noise}.jsonl`), turn(`${OBSERVER_PROMPT_PREFIX} question 99.`, 'answer '.repeat(20)));
    model.says = (prompt) => [prompt.includes('question 3.') ? result('API Error: 529 overloaded', { is_error: true }) : result('<summary>fine</summary>')];
    const index = { 'index-all': indexConversations, 'index-cleanup': indexUnprocessed }[way] ?? ((...how) => indexSession(names[3], ...how));
    expect((await index(4, false)).errors.map(({ file }) => path.basename(file))).toEqual([`${names[3]}.jsonl`]);
    const written = names.filter((name) => fs.existsSync(path.join(m.archive, `-p/${name}-summary.txt`)));
    expect([query('SELECT 1 FROM exchanges').length, written.length, model.most]).toEqual(way === 'index-session' ? [1, 0, 1] : [12, 11, 4]);
    if (way === 'index-session') expect((await indexSession(noise, 4, false)).errors).toEqual([]);
    expect(model.asked.filter(({ prompt }) => prompt.includes('question 99.'))).toEqual([]);
    expect(archived().has(path.join(m.archive, `-p/${noise}-summary.txt`))).toBe(false);
  });

  /** How a call to the model can end, and what comes of it. */
  const failed = (text: string, more: Message = {}): Message => result(`API Error: ${text}`, { is_error: true, ...more });
  const ENDS: Record<string, ['passed' | 'refused' | 'rejected' | 'failed' | 'asked again', (n: number) => Message[]]> = {
    'a summary': ['passed', (n) => [result(`Here is\n<summary>\npart ${n}\n</summary>`)]],
    'a summary without tags': ['passed', (n) => [result(` part ${n}\n`)]],
    'a summary about an API error': ['passed', (n) => [result(`<summary>part ${n}</summary> API Error: thinking.budget_tokens`)]],
    'nothing': ['failed', () => [result('<summary> </summary>')]],
    'no text': ['failed', () => [{ ...result(''), result: undefined }]],
    'no end': ['failed', () => [{ type: 'assistant' }]],
    'a refusal': ['refused', () => [result('I cannot help with that', { stop_reason: 'refusal' })]],
    'a refusal by the service': ['refused', () => [{ type: 'system', subtype: 'model_refusal_no_fallback' }, failed('400 refused')]],
    'a rejection': ['rejected', () => [failed('400 prompt is too long')]],
    'an answer that is cut off': ['failed', () => [{ type: 'assistant', error: 'max_output_tokens' }, failed('400 max_tokens')]],
    'an outage': ['failed', () => [failed('529 overloaded')]],
    'a broken connection': ['failed', () => { throw new Error('socket hang up'); }],
    'too small a budget for thinking': ['asked again', () => [failed('400 thinking.budget_tokens must be greater')]],
  };
  /** What the summary of so many turns has to be when the calls end like this: a text, or undefined for an error. */
  function expected(turns: number, ends: string[]): { summary?: string; calls: number } {
    let calls = 0;
    const ask = (): { is: string; text: string } => {
      let [is] = ENDS[ends[calls++ % ends.length]];
      if (is === 'asked again') [is] = ENDS[ends[calls++ % ends.length]];
      return { is: is === 'asked again' ? 'rejected' : is, text: `part ${calls}` };
    };
    const parts = turns > 15 ? Math.ceil(turns / 8) : 0;
    const passed: string[] = [];
    let refused = 0;
    let rejected = 0; // since the last one that passed
    for (let i = 0; i < parts; i++) {
      const { is, text } = ask();
      if (is === 'passed') passed.push(text);
      if (is === 'refused') refused++;
      if (is !== 'refused') rejected = is === 'rejected' ? rejected + 1 : 0;
      if (is === 'failed' || rejected === 2) return { calls };
    }
    if (parts > 0 && passed.length === 0) return { calls, summary: refused === parts ? REFUSED_SUMMARY : undefined };
    const { is, text } = ask();
    if (parts > 0) return { calls, summary: is === 'passed' ? text : passed.join(' ') };
    return { calls, summary: { passed: text, refused: REFUSED_SUMMARY }[is] };
  }
  const anyEnd = fc.oneof(fc.constant('a summary'), fc.constantFrom(...Object.keys(ENDS)));
  forAll('a summary is what the model said of all or, where it will not, of the parts it took; an error leaves none and ends it; no prompt is too long', [
    fc.constantFrom(1, 2, 15, 16, 17, 25, 40), fc.array(anyEnd, { minLength: 1, maxLength: 7 }), fc.constantFrom(100, 100, 100, 30_000),
    fc.subarray(ENDPOINT),
  ], async (count, ends, chars, settings) => {
    newMachine();
    for (const [name] of ENDPOINT) delete process.env[name];
    for (const [name, itsName] of settings) process.env[name] = `own ${itsName}`;
    const env = settings.length === 0 ? undefined : { ...process.env, ...Object.fromEntries(settings.map(([, itsName]) => [itsName, `own ${itsName}`])) };
    model.asked = [];
    model.says = () => ENDS[ends[(model.asked.length - 1) % ends.length]][1](model.asked.length);
    const turns = Array.from({ length: count }, (_, i) => ({ userMessage: `question ${i}. ${'x'.repeat(chars)}`, assistantMessage: `answer ${i}.` }));
    const summary = await summarizeConversation(turns).catch(() => undefined);
    expect({ summary, calls: model.asked.length }).toEqual({ summary: undefined, ...expected(count, ends) });

    const told: number[] = [];
    for (const [i, { prompt, options }] of model.asked.entries()) {
      const isSecondTry = prompt === model.asked[i - 1]?.prompt;
      const inIt = [...prompt.matchAll(/User: question (\d+)\. (x+)…?\n\nAgent: answer \1\./g)];
      const kept = inIt.length * chars > 150_000 ? 75_000 / inIt.length : chars; // of each, when they are too long together
      expect(inIt.filter(([, , text]) => Math.abs(text.length - kept) > 20)).toEqual([]);
      if (!isSecondTry) told.push(...inIt.map(([, n]) => Number(n)));
      expect(prompt.length).toBeLessThan(153_000);
      expect(options).toMatchObject({ settingSources: [], tools: [], strictMcpConfig: true, env });
      expect([options.resume, options.continue, options.model === 'sonnet']).toEqual([undefined, undefined, isSecondTry]);
      const itself = path.join(m.projects, 'itself.jsonl'); // the transcript of this call
      put(itself, line('user', prompt));
      expect((await parseGuarded(itself, 'p', itself)).excluded).toBe(true);
    }
    expect(told).toEqual(turns.map((_, i) => i).slice(0, summary ? count : told.length));
  }, { runs: 250 });
});

describe('the sync command', () => {
  class Ended extends Error {}
  const lockDir = (): string => path.join(m.home, '.claude/run-locks/memory-bank-sync.lock');
  const lastSync = (): string => path.join(m.index, 'sync.last');
  const log = () => jsonLines(path.join(m.index, 'logs/sync.jsonl'));
  let runs = 0;
  /** The program, in this process; `exit` ends it as it would: what listens for the end is called, and nothing more is written. */
  async function command(args: string[] = [], stops: Partial<typeof life> = {}): Promise<{ status: number; out: string; startsAnother: boolean }> {
    let out = '';
    for (const method of ['log', 'error'] as const) vi.spyOn(console, method).mockImplementation((...words) => { out += `${words.join(' ')}\n`; });
    const events = ['exit', 'SIGTERM', 'SIGINT'] as const;
    const before = new Set(events.flatMap((event) => process.listeners(event as 'exit')));
    const added = (event: string): NodeJS.ExitListener[] => process.listeners(event as 'exit').filter((listener) => !before.has(listener));
    let status: number | undefined;
    const end = (code: number): void => {
      if (status !== undefined) return;
      status = code;
      added('exit').forEach((listener) => listener(code));
      life.diesAt = 0;
    };
    vi.spyOn(process, 'exit').mockImplementation((code) => { end(Number(code ?? 0)); throw new Ended(); });
    const { argv } = process;
    const pid = Object.getOwnPropertyDescriptor(process, 'pid')!;
    process.argv = ['node', 'sync-cli.js', ...args];
    if (stops.diesAt || stops.endedAt) Object.defineProperty(process, 'pid', { value: 99_999_999, configurable: true });
    Object.assign(life, { steps: 0, ...stops });
    started.length = 0;
    const program = path.join(REPO, `src/sync-cli.ts?run=${++runs}`);
    try {
      await import(/* @vite-ignore */ program).catch((error) => { if (!(error instanceof Ended)) throw error; });
      end(Number(process.exitCode ?? 0));
    } finally {
      for (const event of events) added(event).forEach((listener) => process.off(event, listener));
      Object.assign(life, { diesAt: Infinity, endedAt: Infinity });
      Object.assign(process, { argv, exitCode: undefined });
      Object.defineProperty(process, 'pid', pid);
    }
    return { status: status!, out, startsAnother: started.length > 0 };
  }

  it.each([
    'it dies', 'it is told to end',
  ])('%s before any one of its steps, and then the sources are gone: the next run is due and puts all that is archived into the index', async (how) => {
    let saidSo = 0;
    for (let step = 1, isOver = false; !isOver; step += how === 'it dies' ? 1 : 3) {
      newMachine();
      const [grown, added, , , changed] = newTranscripts();
      for (const t of [grown, changed]) change(t, 'grows');
      expect((await command()).status).toBe(0);
      for (const t of [grown, added]) change(t, 'grows');
      change(changed, 'gets another end');
      const before = archivedLines();
      fs.rmSync(lastSync());

      const { status } = await command([], how === 'it dies' ? { diesAt: step } : { endedAt: step });
      isOver = status === 0;
      expect(opened.splice(0).filter((db) => db.open), `step ${step}`).toEqual([]);
      if (status === 143) {
        expect([log().at(-1)?.action, log().at(-1)?.signal, fs.existsSync(lockDir())], `step ${step}`).toEqual(['terminated', 'SIGTERM', false]);
        saidSo++;
      }
      expect((await command(['--background'])).startsAnother).toBe(!isOver);
      if (step % 4 !== 0) fs.rmSync(m.projects, { recursive: true });
      expect((await command()).status, `step ${step}`).toBe(0);
      const now = archivedLines();
      expect([...before].filter((l) => !now.has(l))).toEqual([]);
      await expectIndexIsTheArchive();
      if (step % 4 === 0) expect([...archived().keys()].filter((name) => name.endsWith('.jsonl.tmp')), `step ${step}`).toEqual([]);
      if (isOver) expect([step > 40, saidSo > 10]).toEqual([true, how === 'it is told to end']);
    }
  });

  it('in the background it leaves out what is due only later: less than the interval since a sync that came to its end', async () => {
    newMachine();
    vi.useFakeTimers({ toFake: ['Date'] });
    const known = [-60, 0, 29.999, 30, 599.999, 600, 699.999, 700, 86_399.999, 86_400].map((age): [string, number] => [String(Date.now() - age * 1000), age]);
    const ages: Array<[string | undefined, number]> = [[undefined, NaN], ['', NaN], ['yesterday', NaN], ['0', NaN], ['-5', NaN], ...known];
    const isTaken = ['0', '30', ' 700 ', '86400'].map((setting): [string, number] => [setting, Number(setting)]);
    const isNot = [undefined, '', ' ', '86401', '1.5', '-1', 'soon'].map((setting): [string | undefined, number] => [setting, 600]);
    for (const [last, age] of ages) for (const [setting, interval] of [...isTaken, ...isNot]) {
      if (last === undefined) fs.rmSync(lastSync(), { force: true }); else put(lastSync(), last);
      if (setting === undefined) delete process.env.MEMORY_BANK_SYNC_MIN_INTERVAL_S; else process.env.MEMORY_BANK_SYNC_MIN_INTERVAL_S = setting;
      const { status, startsAnother } = await command(['--background']);
      expect([status, startsAnother], `${age} s ago, ${setting}`).toEqual([0, !(age >= 0 && age < interval)]);
      if (startsAnother) expect(started).toEqual([{ args: [path.join(REPO, 'dist/sync-cli.js')], options: { detached: true, stdio: 'ignore', windowsHide: true } }]);
    }
    vi.stubEnv('MEMORY_BANK_SESSION_START_SPAWN', '0');
    expect(await command(['--background'])).toMatchObject({ status: 0, startsAnother: false, out: expect.stringContaining('Sync skipped - MEMORY_BANK_') });
  });

  forAll('it says how it went: by its exit code, by one line in its log, and by whether the next one in the background is due', [
    fc.constantFrom(0, 0, 1, 25), fc.uniqueArray(fc.constantFrom('codex', '다른 에이전트', 'a (b): c'), { maxLength: 3 }), fc.boolean(), fc.boolean(),
  ], async (unreadable, agents, wasJustRun, hasLog) => {
    newMachine();
    if (!hasLog) put(path.join(m.index, 'logs'), 'no folder');
    if (wasJustRun) put(lastSync(), String(Date.now()));
    const folders = [m.projects, ...agents.map((name) => path.join(m.dir, name))];
    process.env.MEMORY_BANK_AGENT_SOURCES = JSON.stringify(agents.map((name, i) => ({ name, sourceDir: folders[i + 1] })));
    folders.forEach((folder, i) => put(path.join(folder, `-p/${uuid(i)}.jsonl`), turn(`question ${i}`, 'answer')));
    const bad = Array.from({ length: unreadable }, (_, n) => path.join(m.projects, `-p/unreadable-${n}.jsonl`));
    for (const file of bad) { put(file, turn('late', 'answer')); fs.chmodSync(file, 0); }
    const { status, out } = await command();
    expect(out.match(/^Source: .*/gm)).toEqual(folders.map((folder, i) => `Source: ${folder} (${['claude-code', ...agents][i]})`));
    expect([status, out.includes('Sync complete'), fs.existsSync(lockDir())]).toEqual([unreadable > 0 ? 1 : 0, unreadable === 0, false]);
    const counts = { copied: folders.length, skipped: 0, indexed: folders.length, summarized: folders.length, errors: unreadable };
    const logged = { action: unreadable > 0 ? 'failed' : 'ran', version: ownVersion(), pid: process.pid, ...counts };
    expect(log()).toEqual(hasLog ? [expect.objectContaining(logged)] : []);
    expect((log()[0]?.error_samples as unknown[] | undefined)?.length).toBe(hasLog && unreadable > 0 ? Math.min(20, unreadable) : undefined);
    expect(new Set(query('SELECT coding_agent AS name FROM exchanges'))).toEqual(new Set(['claude-code', ...agents].map((name) => ({ name }))));
    const isNextDue = async (): Promise<boolean> => (await command(['--background'])).startsAnother;
    expect(await isNextDue(), 'when some conversations failed').toBe(unreadable > 0);
    for (const file of bad) fs.chmodSync(file, 0o600);
    expect([(await command()).status, query('SELECT 1 FROM exchanges').length]).toEqual([0, folders.length + unreadable]);
    process.env.MEMORY_BANK_CONFIG_DIR = path.join(m.dir, 'another index of the same home folder');
    expect(await isNextDue()).toBe(true);
    process.env.MEMORY_BANK_CONFIG_DIR = m.dir;
    for (const file of [m.dbFile, `${m.dbFile}-wal`, `${m.dbFile}-shm`]) fs.rmSync(file, { force: true });
    fs.mkdirSync(m.dbFile);
    expect([(await command()).status, await isNextDue()], 'the run itself failed').toEqual([1, true]);
  }, { runs: 12 });

  it('one runs at a time: it makes way for a sync that lives, unless that is an older one, which it ends', async () => {
    const version = ownVersion();
    const { spawn: start } = await vi.importActual<{ spawn: typeof spawn }>('node:child_process');
    const older = start(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'sync-cli.js'], { stdio: 'ignore' });
    const held = (holder: object) => () => put(path.join(lockDir(), 'pid'), JSON.stringify(holder), Date.now() / 1000);
    const states: Array<[string, () => void, number, 'ran' | 'failed' | undefined, RegExp]> = [
      ['the folder is not there yet', () => {}, 0, 'ran', /Sync complete/],
      ['its owner is gone', held({ pid: 99_999_999, version }), 0, 'ran', /Sync complete/],
      ['its owner lives', held({ pid: process.pid, version }), 0, undefined, /already running/],
      ['a newer one lives', held({ pid: process.pid, version: '999.0.0' }), 0, undefined, /already running/],
      ['an older one is said to live, but its process is something else now', held({ pid: process.pid, version: '1.0.0' }), 0, undefined, /already running/],
      ['an older one lives', held({ pid: older.pid, version: '1.0.0' }), 0, 'ran', /Preempting.*\n[^]*Sync complete/],
      ['it cannot be made', () => put(path.dirname(lockDir()), 'a file'), 1, 'failed', /cannot take the sync lock/],
    ];
    try {
      for (const [what, make, status, logged, says] of states) {
        newMachine();
        make();
        const run = await command();
        expect([run.status, log()[0]?.action, run.out], what).toEqual([status, logged, expect.stringMatching(says)]);
        expect([fs.existsSync(m.dbFile), fs.existsSync(lockDir())], what).toEqual([logged === 'ran', logged === undefined]);
      }
    } finally {
      older.kill('SIGKILL');
    }
  });
});
