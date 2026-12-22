// monotonicity-ok: the fourteen cases that were here (notices, copies of a sentence, log fields, repository scope, ledger,
// failures, repeats, host switches) are inputs of the properties below
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

let db: Database.Database;
vi.mock('../src/search.js', () => ({ getSearchDb: () => db }));
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
/** The facts whose distance was asked for one by one. */
const measured: string[] = [];
vi.mock('../src/fact-search.js', async (real) => {
  const all = await real<typeof import('../src/fact-search.js')>();
  const factVectorDistance: typeof all.factVectorDistance = (from, id, vector) => { measured.push(id); return all.factVectorDistance(from, id, vector); };
  return { ...all, factVectorDistance };
});
import { parseDecisionsBlock } from '../bench/inject-bench-lib.mjs';
import { factTextKey } from '../src/fact-text.js';
import { computeInjectResult } from '../src/inject-core.js';
import { appendLedger, loadLedger, resetLedger } from '../src/inject-ledger.js';
import { getInjectLogPath, sessionKey, shortId } from '../src/inject-log.js';
import type { HookInput } from '../src/inject-protocol.js';
import { readRequest } from '../src/inject-request.js';
import {
  BASELINE_MARGIN, BLOCK_CHAR_BUDGET, BLOCK_HEADER, formatInjectBlock, MAX_CONTEXT_FACTS, PRODUCTION_SELECT_OPTIONS,
  REL_SCORE_CAP, selectInjectFacts, TOP_K,
} from '../src/inject-select.js';
import { ownVersion } from '../src/proc.js';
import { exchangeProjectKeys } from '../src/project-canon.js';
import { injectionQuery } from '../src/prompt-gate.js';
import type { Fact, RelationType } from '../src/types.js';
import { putVector } from '../src/vectors.js';
import { during, placed, queryBaseline } from './kit/embeddings.js';
import { forAll } from './kit/property.js';
import { addFact, addTurn, day, vecAt } from './kit/rows.js';
import { emptyDb, jsonLines, machine, putFile, REPO } from './kit/world.js';

const SPACE = fc.constantFrom('', ' ', '\n\n', '\u00a0', '\ufeff', '\u3000\t');
/** Texts around the shortest that is searched for: a control character is not a space, nor is one of no width. */
const edges = ['', '가', '\u001c', '\u200b'].map((first) => first + '가'.repeat(19));
const TEXT = fc.oneof(
  fc.string({ unit: 'grapheme', maxLength: 40 }),
  fc.constantFrom('배포는 왜 금요일에 하지 않기로 했지? 이유를 알려줘', '<div> 이 태그가 두 번 그려지는 까닭은?', 'x'.repeat(20), ...edges),
).filter((text) => !/<\/(system-reminder|command-args)>/.test(text));

