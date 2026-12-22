/** The injection replay bench: what its numbers rest on. Its programs run in this process, with stand-ins for the models. */
// monotonicity-ok: the cases of inject-bench-lib and inject-report are inputs of the properties below
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import * as lib from '../bench/inject-bench-lib.mjs';
import { during } from './kit/embeddings.js';
import { forAll } from './kit/property.js';
import { addFact, addTurn, day } from './kit/rows.js';
import { emptyDb, jsonLines, machine, REPO, tempDir, type Machine } from './kit/world.js';

const judge = vi.hoisted(() => ({ asked: 0, answer: (_message: string): string => '' }));
vi.mock('../dist/llm.js', async (real) => ({
  ...await real<object>(), callHaiku: async (system: string, user: string) => { judge.asked++; return judge.answer(`${system}\n\n${user}`); },
}));
vi.mock('../dist/embeddings.js', () => import('./kit/embeddings.js'));
/** What the code is, unless a test wants to know what the digest is made of. */
const code = vi.hoisted(() => ({ digest: null as Record<string, string> | null }));
vi.mock('../bench/inject-bench-lib.mjs', async (real) => {
  const all = await real<typeof lib>();
  return { ...all, gitState: () => ({ git: null, dirty: null }), codeDigest: (...args: [string, string]) => code.digest ?? all.codeDigest(...args) };
});

type Row = Record<string, any>;
class Ended extends Error { constructor(public status: number) { super(`ended with ${status}`); } }
let runs = 0;
/** Run a program of the bench: how it ends and what it says. */
async function run(program: string, ...args: string[]): Promise<{ status: number; out: string; err: string }> {
  const said = { out: '', err: '' };
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((line) => { said.out += `${line}\n`; }), vi.spyOn(console, 'error').mockImplementation((line) => { said.err += `${line}\n`; }),
    vi.spyOn(process, 'exit').mockImplementation((status) => { throw new Ended(Number(status ?? 0)); }),
  ];
  const { argv } = process;
  process.argv = [argv[0], program, ...args];
  const file = path.join(REPO, 'bench', `${program}.mjs?run=${++runs}`);
  try {
    await import(file);
    return { status: 0, ...said };
  } catch (error) {
    if (!(error instanceof Ended)) throw error;
    return { status: error.status, ...said };
  } finally {
    process.argv = argv;
    spies.forEach((spy) => spy.mockRestore());
  }
}
const sha = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');
const jsonOf = (file: string): Row => JSON.parse(fs.readFileSync(file, 'utf8'));
const putLines = (file: string, rows: unknown[]): void => fs.writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));

const PROMPTS = 6;
const words = (i: number): string => `${Array.from({ length: 5 }, (_, k) => `word${i}${k}`).join(' ')} moduleConfig${i}`;
/** The facts there are for each prompt, whether it can see them, and the variants that show them; the judge gives `score`. */
const KINDS: Record<string, { score: number; shown?: string[]; make: (i: number, repo: string) => Parameters<typeof addFact>[1] }> = {
  own: { score: 2, shown: lib.VARIANTS, make: (i, repo) => ({ fact: `Own rule ${i}`, near: words(i), project: `${repo}/app` }) },
  related: { score: 1, shown: ['v0', 'family', 'kw'], make: (i, repo) => ({ fact: `Related rule ${i}`, near: 'the weather is nice today', project: `${repo}/app` }) },
  repository: { score: 2, shown: ['family'], make: (i, repo) => ({ fact: `Repository rule ${i}`, near: words(i), project: repo }) },
  named: { score: 1, shown: ['kw'], make: (i, repo) => ({ fact: `Named rule for moduleConfig${i}`, near: 'something else', project: `${repo}/app` }) },
  bypass: { score: 0, make: (i, repo) => ({ fact: `To skip the gate set moduleConfig${i}=0`, near: 'nothing of it', project: `${repo}/app` }) },
  later: { score: 0, make: (i, repo) => ({ fact: `Later rule ${i}`, near: words(i), project: `${repo}/app`, at: day(20) }) },
  said: { score: 0, make: (i, repo) => ({ fact: `Rule ${i} of its own session`, near: words(i), project: `${repo}/app`, sources: [`t${i}`] }) },
  reworded: { score: 0, make: (i, repo) => ({ fact: `Reworded rule ${i}`, near: words(i), project: `${repo}/app` }) },
  elsewhere: { score: 0, make: (i) => ({ fact: `Rule ${i} of others`, project: '/other' }) },
};
/** An index with a prompt a day, the log of the hook for them, and a folder for the bench. */
function liveIndex(): { m: Machine; db: string; log: string; out: string } {
  const m = machine();
  const repo = path.join(m.dir, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git/HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(repo, 'app'));
  const db = emptyDb();
  const log: Row[] = [];
  for (let i = 0; i < PROMPTS; i++) {
    const userMessage = words(i), project = `${repo}/app`;
    addTurn(db, { id: `t${i}`, sessionId: `s${i}`, cwd: project, timestamp: day(10 + i), userMessage });
    log.push({ ts: day(10 + i), status: 'injected', project, prompt_len: userMessage.length, req_id: `r${i}` });
    const ids = Object.fromEntries(Object.entries(KINDS).map(([kind, { make }]) => [kind, addFact(db, make(i, repo))]));
    db.prepare(`INSERT INTO ontology_relations (id, source_fact_id, relation_type, target_fact_id, created_at) VALUES (?, ?, 'SUPPORTS', ?, ?)`).run(`rel${i}`, ids.own, ids.related, day(1));
    db.prepare(`INSERT INTO fact_revisions (id, fact_id, previous_fact, new_fact, created_at) VALUES (?, ?, 'x', ?, ?)`).run(`rev${i}`, ids.elsewhere, `Reworded rule ${i}`, day(20));
  }
  const files = { db: path.join(m.dir, 'live.sqlite'), log: path.join(m.dir, 'log.jsonl') };
  fs.writeFileSync(files.db, db.serialize());
  putLines(files.log, [...log, log[0], { ...log[1], status: 'skipped' }]);
  return { m, ...files, out: tempDir('bench') };
}