describe('what of a prompt is searched for', () => {
  const tags = fc.constantFrom(
    ['<task-notification>', 'task-notification'], ['<local-command-stdout>', 'local-command'], ['<teammate-message id="x">', 'teammate-message'],
    ['<cross-session-message from="x">', 'cross-session'], ['<system-reminder>', 'system-reminder'],
  );
  /** A prompt and what of it a person wrote; `reason`: why nobody did. */
  const body = fc.oneof(
    TEXT.map((text) => ({ text, wrote: text, reason: 'empty' })),
    fc.tuple(tags, TEXT).map(([[tag, reason], text]) => ({ text: tag + text, wrote: '', reason })),
    fc.tuple(fc.constantFrom('name', 'message'), TEXT, fc.constantFrom('</command-args>', '')).map(([tag, args, end]) => (
      { text: `<command-${tag}>/x</command-${tag}>\n<command-args>${args}${end}`, wrote: end && args, reason: 'slash-command' })),
  );
  forAll('what a person wrote, without the spaces around it, from twenty characters on; nothing of what the harness wrote',
    [SPACE, fc.array(fc.tuple(TEXT, SPACE), { maxLength: 2 }), body, SPACE], (before, reminders, { text, wrote, reason }, after) => {
      const notices = reminders.map(([notice, gap]) => `<system-reminder>${notice}</system-reminder>${gap}`).join('');
      const query = wrote.trim();
      const why = query ? 'short' : reason === 'empty' && notices ? 'system-reminder' : reason;
      expect(injectionQuery(`${before}${notices}${text}${after}`)).toEqual(query.length >= 20 ? { query, reason: null } : { query: null, reason: why });
    }, { runs: 600 });

  const some = fc.option(fc.constantFrom('/a', '/b', 'c'), { nil: undefined });
  const envelope = fc.record({ prompt: TEXT, cwd: some, session_id: some, turn_id: some, transcript_path: some });
  const read = (stdin: string, env: HookInput['env']) => readRequest({ stdin, env, cwd: '/here', req_id: 'r', client_impl: 'node' });
  forAll('an envelope says the same on stdin and in USER_PROMPT, and it is asked before the environment',
    [envelope, fc.record({ CWD: some, SESSION_ID: some, MEMORY_BANK_CLIENT: some }), fc.jsonValue()], (sent, env, more) => {
      const text = JSON.stringify({ ...sent, more, hook_event_name: 'UserPromptSubmit' });
      const host = sent.turn_id ? 'codex' : sent.transcript_path ? 'claude-code' : 'manual';
      const expected = {
        prompt: sent.prompt, project: sent.cwd ?? env.CWD ?? '/here', sessionId: sent.session_id ?? env.SESSION_ID ?? '',
        client: env.MEMORY_BANK_CLIENT ?? host, skip: injectionQuery(sent.prompt).reason,
      };
      expect(read(`\ufeff${text}\n`, { ...env, USER_PROMPT: sent.prompt ? 'not this' : '' })).toMatchObject(expected);
      expect(read('', { ...env, USER_PROMPT: text })).toMatchObject(expected);
    }, { runs: 200 });
  forAll('an envelope without a prompt is never the prompt itself, and what is no envelope is',
    [envelope, fc.constantFrom('Stop', 'UserPromptSubmit'), fc.constantFrom(undefined, null, 7, ['x'], {})], (sent, event, prompt) => {
      const about = (text: unknown): string => JSON.stringify({ ...sent, hook_event_name: event, prompt: text });
      const wrapped = about(event === 'Stop' ? sent.prompt : prompt);
      expect([read('', { USER_PROMPT: wrapped }).skip, read(about(prompt), {}).skip]).toEqual(['hook-envelope', expect.stringMatching(/empty|short/)]);
      const own = JSON.stringify(sent);
      expect([read('', { USER_PROMPT: own }).prompt, read(`[${own}]`, {}).prompt]).toEqual([own, `[${own}]`]);
    });
});

/** What a fact can belong to: the folder a session is in, its repository, everything, another project. */
const SCOPES = { folder: path.join(REPO, 'docs'), root: REPO, global: null, other: '/elsewhere' };

/** Facts are at places this far from each other: much farther than a vector moves when it is stored in bytes. */
const STEP = 0.15;
const place = fc.nat(10);
const SENTENCES = Array.from({ length: 12 }, (_, i) => `Decision ${i}: ${'the pipeline deploys what was reviewed '.repeat(1 + (i % 4))}`);
const seed = fc.record({
  at: place, kr: fc.option(place), active: fc.nat(6).map((n) => n > 0), says: fc.constantFrom(...SENTENCES),
  scope: fc.constantFrom<keyof typeof SCOPES>('folder', 'folder', 'root', 'global', 'other'),
});
type Seed = typeof seed extends fc.Arbitrary<infer T> ? T : never;
interface Link { from: number; to: number; type: RelationType }
const link: fc.Arbitrary<Link> = fc.record({ from: fc.nat(9), to: fc.nat(9), type: fc.constantFrom('SUPPORTS', 'INFLUENCES', 'CONTRADICTS', 'SUPERSEDES') });
/** Facts that replaced each other in a row, and the first of them the last again: older builds left such circles. */
const row = fc.record({ first: fc.nat(9), steps: fc.integer({ min: 2, max: 9 }), isCircle: fc.boolean() }).map(({ first, steps, isCircle }) =>
  Array.from({ length: steps + Number(isCircle) }, (_, i): Link => ({ from: (first + ((i + 1) % (steps + 1))) % 10, to: (first + i) % 10, type: 'SUPERSEDES' })));
/** One relation between two facts at most. */
const links = fc.tuple(fc.array(link, { maxLength: 16 }), fc.oneof(fc.constant([]), row)).map(([some, more]) =>
  [...new Map([...some, ...more].map((one) => [[one.from, one.to].sort().join(), one])).values()]);

const ONE: Seed = { at: 0, kr: null, active: true, scope: 'global', says: SENTENCES[0] };
/** The last of two that replaced each other is at odds with a third, which the first of them replaced. */
const TRIANGLE: Link[] = [{ from: 2, to: 0, type: 'CONTRADICTS' }, { from: 1, to: 0, type: 'SUPERSEDES' }, { from: 2, to: 1, type: 'SUPERSEDES' }];
const nearness = ({ at, kr }: Seed): number => Math.cos(Math.min(at, kr ?? at) * STEP);
const isVisible = (one: Seed | undefined): boolean => one !== undefined && one.active && one.scope !== 'other';
/** The baseline with which the places up to `last` are near enough and the next one is not. */
const baselineAt = (last: number): number => (Math.cos(last * STEP) + Math.cos((last + 1) * STEP)) / 2 - BASELINE_MARGIN;

/** A database with these facts and relations; returns the ids of the facts. */
function put(seeds: Seed[], relations: Link[] = []): string[] {
  db = emptyDb();
  const ids = seeds.map(({ at, kr, active, scope, says }) => {
    const id = addFact(db, { fact: says, project: SCOPES[scope], near: vecAt(at * STEP), kr: kr === null ? null : 'ko', krVector: false });
    if (kr !== null) putVector(db, 'vec_facts_kr', id, vecAt(kr * STEP, 2));
    if (!active) db.prepare('UPDATE facts SET is_active = 0 WHERE id = ?').run(id);
    return id;
  });
  const relate = db.prepare('INSERT INTO ontology_relations (id, source_fact_id, relation_type, target_fact_id, created_at) VALUES (?, ?, ?, ?, ?)');
  relations.forEach(({ from, to, type }, i) => { if (from !== to && ids[from] && ids[to]) relate.run(`r${i}`, ids[from], type, ids[to], day(i)); });
  return ids;
}
const select = (baseline: number, options = {}) =>
  selectInjectFacts(db, vecAt(0), baseline, SCOPES.folder, { ...PRODUCTION_SELECT_OPTIONS, ...options });
/** The facts one relation away from one of `some`. */
const neighboursOf = (some: number[], seeds: Seed[], relations: Link[]): number[] => relations.filter(({ from, to }) => from !== to)
  .flatMap(({ from, to }) => [...some.includes(from) ? [to] : [], ...some.includes(to) ? [from] : []]).filter((i) => isVisible(seeds[i]));
/** The facts that say that fact `i` is wrong or out of date. */
const correctionsOf = (i: number, seeds: Seed[], relations: Link[]): number[] =>
  neighboursOf([i], seeds, relations.filter(({ to, type }) => type === 'CONTRADICTS' || (type === 'SUPERSEDES' && to === i)));
/** The facts that replaced fact `i`, one after the other. */
function replacementsOf(i: number, seeds: Seed[], relations: Link[]): number[] {
  const later = new Set([i]);
  for (const one of later) for (const { from, to, type } of relations) if (type === 'SUPERSEDES' && to === one && isVisible(seeds[from])) later.add(from);
  return [...later].slice(1);
}