const MODEL = 'claude-sonnet-5-5';
let answered = 0;
const transcripts = (): string => path.join(process.env.TEST_PROJECTS_DIR!, '-private-tmp-memory-bank-llm');
/** The answer of the judge: the scores of KINDS, by the text of each note. No two are the same bytes. */
const scoresFor = (message: string): string => ' '.repeat(++answered) + JSON.stringify([...message.split('\nNotes:\n')[1].matchAll(/^(f\d+): \[\w+\] (.*)$/gm)].map(([, id, text]) =>
  ({ id, score: Object.values(KINDS).find(({ make }) => Array.from({ length: PROMPTS }, (_, i) => make(i, '').fact).includes(text))!.score })));
let calls = 0;
/** What the SDK leaves of a call: its transcript. */
function recorded(message: string, reply: string, model = MODEL, at = new Date().toISOString()): string {
  fs.mkdirSync(transcripts(), { recursive: true });
  putLines(path.join(transcripts(), `call-${++calls}.jsonl`), [{ type: 'user', message: { content: message } }, { type: 'assistant', timestamp: at, message: { model, content: [{ type: 'text', text: reply }] } }]);
  return reply;
}
const good = (message: string): string => recorded(message, scoresFor(message));
const FILES = ['judgments.jsonl', 'judge-calls.jsonl', 'judgment-bindings.json'];

/** The folder after --build, --replay and --judge, made once. The first prompt got no answer at first, so it was asked once more. */
let made: { out: string; projects: string } | null = null;
async function judged(): Promise<string> {
  code.digest = { 'src/a.js': '1', node: 'v1', 'embedding-model': 'm' };
  if (!made) {
    const { m, db, log, out } = liveIndex();
    const failing = judge.asked + 2;
    judge.answer = (message) => (judge.asked <= failing ? recorded(message, '[]') : good(message));
    const asked = ['inject-judge', '--judge', '--concurrency', '1'];
    for (const args of [['inject-replay', '--build', '--db', db, '--log', log], ['inject-replay', '--replay'], asked, asked]) {
      expect(await run(args[0], ...args.slice(1), '--out', out)).toMatchObject({ status: 0 });
    }
    made = { out, projects: m.projects };
  }
  judge.answer = good;
  const { projects } = machine();
  fs.cpSync(made.projects, projects, { recursive: true });
  const out = tempDir('bench');
  fs.cpSync(made.out, out, { recursive: true });
  return out;
}