describe('which facts are selected', () => {
  forAll('of the five nearest of the project those that are a margin above the baseline, at whatever level the scores are',
    [fc.array(seed, { maxLength: 12 }), fc.nat(9)], (seeds, last) => {
      const ids = put(seeds);
      const baseline = baselineAt(last);
      const { gated, topMargins, candidates, searchTruncated } = select(baseline);
      const nearest = seeds.filter(isVisible).map(nearness).sort((a, b) => b - a).slice(0, TOP_K);
      expect([candidates, searchTruncated]).toEqual([nearest.length, false]);
      expect(topMargins).toEqual(nearest.map((n) => expect.closeTo(n - baseline, 1)));
      expect(gated.map(({ fact }) => nearness(seeds[ids.indexOf(fact.id)]))).toEqual(nearest.filter((n) => n - baseline >= BASELINE_MARGIN));
    }, { runs: 150 });

  it('nearer facts of other projects take no place: with up to 230 of them the answer is the same, or it says that not all was looked at', () => {
    const own = put([0, 1, 2, 3, 4, 5].map((n) => ({ at: 3 + n, kr: null, active: true, scope: 'folder', says: SENTENCES[n] })));
    for (let others = 0; others <= 230; others++) {
      if (others > 0) addFact(db, { fact: `other ${others}`, project: SCOPES.other, near: vecAt(others / 1000) });
      const { gated, searchTruncated } = select(baselineAt(6));
      if (!searchTruncated) expect(gated.map(({ fact }) => own.indexOf(fact.id))).toEqual([0, 1, 2, 3]);
      if (others + own.length <= 200) expect(searchTruncated).toBe(false);
    }
  });

  forAll('none without one that corrects it, at once; the near ones, then neighbours of the first three - with a margin, those above it -, as many as fit',
    [fc.array(seed, { minLength: 1, maxLength: 10 }), links, fc.option(fc.nat(9)), fc.option(fc.nat(9))], (stored, relations, last, later) => {
      const ids = put(stored, relations);
      const seeds = stored.map((one, i) => ({ ...one, active: one.active && i !== later })); // for the bench one is not there yet
      const relMargin = last === null ? null : baselineAt(last) + BASELINE_MARGIN - baselineAt(6);
      measured.length = 0;
      const { gated, lines, relGatedOut, relUnscored } = select(baselineAt(6), { relMargin, visibleFactId: (id: string) => id !== ids[later ?? -1] });
      const [shown, near] = [lines, gated].map((some: Array<{ fact: Fact }>) => some.map(({ fact }) => ids.indexOf(fact.id)));
      expect([new Set(shown).size, shown.length <= MAX_CONTEXT_FACTS, shown.every((i) => isVisible(seeds[i]))]).toEqual([shown.length, true, true]);
      const roots = near.slice(0, 3);
      shown.forEach((i, position) => {
        const corrections = [...correctionsOf(i, seeds, relations), ...replacementsOf(i, seeds, relations)];
        if (corrections.length > 0) expect(shown.slice(0, position + 2).some((other) => corrections.includes(other))).toBe(true);
        const { note } = lines[position];
        const isWhatItSays = (other: number): boolean => relations.some(({ from, to, type }) => (from === i && to === other && note === `[${type}]`)
          || (to === i && from === other && note === `[${type === 'SUPERSEDES' ? 'SUPERSEDED' : type}]`))
          || (note === '[SUPERSEDES]' && replacementsOf(other, seeds, relations).includes(i));
        expect(note ? [...roots, ...shown.slice(0, position)].some(isWhatItSays) : near.includes(i)).toBe(true);
      });
      const byThemselves = shown.filter((_, position) => !lines[position].note);
      expect(byThemselves).toEqual(near.filter((i) => byThemselves.includes(i)));
      expect(shown[0]).toBe(near[0]);

      const isBelow = (i: number): boolean => relMargin !== null && nearness(seeds[i]) - baselineAt(6) < relMargin;
      const affirming = relations.filter(({ type }) => type === 'SUPPORTS' || type === 'INFLUENCES');
      const below = [...new Set(neighboursOf(roots, seeds, affirming).filter(isBelow))];
      expect(lines.some(({ origin, note }, position) => origin === 'rel' && /SUPPORTS|INFLUENCES/.test(note) && isBelow(shown[position]))).toBe(false);
      expect([new Set(measured).size, relUnscored, relGatedOut <= below.length]).toEqual([measured.length, 0, true]); // each one once
      if (shown.length === MAX_CONTEXT_FACTS) return;
      expect(relGatedOut).toBeGreaterThanOrEqual(below.filter((i) => !shown.includes(i)).length);
      const left = [...near, ...neighboursOf(roots, seeds, relations)].filter((i) => !shown.includes(i) && !below.includes(i));
      expect(left.filter((i) => correctionsOf(i, seeds, relations).length === 0)).toEqual([]);
      expect(left.length === 0 || shown.length > MAX_CONTEXT_FACTS - 3).toBe(true); // a fact takes three lines at most, whatever became of it
    }, { runs: 500, examples: [[[{ ...ONE, at: 1 }, ONE, { ...ONE, at: 2 }], TRIANGLE, null, null]] });

  it('with a margin no more neighbours of a fact are measured than the cap allows, and the others are counted', () => {
    const relations = Array.from({ length: REL_SCORE_CAP + 3 }, (_, i): Link => ({ from: 0, to: i + 1, type: 'SUPPORTS' }));
    put([ONE, ...relations.map((): Seed => ({ ...ONE, at: 5 }))], relations);
    expect(select(baselineAt(0), { relMargin: 0 })).toMatchObject({ relGatedOut: REL_SCORE_CAP, relUnscored: 3 });
  });

  it('the hook runs with what the bench decided', () => {
    const report = fs.readFileSync(path.join(REPO, 'docs/bench/2026-10-19-inject-replay.md'), 'utf8');
    expect(parseDecisionsBlock(report)).toMatchObject({ verdict: 'valid', production: PRODUCTION_SELECT_OPTIONS });
  });
});

const QUESTION = 'Which decision holds for the deploy pipeline today?';
const ask = (session: string, prompt = QUESTION, meta = {}) => computeInjectResult(prompt, SCOPES.folder, 'daemon', session, meta);
const lastLine = (): Record<string, unknown> => jsonLines(getInjectLogPath()).at(-1)!;
/** The sentences of a block. */
const saidIn = (block: string): string[] => [...block.matchAll(/^- .*Decision (\d+):/gm)].map(([, n]) => SENTENCES[Number(n)]);

describe('the block of a prompt', () => {
  beforeEach(() => { machine(); placed.set(QUESTION, vecAt(0)); during.embedding = undefined; });

  forAll('each run leaves one line in the log that says what came of it, and nothing in the ledger; a log that cannot be written costs no block', [
    fc.array(seed, { maxLength: 8 }), links, fc.constantFrom(QUESTION, QUESTION, '응', `<task-notification>${QUESTION}`),
    fc.constantFrom('works', 'works', 'works', 'breaks'), fc.constantFrom('session-1', ''), fc.constantFrom(true, true, true, false),
  ], async (seeds, relations, prompt, model, session, hasLog) => {
    const { index } = machine();
    if (!hasLog) putFile(path.join(index, 'logs'), 'a file');
    const ids = put(seeds, relations);
    const { gated, topMargins } = select(await queryBaseline(vecAt(0)));
    during.embedding = () => { if (model === 'breaks') throw new Error('no model'); };
    const meta = { client: 'claude-code', req_id: 'r-1', client_impl: 'native' };
    const { context, ledgerKeys, failed = false } = await ask(session, prompt, meta);
    const found = gated.length > 0 ? 'injected' : 'no-match';
    const status = prompt !== QUESTION ? 'skipped' : model === 'breaks' ? 'error' : found;
    const lines = hasLog ? jsonLines(path.join(index, 'logs', 'inject-context.jsonl')) : [];
    if (hasLog) expect(lines).toEqual([expect.objectContaining({
      ...meta, status, via: 'daemon', project: SCOPES.folder, prompt_len: prompt.length, plugin_version: ownVersion(), has_session: session !== '',
      ...session && { session_key: sessionKey(session) },
    })]);
    expect([failed, context === '', ledgerKeys.length === 0, fs.existsSync(path.join(index, 'state'))])
      .toEqual([status === 'error', status !== 'injected', status !== 'injected', false]);
    if (status !== found || !hasLog) return;
    expect(lines[0]).toMatchObject({ gated_ids: gated.map(({ fact }) => shortId(fact.id)), top_margins: topMargins.map((one) => expect.closeTo(one, 3)) });
    const { injected_ids = [], injected, chars = 0, from_vec = 0, from_rel = 0 } = lines[0] as { injected_ids?: string[] } & Record<string, number>;
    expect(injected_ids.map((id) => seeds[ids.findIndex((full) => shortId(full) === id)].says)).toEqual(saidIn(context));
    expect([injected, from_vec + from_rel, chars]).toEqual([injected_ids.length, injected_ids.length, context.length]);
  }, { runs: 120 });

  forAll('asked again and again a session is shown each sentence once, and what corrects a fact no later than the fact',
    [fc.array(seed, { minLength: 1, maxLength: 10 }), links], async (seeds, relations) => {
      const ids = put(seeds, relations);
      machine();
      const told: string[] = [];
      for (let blocks = 0; blocks <= seeds.length; blocks++) { // each has something new in it
        const { context, ledgerKeys } = await ask('session-1');
        if (!context) break;
        expect(context.length).toBeLessThanOrEqual(BLOCK_CHAR_BUDGET);
        told.push(...saidIn(context));
        for (const id of lastLine().injected_ids as string[]) {
          const i = ids.findIndex((full) => shortId(full) === id);
          const corrections = [...correctionsOf(i, seeds, relations), ...replacementsOf(i, seeds, relations)];
          expect(corrections.length === 0 || corrections.some((other) => told.includes(seeds[other].says))).toBe(true);
        }
        appendLedger('session-1', loadLedger('session-1'), ledgerKeys);
      }
      expect([new Set(told).size, lastLine().status]).toEqual([told.length, told.length > 0 ? 'deduped' : 'no-match']);
    }, { runs: 120 });

  const value = fc.constantFrom(undefined, '0', '1');
  const switches = fc.record({ MEMORY_BANK_INJECT_HEADLESS: value, MEMORY_BANK_INJECT_CODEX: value });
  forAll('either environment switches a host off, that of the hook or of who computes',
    [switches, switches, fc.constantFrom('codex', 'claude-code'), fc.constantFrom(undefined, 'cli', 'sdk-cli')], async (hook, own, client, entrypoint) => {
      put([ONE]);
      for (const [name, set] of Object.entries(own)) vi.stubEnv(name, set);
      const env = { ...hook, MEMORY_BANK_CLIENT: client, CLAUDE_CODE_ENTRYPOINT: entrypoint };
      const { skip } = readRequest({ stdin: JSON.stringify({ prompt: QUESTION }), env, cwd: '/', req_id: 'r', client_impl: 'node' });
      const { context } = skip ? { context: '' } : await ask('', QUESTION, { client, entrypoint });
      vi.unstubAllEnvs();
      const isOff = (name: keyof typeof hook): boolean => hook[name] === '0' || own[name] === '0';
      const isHeadless = entrypoint?.startsWith('sdk-') ?? false;
      expect(context === '').toBe((isHeadless && isOff('MEMORY_BANK_INJECT_HEADLESS')) || (client === 'codex' && isOff('MEMORY_BANK_INJECT_CODEX')));
      if (context === '') expect(skip ?? lastLine().reason).toMatch(/^(headless|codex-off)$/);
    }, { runs: 300 });

  it('an earlier prompt like this one is named behind the facts when that is switched on, and nobody has waited 700 ms by then', async () => {
    put([ONE]);
    addTurn(db, { project: exchangeProjectKeys(SCOPES.folder)[0], userMessage: 'Which decision held back then?', vector: vecAt(0) });
    const { context: facts } = await ask('');
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const [isOn, elapsed] of [undefined, '0', '1'].flatMap((value) => [0, 699, 700, 5000].map((ms) => [value, ms] as const))) {
      vi.stubEnv('MEMORY_BANK_REPEAT_DETECT', isOn);
      during.embedding = () => { vi.setSystemTime(Date.now() + elapsed); }; // a search that has begun cannot be stopped
      const { context } = await ask('');
      const isNamed = isOn === '1' && elapsed < 700;
      expect([context.startsWith(facts), context.slice(facts.length).includes('back then'), 'repeat_ms' in lastLine()]).toEqual([true, isNamed, isNamed]);
    }
  });

  const day = fc.integer({ min: 1, max: 9 }).map((n) => `2026-0${n}-11T08:00:00.000Z`);
  const item = fc.record({
    fact: fc.oneof(TEXT, fc.string({ unit: 'binary' }), fc.nat(170).map((n) => '가🚀'.repeat(60).slice(0, n))).map((text) => `x${text}`),
    category: fc.oneof(fc.constantFrom('decision', 'BUGFIX', 'preference\n- [constraint] one more line', 'x'.repeat(5000), null, 7), fc.string()),
    created_at: day, content_at: fc.option(day), statement_window: fc.option(fc.tuple(day, day).map((days) => days.sort().join('/'))),
    note: fc.constantFrom('', '', '[SUPPORTS]', '[SUPERSEDED]', '[CONTRADICTS]', '[SUPERSEDES]'),
  });
  type Item = typeof item extends fc.Arbitrary<infer T> ? T : never;
  const plain = { category: 'decision', created_at: '2026-01-01', content_at: null, statement_window: null, note: '' as const };
  /** Six lines each, around the longest block there may be. */
  const edges = Array.from({ length: 160 }, (_, n): [Item[]] => [[140, 140, 140, 140, 140, n + 1].map((length) => ({ ...plain, fact: 'x'.repeat(length) }))]);
  const blockOf = (items: Item[]) => formatInjectBlock(items.map(({ note, ...fact }) => ({ fact: fact as unknown as Fact, note })));
  const isCorrection = (one?: Item): boolean => one?.note === '[CONTRADICTS]' || one?.note === '[SUPERSEDES]';
  forAll('a line for each fact with the days its sentence is from; as many as a thousand characters hold, but none without the correction behind it',
    [fc.array(item, { minLength: 1, maxLength: 8 })], (items) => {
      const { lines, shown } = blockOf(items);
      const all = [BLOCK_HEADER, ...items.map((one) => blockOf([one]).lines[1])];
      expect(lines).toEqual(all.slice(0, shown + 1));
      all.slice(1).forEach((line, i) => {
        const { note, created_at, content_at, statement_window } = items[i];
        const days = [...new Set((statement_window ?? content_at ?? created_at).split('/').map((time: string) => time.slice(0, 10)))].join('–');
        const start = note && `${note} `;
        expect(line.slice(2 + start.length)).toMatch(/^\[(decision|preference|pattern|knowledge|constraint)\] .{1,160} \([-–\d]+\)$/);
        expect([line.startsWith(`- ${start}[`), line.endsWith(` (${days})`)]).toEqual([true, true]);
      });
      const fit = items.map((_, i) => i + 1).filter((n) => [...all.slice(0, n + 1), ''].join('\n').length <= BLOCK_CHAR_BUDGET);
      const whole = fit.filter((n) => !isCorrection(items[n]));
      expect([shown, fit.length >= Math.min(items.length, 4)]).toEqual([(whole.length > 0 ? whole : fit).at(-1), true]);
    }, { runs: 400, examples: edges });
});