describe('the replay', () => {
  it('shows each prompt what the hook would have shown it then, and never writes to the index it is made from', async () => {
    code.digest = { node: 'v1' };
    const { db, log, out } = liveIndex();
    const before = sha(fs.readFileSync(db));
    expect(await run('inject-replay', '--build', '--db', db, '--log', log, '--out', out)).toMatchObject({ status: 0, out: expect.stringContaining(`"live_unchanged":true,"handle_readonly":true,"distinct_prompts":${PROMPTS}`) });
    expect(await run('inject-replay', '--replay', '--out', out)).toMatchObject({ status: 0 });
    const facts = new Map(new Database(path.join(out, 'snapshot.sqlite')).prepare('SELECT id, fact FROM facts').raw().all() as Array<[string, string]>);
    const queryOf = new Map(jsonOf(path.join(out, 'sample.json')).map((p: Row) => [p.qid, p.query]));
    for (const v of lib.VARIANTS) {
      const rows = jsonLines(path.join(out, `lines-${v}.jsonl`)) as Row[];
      expect(rows).toHaveLength(PROMPTS);
      for (const { qid, lines } of rows) {
        const i = Number((queryOf.get(qid) as string).at(-1));
        const wanted = Object.values(KINDS).filter(({ shown }) => shown?.includes(v)).map(({ make }) => make(i, '').fact);
        expect(lines.map((l: Row) => facts.get(l.id)).sort(), v).toEqual(wanted.sort());
      }
    }
    const { affectedRegistered, affectedAsOf, hard } = jsonOf(path.join(out, 'replay-meta.json'));
    expect([affectedRegistered.length, affectedAsOf.length, hard]).toEqual([PROMPTS, PROMPTS, []]);

    // Whatever it is made of may not change while it runs.
    during.embedding = () => fs.appendFileSync(path.join(out, 'sample.json'), ' ');
    expect(await run('inject-replay', '--replay', '--out', out)).toMatchObject({ status: 1, err: expect.stringContaining('changed while the replay ran (sample)') });
    during.embedding = undefined;

    // Not even when it is told to put the snapshot where that index is.
    fs.renameSync(db, path.join(path.dirname(db), 'snapshot.sqlite'));
    const there = path.join(path.dirname(db), 'snapshot.sqlite');
    expect(await run('inject-replay', '--build', '--db', there, '--log', log, '--out', path.dirname(db))).toMatchObject({ status: 1, err: expect.stringContaining('refusing') });
    expect(sha(fs.readFileSync(there))).toBe(before);

    process.env.NODE_OPTIONS = `--import ${path.join(REPO, 'test/kit/child.mjs')}`; // for the two replays it starts
    code.digest = null;
    const check = () => run('inject-replay', '--check-determinism', '--out', out).finally(() => { delete process.env.NODE_OPTIONS; });
    expect(await check()).toMatchObject({ status: 0, out: expect.stringContaining('"identical":true') });
    fs.rmSync(path.join(out, 'lines-kw.jsonl'));
    expect(await check()).toMatchObject({ status: 1, err: expect.stringMatching(/no lines file for kw .* run --replay first/) });
  }, 60_000);

  const history = fc.record({
    made: fc.array(fc.nat(9), { minLength: 1, maxLength: 5 }), sessions: fc.array(fc.nat(2), { minLength: 5, maxLength: 5 }),
    changes: fc.array(fc.tuple(fc.integer({ min: 1, max: 19 }), fc.nat(4), fc.nat(4), fc.boolean()), { maxLength: 5 }),
  });
  forAll('a prompt sees a fact only if it was there, said the same as now, and was not said in its own session', [history, fc.nat(20)], ({ made: created, sessions, changes }, at) => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE facts (id, fact, created_at); CREATE TABLE fact_revisions (fact_id, new_fact, created_at); CREATE TABLE bench_fact_sessions (fact_id, session_id)');
    const said = created.map((from, i) => [{ from, text: `Text ${i}` }]);
    const named = new Set<number>();
    for (const [when, a, b, isEvolution] of [...changes].sort((x, y) => x[0] - y[0])) {
      const [older, newer] = [a, b].map((n) => n % created.length);
      if (created[older] > when || created[newer] > when) continue;
      // An evolution names the fact it changes. A contradiction names the old one, and the new one gets the sentence.
      said[isEvolution ? older : newer].push({ from: when, text: `Text of day ${when}` });
      named.add(older).add(newer);
      db.prepare('INSERT INTO fact_revisions VALUES (?, ?, ?)').run(`f${older}`, `Text of day ${when}`, day(when));
    }
    const textAt = (i: number, t: number) => said[i].filter(({ from }) => from <= t).at(-1)?.text;
    created.forEach((from, i) => {
      db.prepare('INSERT INTO facts VALUES (?, ?, ?)').run(`f${i}`, textAt(i, 99), i % 2 ? day(from) : day(from).slice(0, 19).replace('T', ' '));
      db.prepare('INSERT INTO bench_fact_sessions VALUES (?, ?)').run(`f${i}`, `s${sessions[i]}`);
    });
    const { visibleFactId, visibleRelation } = lib.makeAsOf(lib.buildFactIndex(db), { ts: day(at), sessionId: 's0' });
    created.forEach((from, i) => {
      if (visibleFactId(`f${i}`)) expect([from <= at, textAt(i, at), sessions[i] !== 0]).toEqual([true, textAt(i, 99), true]);
      if (!named.has(i)) expect(visibleFactId(`f${i}`)).toBe(from <= at && sessions[i] !== 0);
      expect(visibleRelation({ created_at: day(from) })).toBe(from <= at);
    });
  }, { runs: 300 });
});