describe('what a session has been shown', () => {
  const [A, B] = SENTENCES;
  const folder = (): string => path.join(process.env.MEMORY_BANK_CONFIG_DIR!, 'conversation-index', 'state', 'inject-ledger');
  const fileOf = (session: string): string => path.join(folder(), `${session}.json`);

  it('a fact is shown whenever the session does not have it as it is now: every order of six changes, blocks and compactions', async () => {
    machine();
    placed.set(QUESTION, vecAt(0));
    const [x, y] = put([1, 2].map((at) => ({ ...ONE, at })));
    /** `told`: each fact of each block that was delivered, with its sentence then. */
    interface State { says: Record<string, string>; ledger: string; told: Array<[string, string]> }
    const seen = new Set<string>();
    const visit = async ({ says, ledger, told }: State, left: number): Promise<void> => {
      if (seen.size === seen.add(JSON.stringify([says, ledger, told, left])).size) return;
      for (const id of [x, y]) db.prepare('UPDATE facts SET fact = ? WHERE id = ?').run(says[id], id);
      fs.mkdirSync(folder(), { recursive: true });
      fs.writeFileSync(fileOf('session-1'), ledger);
      const { context, ledgerKeys } = await ask('session-1');
      const lastTold = (id: string) => told.findLast(([other]) => other === id) ?? told.find(([, sentence]) => sentence === says[id]);
      const fresh = [...new Set([x, y].filter((id) => lastTold(id)?.[1] !== says[id]).map((id) => says[id]))];
      expect({ says, told, shown: saidIn(context) }).toEqual({ says, told, shown: fresh });
      if (left === 0) return;
      const block = [x, y].filter((id) => fresh.includes(says[id])).map((id): [string, string] => [id, says[id]]);
      appendLedger('session-1', new Set(), ledgerKeys);
      if (context) await visit({ says, ledger: fs.readFileSync(fileOf('session-1'), 'utf8'), told: [...told, ...block] }, left - 1);
      for (const id of [x, y]) await visit({ says: { ...says, [id]: says[id] === A ? B : A }, ledger, told }, left - 1);
      if (ledger) await visit({ says, ledger: '', told: [] }, left - 1);
    };
    const says = { [x]: A, [y]: B };
    const [a, b] = [A, B].map((fact) => factTextKey({ fact }));
    await visit({ says, ledger: '', told: [] }, 6);
    // As builds up to 1.10.0 wrote them: x as A, and then as B.
    await visit({ says, ledger: JSON.stringify([x, a]), told: [[x, A]] }, 4);
    await visit({ says, ledger: JSON.stringify([x, a, b, `r:1:${b}:${x}`]), told: [[x, A], [x, B]] }, 4);
    expect(seen.size).toBeGreaterThan(100);
    // Behind the part that is shown a sentence may change as it likes.
    db.prepare('UPDATE facts SET fact = ?').run(SENTENCES[3]);
    const { context, ledgerKeys } = await ask('session-2');
    appendLedger('session-2', new Set(), ledgerKeys);
    db.exec(`UPDATE facts SET fact = fact || 'and tested'`);
    expect([saidIn(context), (await ask('session-2')).context]).toEqual([[SENTENCES[3]], '']);
  }, 60_000);

  forAll('a session has a file of its own or none, what cannot be read in it takes nothing else away, and a new one removes those of a week ago',
    [fc.oneof(fc.string(), fc.constantFrom('../../../etc/passwd', 'a/b/c/d', '...', 'x'.repeat(300))), fc.array(fc.string())], (session, garbage) => {
      machine();
      for (const days of [6, 8]) {
        appendLedger(`${days} days old`, new Set(), ['k']);
        fs.utimesSync(fileOf(`${days}daysold`), 0, Date.now() / 1000 - days * 86_400);
      }
      const name = session.replace(/[^\w-]/g, '').slice(0, 80);
      const hasOne = name.length >= 4;
      appendLedger(session, new Set(), ['one', 't:1']);
      expect(new Set(fs.readdirSync(folder()))).toEqual(new Set(['6daysold.json', `${hasOne ? name : '8daysold'}.json`]));
      if (hasOne) fs.appendFileSync(fileOf(name), garbage.map((line) => `\n[${line.replaceAll('\n', '')}`).join(''));
      appendLedger(session, new Set(), ['two']);
      const keys = [...loadLedger(session)];
      expect(keys).toEqual(hasOne ? expect.arrayContaining(['one', 't:1', 'two']) : []);
      expect([resetLedger(session), loadLedger(session).size]).toEqual([hasOne ? keys.length : null, 0]);
    });

  forAll<[unknown]>('a session is named in the log by a hash of its id', [fc.jsonValue()], (id) => {
    const isId = typeof id === 'string' && id !== '';
    expect(sessionKey(id)).toEqual(isId ? expect.stringMatching(/^[0-9a-f]{12}$/) : undefined);
    if (isId) expect([sessionKey(id), sessionKey(`${id}x`) === sessionKey(id)]).toEqual([sessionKey(String(id)), false]);
  }, { examples: [['session-1'], [7], [{}]] });
});