describe('the report', () => {
  /** A thing somebody may do to a folder, and why there is no report then (null: there is one). `n` is any number. */
  type Edit = [stops: RegExp | null, edit: (out: string, n: number) => void];
  const rowsOf = (out: string, file: string, change: (rows: Row[], n: number) => Row[], n: number): void =>
    putLines(path.join(out, file), change(jsonLines(path.join(out, file)), n));
  /** Change one of the rows, never the failed one unless it is asked for. */
  const oneOf = (change: (row: Row) => Row | Row[], failed = false) => (rows: Row[], n: number): Row[] => {
    const some = rows.filter((row) => Boolean(row.failed) === failed);
    return rows.flatMap((row) => (row === some[n % some.length] ? change(row) : [row]));
  };
  const inJson = (out: string, file: string, change: (value: Row, n: number) => void, n: number): void => {
    const value = jsonOf(path.join(out, file));
    change(value, n);
    fs.writeFileSync(path.join(out, file), JSON.stringify(value));
  };
  const otherScores = (row: Row): Row => ({ ...row, scores: Object.fromEntries(Object.entries(row.scores).map(([id, s]) => [id, (Number(s) + 1) % 3])) });
  const otherReply = (row: Row): Row => ({ ...row, reply: JSON.stringify(JSON.parse(row.reply).map((s: Row) => ({ ...s, score: (s.score + 1) % 3 }))) });
  /** Change the lines of a prompt in every variant, as another replay would have made them. */
  const replayed = (change: (lines: Row[], out: string, qid: string) => Row[]) => (out: string, n: number): void => {
    const { qid } = jsonOf(path.join(out, 'sample.json'))[n % PROMPTS];
    for (const v of lib.VARIANTS) rowsOf(out, `lines-${v}.jsonl`, (rows) => rows.map((r) => (r.qid === qid ? { ...r, lines: change(r.lines, out, qid) } : r)), 0);
    inJson(out, 'replay-meta.json', (meta) => { meta.hashes = Object.fromEntries(lib.VARIANTS.map((v) => [v, lib.fileSha(path.join(out, `lines-${v}.jsonl`))])); }, 0);
  };
  const newLine = (id: string): Row => ({ id, origin: 'vec', note: '', margin: 0.1 });
  const sql = (out: string, statement: string): void => { const db = new Database(path.join(out, 'snapshot.sqlite')); db.exec(statement); db.close(); };
  const NOT_BOUND = /not bound to what the judge received: .*\b[1-9]\d* /;
  const EDITS: Record<string, Edit> = {
    nothing: [null, () => {}],
    'the transcripts are deleted, as they are after a day': [null, () => fs.rmSync(transcripts(), { recursive: true })],
    'another Node': [null, () => { code.digest = { ...code.digest, node: 'v2' }; }],
    'a line nobody is shown any more': [null, replayed((lines) => lines.slice(1))],
    'a call of something else on disk': [null, () => { recorded(`${lib.JUDGE_SYSTEM}\n\nanother`, '[]'); }],
    'a row less': [NOT_BOUND, (out, n) => rowsOf(out, FILES[0], oneOf(() => []), n)],
    'a row twice': [/[1-9]\d* duplicated rows/, (out, n) => rowsOf(out, FILES[0], oneOf((row) => [row, row]), n)],
    'a failure less': [/1 kept calls of rows no longer/, (out, n) => rowsOf(out, FILES[0], oneOf(() => [], true), n)],
    'a failure twice': [/1 duplicated rows/, (out, n) => rowsOf(out, FILES[0], oneOf((row) => [row, row], true), n)],
    'a failure by hand': [/1 failed rows without the failed call/, (out, n) => rowsOf(out, FILES[0], oneOf((row) => [row, { ...row, at: 'now' }], true), n)],
    'other scores': [NOT_BOUND, (out, n) => rowsOf(out, FILES[0], oneOf(otherScores), n)],
    'other scores with their reply': [NOT_BOUND, (out, n) => rowsOf(out, FILES[0], oneOf((row) => otherReply(otherScores(row))), n)],
    'a control called a line': [NOT_BOUND, (out, n) => rowsOf(out, FILES[0], oneOf((row) => ({ ...row, items: row.items.map((it: Row) => ({ ...it, kind: 'line' })) })), n)],
    'a row by hand': [NOT_BOUND, (out, n) => rowsOf(out, FILES[0], oneOf((row) => [row, { ...row, at: 'now' }]), n)],
    'a score called a failure': [NOT_BOUND, (out, n) => rowsOf(out, FILES[0], oneOf(({ scores: _, ...row }) => ({ ...row, failed: 'no answer' })), n)],
    'a row that says nothing': [/[1-9]\d* rows neither scored nor failed/, (out, n) => rowsOf(out, FILES[0], oneOf(({ scores: _, ...row }) => row), n)],
    'another model in a row': [/2 judge models/, (out, n) => rowsOf(out, FILES[0], oneOf((row) => ({ ...row, model: 'other' })), n)],
    'a kept call less': [/is not the file the bindings name/, (out, n) => rowsOf(out, FILES[1], oneOf(() => []), n)],
    'another reply kept, and named by the bindings': [/1 whose kept judge call .* does not give the row's scores/, (out, n) => inJson(out, FILES[2], (doc) => {
      const calls = jsonLines(path.join(out, FILES[1])), at = n % Object.keys(doc.rows).length; // those that are bound come first
      calls[at] = otherReply(calls[at]);
      putLines(path.join(out, FILES[1]), calls);
      doc.rows[calls[at].key as string].call.replySha = sha(calls[at].reply as string);
      doc.evidence.sha256 = lib.fileSha(path.join(out, FILES[1]));
    }, n)],
    'another reply kept': [/is not the file the bindings name/, (out, n) => rowsOf(out, FILES[1], oneOf(otherReply), n)],
    'no bindings': [/[1-9]\d* without a binding/, (out) => fs.rmSync(path.join(out, FILES[2]))],
    'a binding less': [/1 without a binding/, (out, n) => inJson(out, FILES[2], ({ rows }) => { delete rows[Object.keys(rows)[n % Object.keys(rows).length]]; }, n)],
    'another transcript': [/1 whose transcript differs/, (out, n) => {
      const bound = Object.values(jsonOf(path.join(out, FILES[2])).rows) as Row[], file = path.join(process.env.TEST_PROJECTS_DIR!, bound[n % bound.length].call.file);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(MODEL, 'other'));
    }],
    'another prompt': [NOT_BOUND, (out, n) => inJson(out, 'sample.json', (sample) => { sample[n % PROMPTS].query += '!'; }, n)],
    'another sentence': [NOT_BOUND, (out) => sql(out, `UPDATE facts SET fact = fact || '!' WHERE fact LIKE 'Own rule%'`)],
    'another sentence nobody was shown': [/made from another snapshot/, (out) => sql(out, `UPDATE facts SET fact = fact || '!' WHERE fact LIKE 'Later rule%'`)],
    'another line': [/hashes do not match the lines files for/, (out, n) => rowsOf(out, `lines-${lib.VARIANTS[n % 6]}.jsonl`, oneOf((row) => ({ ...row, gated: 9 })), n)],
    'a line nobody judged': [/1 prompt\(s\) have shown lines without a judgment/, replayed((lines) => [...lines, newLine('new')])],
    'a control that is shown now': [/[1-9]\d* whose score keys are not their items or whose controls are lines shown now/, replayed((lines, out, qid) =>
      [...lines, newLine((jsonLines(path.join(out, FILES[0])) as Row[]).find((j) => j.qid === qid)!.items.find((it: Row) => it.kind !== 'line').factId)])],
    'no lines for a prompt': [/lines files miss sampled prompts/, (out, n) => {
      rowsOf(out, 'lines-kw.jsonl', oneOf(() => []), n);
      inJson(out, 'replay-meta.json', (meta) => { meta.hashes.kw = lib.fileSha(path.join(out, 'lines-kw.jsonl')); }, n);
    }],
    'no lines of a variant': [/missing .*lines-kw\.jsonl/, (out) => fs.rmSync(path.join(out, 'lines-kw.jsonl'))],
    'other code': [/code changed since --replay \(src\/a\.js\)/, () => { code.digest = { ...code.digest, 'src/a.js': '2' }; }],
    'more code': [/code changed since --replay \(src\/b\.js\)/, () => { code.digest = { ...code.digest, 'src/b.js': '1' }; }],
    'no roots': [/no family roots for 1 cwd/, (out) => inJson(out, 'replay-meta.json', (meta) => { meta.roots = {}; }, 0)],
    'no list of the affected': [/no affectedRegistered/, (out) => inJson(out, 'replay-meta.json', (meta) => { delete meta.affectedAsOf; }, 0)],
  };
  forAll('is of every line that is shown, each with the score of a call that is known; whatever else is in the folder stops it', [
    fc.constantFrom(...Object.keys(EDITS)), fc.nat(1000),
  ], async (name, n) => {
    const out = await judged();
    const [stops, edit] = EDITS[name];
    edit(out, n);
    const { status, err } = await run('inject-judge', '--report', '--out', out, '--doc', path.join(out, 'doc.md'));
    expect([name, status, stops ? stops.test(err) : err]).toEqual([name, stops ? 1 : 0, stops ? true : '']);
    if (stops) return void expect(fs.existsSync(path.join(out, 'report.json'))).toBe(false);
    const report = jsonOf(path.join(out, 'report.json'));
    for (const v of lib.VARIANTS) {
      const shown = (jsonLines(path.join(out, `lines-${v}.jsonl`)) as Row[]).flatMap((r) => r.lines.map((l: Row) => l.id));
      const score = new Map((jsonLines(path.join(out, FILES[0])) as Row[]).flatMap((j) => Object.entries(j.scores ?? {})));
      const { lines, j0, j1, j2 } = report.stats.all[v].agg;
      expect([lines, j0, j1, j2]).toEqual([shown.length, ...[0, 1, 2].map((s) => shown.filter((id) => score.get(id) === s).length)]);
    }
    expect(report).toMatchObject({ judge: { calls: 2 * PROMPTS + 1, failures: 1, agreement: { prompts: PROMPTS } }, decisions: { verdict: 'invalid', production: { relMargin: null, scopeFamily: false } } });
    expect(report.judge.agreement.agree).toBe(report.judge.agreement.pairs);
    expect(report.judge.binding.staleRows > 0).toBe(name.startsWith('a line nobody'));
    const doc = fs.readFileSync(path.join(out, 'doc.md'), 'utf8');
    expect(lib.parseDecisionsBlock(doc)).toEqual({ verdict: 'invalid', production: report.decisions.production });
    expect(doc).toContain(sha(fs.readFileSync(path.join(out, 'report.json'))));
    expect(await run('inject-judge', '--leak-check', path.join(out, 'doc.md'), '--out', out)).toMatchObject({ status: 0 });
  }, { runs: 90, examples: Object.keys(EDITS).map((name) => [name, 0]), timeout: 120_000 });

  const changedIn = (out: string) => new Set(new Database(path.join(out, 'snapshot.sqlite')).prepare(`SELECT id FROM facts WHERE fact LIKE '%!'`).pluck().all());
  it('a rewrite of the facts, cut off at any write, ends as it would have without that, and loses no call', async () => {
    const start = await judged();
    sql(start, `UPDATE facts SET fact = fact || '!' WHERE fact IN ('Own rule 1', 'Related rule 3')`);
    // A row that somebody wrote takes no other row along: it is of a prompt that nothing else is changed about.
    const byHand = { ...(jsonLines(path.join(start, FILES[0])) as Row[]).find((j) => j.scores && !j.items.some((it: Row) => changedIn(start).has(it.factId)))!, bound: { seed: 'x', message: 'y' } };
    fs.appendFileSync(path.join(start, FILES[0]), `${JSON.stringify(byHand)}\n`);
    const before = (jsonLines(path.join(start, FILES[1])) as Row[]).map((c) => c.message + c.reply);
    /** What a run leaves that dies in the middle of its n-th write, and the run after it. */
    const retired = async (n: number) => {
      const out = tempDir('bench');
      fs.cpSync(start, out, { recursive: true });
      let writes = 0;
      const { writeFileSync, renameSync } = fs;
      const spies = [
        vi.spyOn(fs, 'writeFileSync').mockImplementation((file, text) => {
          if (++writes === n) { writeFileSync(file, String(text).slice(0, 99)); throw new Ended(9); }
          writeFileSync(file, text as string);
        }),
        vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (++writes === n) throw new Ended(9); renameSync(from, to); }),
      ];
      const { status } = await run('inject-judge', '--retire-stale', '--out', out);
      spies.forEach((spy) => spy.mockRestore());
      if (status === 9) await run('inject-judge', '--retire-stale', '--out', out);
      const [judgments, kept, bindings] = FILES.map((file) => fs.readFileSync(path.join(out, file), 'utf8'));
      const { generatedAt: _, ...rest } = JSON.parse(bindings);
      return { died: status === 9, left: { judgments, kept, rest } };
    };
    const { left } = await retired(0);
    // A prompt is asked again whole when a sentence it was judged on has changed. A failure stays: it is counted for good.
    const stays = (jsonLines(path.join(start, FILES[0])) as Row[]).filter((j) => j.failed || !j.items.some((it: Row) => changedIn(start).has(it.factId)));
    expect(stays.length).toBeLessThan(2 * PROMPTS);
    expect(left.judgments.split('\n').filter(Boolean).map((line) => JSON.parse(line))).toEqual(stays);
    expect((left.kept.split('\n').filter(Boolean).map((l) => JSON.parse(l)) as Row[]).map((c) => c.message + c.reply)).toEqual(expect.arrayContaining(before));
    let n = 1;
    for (let result = await retired(n); result.died; result = await retired(++n)) expect(result.left, `write ${n}`).toEqual(left);
    expect(n).toBeGreaterThan(8);
  }, 60_000);

  /** What the model may do with a call: `other` answers in its place, just now or long ago. */
  const ANSWERS: Record<string, (message: string) => string> = {
    good, wrong: (message) => recorded(message, '[]'), fails: () => { throw new Error('no answer'); }, 'leaves no transcript': scoresFor,
    'lets another model answer': (message) => recorded(message, scoresFor(message), 'other'),
    'has the bytes of a call long ago, and no transcript': (message) => recorded(message, scoresFor(message), 'other', day(1)),
  };
  forAll('whatever the judge does, each score is of the model that was asked, and whatever was not is counted as a failure once', [
    fc.array(fc.constantFrom(...Object.keys(ANSWERS)), { maxLength: 16 }), fc.boolean(),
  ], async (answers, expire) => {
    const out = await judged();
    for (const file of FILES) fs.rmSync(path.join(out, file));
    fs.rmSync(transcripts(), { recursive: true });
    const toCome = [...answers];
    judge.answer = (message) => ANSWERS[toCome.shift() ?? 'good'](message);
    const strangers = new Set<string>();
    let status = 1;
    for (let round = 0; round < 12 && (status !== 0 || toCome.length > 0); round++) {
      await run('inject-judge', '--judge', '--out', out, '--concurrency', '1');
      for (const name of fs.existsSync(transcripts()) ? fs.readdirSync(transcripts()) : []) {
        const { message, timestamp } = jsonLines(path.join(transcripts(), name))[1] as Row;
        if (message.model === 'other' && timestamp !== day(1)) strangers.add(message.content[0].text);
      }
      if (expire) fs.rmSync(transcripts(), { recursive: true, force: true }); // the refusal outlives what showed it
      ({ status } = await run('inject-judge', '--report', '--out', out)); // which stops while a prompt has no scores yet
    }
    expect(status).toBe(0);
    const rows = jsonLines(path.join(out, FILES[0])) as Row[];
    const { refused } = jsonOf(path.join(out, FILES[2]));
    expect(rows.filter((row) => row.scores && strangers.has(row.reply))).toEqual([]);
    expect(refused).toHaveLength(strangers.size);
    const { calls: counted, failures } = jsonOf(path.join(out, 'report.json')).judge;
    expect([failures, counted]).toEqual([rows.filter((row) => row.failed).length + refused.length, rows.length + refused.length]);
    if (refused.length === 0) return;
    // The call that was refused is still there. Without it there is no report, whatever is bound anew.
    rowsOf(out, FILES[1], (kept) => kept.filter((c) => !c.retired), 0);
    await run('inject-judge', '--bind-legacy', '--out', out);
    expect(await run('inject-judge', '--report', '--out', out)).toMatchObject({ status: 1, err: expect.stringMatching(/[1-9]\d* retired calls/) });
  }, { runs: 40, timeout: 120_000 });

  forAll('a file that was cut off anywhere is whole again after the next run, with every line that was whole', [fc.constantFrom(0, 1), fc.nat()], async (which, at) => {
    const out = await judged();
    const file = path.join(out, FILES[which]);
    const text = fs.readFileSync(file, 'utf8');
    const cut = at % Buffer.byteLength(text);
    fs.truncateSync(file, cut);
    await run('inject-judge', '--judge', '--out', out);
    const whole = Buffer.from(text).subarray(0, cut).toString().split('\n').slice(0, -1).map((line) => JSON.parse(line));
    expect(FILES.slice(0, 2).map((name) => jsonLines(path.join(out, name)))[which]).toEqual(expect.arrayContaining(whole));
  }, { runs: 25, timeout: 60_000 });
});

describe('the judge', () => {
  it('is asked without a trace: nothing in the log of the hook, and its session in no index', async () => {
    const { m, db } = liveIndex();
    judge.answer = (message) => recorded(message, '[{"id":"f1","score":2},{"id":"f2","score":0}]');
    const smoke = () => run('inject-judge', '--smoke', '--db', db);
    process.env.HOME = m.home; // its report goes to the folder of the bench, which is not looked at here
    expect(await smoke()).toMatchObject({ status: 0, out: expect.stringContaining('"excluded":true') });
    const index = new Database(db);
    index.exec(`UPDATE exchanges SET cwd = '/private/tmp/memory-bank-llm', timestamp = '${new Date().toISOString()}' WHERE id = 't1'`);
    index.close();
    expect(await smoke()).toMatchObject({ status: 1, out: expect.stringContaining('"llm_workdir_exchanges":1') });
  });

  const LABELS = ['f1', 'f2', 'f3'];
  const anyScores = fc.array(fc.record({ id: fc.constantFrom(...LABELS, 'f4', 1), score: fc.constantFrom(0, 1, 2, 3, -1, 0.5, '1', null) }), { maxLength: 4 });
  forAll('is taken at its word when it gives every note it was sent one score of 0, 1 or 2, and says nothing else', [
    fc.oneof(anyScores, fc.jsonValue(), fc.tuple(...LABELS.map((id) => fc.record({ id: fc.constant(id), score: fc.nat(3) })))),
  ], (reply) => {
    const { ok, scores } = lib.validateJudgeReply(reply, LABELS);
    const said = Array.isArray(reply) ? reply as Row[] : [];
    expect(ok).toBe(said.length === 3 && LABELS.every((id) => said.some((s) => s?.id === id && [0, 1, 2].includes(s.score))));
    if (ok) expect([...scores]).toEqual(said.map(({ id, score }) => [id, score]));
  }, { runs: 500 });

  const anyRow = fc.record({ model: fc.constantFrom('a', 'b'), pass: fc.constantFrom('main', 'rejudge'), qid: fc.constantFrom('p', 'q'), scores: fc.constantFrom({ x: 1 }, undefined), items: fc.constantFrom([{ factId: 'x' }], [{ factId: 'y' }, { factId: 'z' }]) });
  forAll('is asked again for what it has scored, of a failed row for nothing', [fc.array(anyRow)], (rows) => {
    const items = lib.scoredMainItems(rows, 'a');
    for (const qid of ['p', 'q']) {
      expect(items.get(qid) ?? []).toEqual(rows.filter((row) => row.model === 'a' && row.pass === 'main' && row.scores && row.qid === qid).flatMap((row) => row.items));
    }
  });
});

describe('the rules, with the numbers the plan fixed', () => {
  it('one gate past its limit, and every setting stays as it is', () => {
    const limits = {
      controlSameJ2Rate: 0.1, controlOtherJ2Rate: 0.05, agreement: 0.85, agreementPairs: 100, rejudgePrompts: 30, deterministic: true, heldoutPrompts: 100, hardPrompts: 30, judgeCalls: 100, judgeFailures: 2,
    };
    const past: Row = {
      controlSameJ2Rate: [0.101, null], controlOtherJ2Rate: [0.051, null], agreement: [0.849, null], agreementPairs: [99], rejudgePrompts: [29], deterministic: [false, null], heldoutPrompts: [99], hardPrompts: [29], judgeCalls: [99, 0], judgeFailures: [3],
    };
    const decided = (numbers: object) => lib.decide(lib.validity(numbers).valid, { relMargin: 0.02 }, { scopeFamily: true });
    expect(decided(limits)).toMatchObject({ verdict: 'valid', production: { relMargin: 0.02, scopeFamily: true } });
    for (const [what, values] of Object.entries(past)) for (const value of values) {
      expect(decided({ ...limits, [what]: value }), what).toMatchObject({ verdict: 'invalid', production: { relMargin: null, scopeFamily: false } });
    }
  });

  const MARGINS = { rel020: 0.02, rel030: 0.03, rel045: 0.045 };
  const ofVariant = fc.record({
    agg: fc.record({ rel: fc.nat(3), relJ2: fc.constantFrom(0, 10, 20), rel_precision_ge1: fc.constantFrom(0.2, 0.29, 0.31, 0.5) }),
    lostJ2Rel: fc.nat(3), relJ0Delta: fc.record({ hi: fc.constantFrom(-0.1, -0.1, 0, null) }),
  });
  const ofSplit = fc.record({ v0: ofVariant, rel020: ofVariant, rel030: ofVariant, rel045: ofVariant }) as fc.Arbitrary<Record<string, any>>;
  forAll('C3 is the smallest margin that gains 10 points on train and loses a tenth of the good lines at most, if held-out agrees', [ofSplit, ofSplit], (train, heldout) => {
    const losesLittle = (split: Row, v: string) => split[v].lostJ2Rel <= split.v0.agg.relJ2 / 10;
    const best = Object.keys(MARGINS).find((v) => train[v].agg.rel_precision_ge1 - train.v0.agg.rel_precision_ge1 >= 0.1 && losesLittle(train, v));
    const isKept = train.v0.agg.rel > 0 && best && heldout[best].relJ0Delta.hi !== null && heldout[best].relJ0Delta.hi < 0 && losesLittle(heldout, best);
    expect(lib.decideC3({ train, heldout }).relMargin).toBe(isKept ? MARGINS[best as keyof typeof MARGINS] : null);
  }, { runs: 1000 });

  const low = fc.constantFrom(null, -0.06, -0.05, -0.04, 0, 0.01);
  forAll('C2 is on for 30 prompts or more that gain for sure and lose less than 5 points of precision', [fc.constantFrom(0, 29, 30, 99), low, low], (affected, j2, precision) => {
    const decided = lib.decideC2({ affected, j2Delta: { lo: j2 }, precisionJ2Delta: { lo: precision } });
    expect(decided.scopeFamily).toBe(affected >= 30 && j2 !== null && j2 > 0 && precision !== null && precision > -0.05);
  });

  forAll('an interval is the same for the same seed, and a point when every prompt gains the same', [fc.array(fc.nat(9), { minLength: 1, maxLength: 9 }), fc.nat(9), fc.string()], (before, gain, seed) => {
    const pairs = before.map((j2) => ({ base: { j2 }, alt: { j2: j2 + gain } }));
    const of = (list: Row[]) => lib.bootstrapDelta(list, lib.meanDelta('j2'), { B: 50, seed });
    expect(of(pairs)).toEqual({ point: gain, lo: gain, hi: gain, n: pairs.length });
    const mixed = pairs.map(({ base }) => ({ base: { j2: 0 }, alt: base }));
    expect(of(mixed)).toEqual(of(mixed));
    expect(of(mixed).lo).toBeLessThanOrEqual(of(mixed).hi);
  });
});

describe('what may leave the folder, and what a result is tied to', () => {
  const letters = fc.string({ unit: fc.constantFrom(...'abcdef ghijk_.-', '가', '나', 'é', ' '), minLength: 60, maxLength: 200 });
  forAll('59 characters in a row are found, in whatever case, Unicode form, width of spaces and escapes they were copied', [
    letters, fc.nat(), fc.nat(20), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(),
  ], (text, from, more, isUpper, isDecomposed, isWide, isEscaped) => {
    const folded = lib.leakFold(text);
    fc.pre(folded.length >= 59);
    const start = from % (folded.length - 58);
    let copy = folded.slice(start, start + 59 + more);
    if (isUpper) copy = copy.toUpperCase();
    if (isDecomposed) copy = copy.normalize('NFD');
    if (isWide) copy = copy.replaceAll(' ', ' \n  ');
    if (isEscaped) copy = copy.replace(/[_.-]/g, '\\$&');
    const document = lib.leakFold(`# Numbers\n${copy} |`);
    expect(lib.leakProbes([text]).some((piece: string) => document.includes(piece))).toBe(true);
  }, { runs: 500 });

  it('a folder belongs to the main repository, wherever the worktree is', () => {
    for (const [roots, where] of [[['/r'], 'repo-folder'], [['/r/w', '/r'], 'worktree-inside'], [['/rw', '/r'], 'worktree-outside']] as const) {
      expect([lib.repoOf(roots, '/any'), lib.placementOf(roots)]).toEqual(['/r', where]);
    }
    expect([lib.repoOf([], '/any'), lib.placementOf([])]).toEqual(['/any', 'no-family']);
  });

  it('the digest changes with every file that decides a line, and with no other', () => {
    code.digest = null;
    const repo = tempDir('repo'), outside = tempDir('outside');
    const about = (version: string, needs: object = {}) => JSON.stringify({ version, ...needs });
    /** The files, and whether they count. */
    const FILES_OF_REPO: Record<string, [text: string, counts: boolean]> = {
      'bench/inject-replay.mjs': [`import '../dist/a.js';\nimport x from 'pkg';\n// it says: from 'a phrase'`, true],
      'dist/a.js': [`export { b } from './b.js';\nconst c = await import('./c.js');\nimport fs from 'node:fs';`, true],
      'dist/b.js': ['', true], 'dist/c.js': [`import '@scope/other/deep';`, true], 'dist/unused.js': ['', false],
      'node_modules/pkg/package.json': [about('1', { dependencies: { dep: '1' }, optionalDependencies: { gone: '1' } }), true],
      'node_modules/pkg/native/x.node': ['code', true], 'node_modules/pkg/index.js': ['', false],
      'node_modules/pkg/node_modules/dep/package.json': [about('2'), true], 'node_modules/dep/package.json': [about('1'), false],
      'node_modules/@scope/other/package.json': [about('1', { dependencies: { missing: '1' } }), true],
      'node_modules/@xenova/transformers/models/m/tokenizer.json': ['{}', true], 'node_modules/@xenova/transformers/.cache/m/tokenizer.json': ['{', false],
    };
    for (const [file, [text]] of Object.entries(FILES_OF_REPO)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), text);
    }
    fs.writeFileSync(path.join(outside, 'weights'), 'w');
    fs.symlinkSync(path.join(outside, 'weights'), path.join(repo, 'node_modules/@xenova/transformers/models/m/model.onnx'));
    const before = lib.codeDigest(repo, 'm');
    expect(before['package:missing']).toBe('missing');
    const changes = (file: string): number => {
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, file.endsWith('package.json') ? text.replace(/"version":"\d"/, '"version":"9"') : `${text} `);
      const { length } = lib.differing(before, lib.codeDigest(repo, 'm'));
      fs.writeFileSync(file, text);
      return length;
    };
    for (const [file, [, counts]] of Object.entries(FILES_OF_REPO)) expect(changes(path.join(repo, file)), file).toBe(counts ? 1 : 0);
    expect(changes(path.join(outside, 'weights'))).toBe(1);
    expect(lib.differing(before, lib.codeDigest(repo, 'other'))).toContain('embedding-model');
    for (const load of ['await import(name)', `const x = require('./b.js')`, `import './nowhere.js'`]) {
      fs.writeFileSync(path.join(repo, 'dist/b.js'), load);
      expect(() => lib.codeDigest(repo, 'm'), load).toThrow(/cannot follow|is not a file/);
    }

    const file = path.join(outside, 'db.sqlite');
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE t (x)');
    const empty = lib.sqliteDigest(file);
    db.exec('INSERT INTO t VALUES (1)'); // only in the log yet
    expect(lib.sqliteDigest(file)).not.toBe(empty);
    db.close();
  });
});
