/** What a search answers with: as Markdown and JSON (src/search-format.ts, src/related-format.ts) and on the command line. */
import fs from 'node:fs';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import * as fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { summaryPathFor } from '../src/archive-io.js';
import { initDatabase } from '../src/db.js';
import { createRelation } from '../src/ontology-db.js';
import { clipLine, RELATED_MAX_CHARS, RELATED_MAX_ITEMS, summarizeRelated } from '../src/related-format.js';
import { parseSearchArgs, SEARCH_USAGE } from '../src/search-cli-args.js';
import {
  DEFAULT_SEARCH_MMAP_BYTES, formatKnowledgeContext, formatMultiConceptResults, formatResults, getKnowledgeContext, getSearchDb,
  multiConceptResultsToJson, SEARCH_JSON_MESSAGE_CHARS, searchConversationsDetailed, searchMmapBytes, searchResultsToJson, type SearchHit,
} from '../src/search.js';
import type { MultiConceptResult } from '../src/types.js';
import { forAll } from './kit/property.js';
import { addFact, addTurn, day } from './kit/rows.js';
import { anyText } from './kit/transcript.js';
import { machine, runNode, tempDir } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));

const LONE_HALF = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const TIMES = { [day(3)]: '2026-03-04', '2026-03-04T05:00:00+09:00': '2026-03-03', 'N/A': 'N/A', '': '', '2026-03-04T10:00:00.123456Z': '2026-03-04' };
const longText = fc.oneof(anyText, fc.tuple(fc.nat(1200), fc.constantFrom('x', '😀', '가 ')).map(([n, unit]) => unit.repeat(n)));
const anyHit = fc.record({
  user: longText, assistant: longText, time: fc.constantFrom(...Object.keys(TIMES)), agent: fc.constantFrom('claude-code', 'codex', undefined),
  similarity: fc.option(fc.double({ min: 0, max: 1, noNaN: true }), { nil: undefined }), isBoth: fc.boolean(), line: fc.option(fc.integer({ min: 1, max: 9 })),
  passages: fc.array(fc.record({ from: fc.nat(300), chars: fc.integer({ min: 1, max: 280 }), isQuestion: fc.boolean() }), { maxLength: 3 }),
  summary: fc.constantFrom(undefined, 'A short summary.', 's'.repeat(299), 's'.repeat(300)),
}).map(({ user, assistant, time, agent, similarity, isBoth, line, passages, summary }, n): SearchHit => ({
  exchange: { id: `t${n}`, project: '-p', timestamp: time, userMessage: user, assistantMessage: assistant, archivePath: '/a/c.jsonl', lineStart: 3, lineEnd: 9, codingAgent: agent },
  similarity, matchedBy: similarity === undefined ? 'text' : isBoth ? 'both' : 'vector', snippet: user.slice(0, 20), readLine: line, summary,
  passages: passages.map(({ from, chars, isQuestion }) => {
    const text = (isQuestion ? user : assistant).slice(from, from + chars);
    return { role: isQuestion ? 'user' as const : 'assistant' as const, start: from, end: from + text.length, line, text };
  }).filter(({ text }) => text.trim()),
}));
const matching = ({ similarity: _, matchedBy: __, summary: ___, ...hit }: SearchHit, similarities: number[]): MultiConceptResult => ({
  ...hit, matchedBy: 'keyword', conceptSimilarities: similarities, averageSimilarity: (similarities[0] + similarities[1]) / 2,
});
const withoutHalves = (hit: SearchHit): boolean => !LONE_HALF.test(hit.exchange.userMessage + hit.exchange.assistantMessage + hit.passages!.map(({ text }) => text).join(' '));

forAll('as JSON a result has where to read it, and a bounded look at it that says it is one', [fc.array(anyHit, { maxLength: 6 }), fc.boolean()], (hits, isMany) => {
  const json = isMany ? multiConceptResultsToJson(hits.map((hit) => matching(hit, [0.5, NaN])), ['a', 'b'], hits) : searchResultsToJson(hits, {}, 'both');
  const answer = JSON.parse(json);
  expect(answer.count).toBe(hits.length);
  for (const results of [answer.results, answer.closest ?? []]) {
    results.forEach(({ exchange, clipped, readLine }: { exchange: SearchHit['exchange']; clipped: boolean; readLine?: number }, i: number) => {
      const { userMessage, assistantMessage, ...place } = hits[i].exchange;
      expect(exchange).toMatchObject(JSON.parse(JSON.stringify(place)));
      expect(readLine).toBe(hits[i].readLine ?? undefined);
      const [shown, whole] = [[exchange.userMessage, exchange.assistantMessage], [userMessage, assistantMessage]];
      shown.forEach((text, m) => {
        expect(text === whole[m] || (text.endsWith('…') && whole[m].startsWith(text.slice(0, -1)) && text.length >= SEARCH_JSON_MESSAGE_CHARS)).toBe(true);
        expect(text.length).toBeLessThanOrEqual(SEARCH_JSON_MESSAGE_CHARS + 1);
        if (!LONE_HALF.test(whole[m])) expect(text).not.toMatch(LONE_HALF);
      });
      expect(clipped).toBe(shown.some((text, m) => text !== whole[m]));
    });
  }
}, { runs: 150 });

forAll('as Markdown a result says how it was found, when it was, and the lines to read, on one line each', [anyHit, fc.boolean()], async (hit, isMany) => {
  const { exchange, similarity, summary, readLine, passages } = hit;
  const answer = isMany ? await formatMultiConceptResults([matching(hit, [similarity ?? NaN, 0.5])], ['a', 'b']) : await formatResults([hit]);
  const lines = answer.split('\n').slice(2);
  const agent = exchange.codingAgent === 'codex' ? ' @codex' : '';
  expect(lines[0].startsWith(`1. [-p, ${TIMES[exchange.timestamp]}${agent}] - `)).toBe(true);
  expect(lines[0].includes('%')).toBe(similarity !== undefined);
  if (isMany) expect(lines[1]).toBe(`   Concepts: a: ${similarity === undefined ? 'n/a' : `${Math.round(similarity * 100)}%`}, b: 50%`);
  else expect(answer.includes(`   ${summary}\n`)).toBe(summary !== undefined && summary.length < 300);
  const place = readLine === null ? 'Lines 3-9 in /a/c.jsonl' : `Lines ${readLine}-${readLine} in /a/c.jsonl (whole turn: 3-9)`;
  expect(lines.filter((text) => text.trim() === place)).toHaveLength(1);
  // The heading, what is said of concepts or the summary, the question, a line for each passage, the place, and the empty ones after it.
  expect(lines.length).toBeLessThanOrEqual(3 + passages!.length + 4);
  for (const { text } of passages!) expect(answer).toContain(text.replace(/\s+/g, ' ').trim());
  if (withoutHalves(hit)) expect(answer).not.toMatch(LONE_HALF);
}, { runs: 300 });

const SUMMARIES = {
  none: undefined, folder: undefined, closed: undefined, 'broken.zst': undefined, 'packed.zst': 'Packed words.', ' \n': undefined, 'Moved the deploy to Friday.\n': 'Moved the deploy to Friday.',
  'Invalid API key · Please run /login': undefined, 'API Error: 500': undefined, ' api error 529 overloaded': undefined, 'Your account does not have access to Claude Code': undefined,
  '{"facts": []}': undefined, '[]': undefined, '```json\n{"a":1}\n```': undefined, 'The API error was fixed.': 'The API error was fixed.',
} as const;
forAll('a summary that cannot be read, or is none, leaves the result as it is without one', [
  fc.array(fc.constantFrom(...Object.keys(SUMMARIES) as Array<keyof typeof SUMMARIES>), { minLength: 1, maxLength: 5 }),
], async (states) => {
  const { archive } = machine();
  const db = initDatabase();
  states.forEach((state, n) => {
    const archivePath = path.join(archive, '-p', `${n}.jsonl`);
    const file = summaryPathFor(archivePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (state === 'folder') fs.mkdirSync(file);
    else if (state === 'broken.zst') fs.writeFileSync(`${file}.zst`, 'not packed');
    else if (state === 'packed.zst') fs.writeFileSync(`${file}.zst`, zstdCompressSync(Buffer.from('Packed words.')));
    else if (state !== 'none') fs.writeFileSync(file, state === 'closed' ? 'closed' : state, { mode: state === 'closed' ? 0 : 0o600 });
    addTurn(db, { id: `t${n}`, userMessage: `zebra ${n}`, archivePath });
  });
  db.close();
  const { results } = await searchConversationsDetailed('zebra', { limit: 50 });
  expect(new Map(results.map(({ exchange, summary }) => [exchange.id, summary]))).toEqual(new Map(states.map((state, n) => [`t${n}`, SUMMARIES[state]])));
}, { runs: 60 });

const KINDS = ['INFLUENCES', 'SUPPORTS', 'SUPERSEDES', 'CONTRADICTS'];
forAll('of the neighbours of a fact a few are listed, short, and none that changes its meaning is left out for another', [
  fc.array(fc.tuple(fc.constantFrom(...KINDS), longText), { maxLength: 14 }),
], (neighbours) => {
  const { shown, omitted } = summarizeRelated(neighbours.map(([relation_type, fact]) => ({ relation: { relation_type, source_fact_id: 'f' }, fact: { id: 'f', fact } })));
  expect(shown.length).toBe(Math.min(neighbours.length, RELATED_MAX_ITEMS));
  expect(shown.length + omitted).toBe(neighbours.length);
  const telling = (kinds: string[]): number => kinds.filter((kind) => kind === 'SUPERSEDES' || kind === 'CONTRADICTS').length;
  const [listed, all] = [shown, neighbours.map(([relationType]) => ({ relationType }))].map((some) => telling(some.map(({ relationType }) => relationType)));
  expect(listed).toBe(Math.min(all, RELATED_MAX_ITEMS));
  for (const { text } of shown) expect(text.length).toBeLessThanOrEqual(RELATED_MAX_CHARS);
}, { runs: 200 });
forAll('a text on one line is the whole text or the beginning of it, and no character is cut in half', [longText, fc.integer({ min: 2, max: 400 })], (text, max) => {
  const [clipped, whole] = [clipLine(text, max), text.replace(/\s+/g, ' ').trim()];
  expect(clipped.length).toBeLessThanOrEqual(max);
  expect(clipped).not.toMatch(/\n/);
  if (whole.length <= max) expect(clipped).toBe(whole);
  else expect(clipped.endsWith('…') && whole.startsWith(clipped.slice(0, -1)) && clipped.length >= max - 2).toBe(true);
  if (!LONE_HALF.test(text)) expect(clipped).not.toMatch(LONE_HALF);
}, { runs: 300 });

forAll('the facts under an answer are of the project that was asked about, or of all', [
  fc.array(fc.constantFrom('/a', '/b', null), { minLength: 2, maxLength: 8 }), fc.array(fc.tuple(fc.nat(7), fc.nat(7), fc.constantFrom(...KINDS)), { maxLength: 12 }), fc.constantFrom('/a', '/b', null),
], async (projects, relations, project) => {
  machine();
  const db = initDatabase();
  const ids = projects.map((own, n) => addFact(db, { fact: `zebra crossing ${n} of ${own}`, project: own }));
  for (const [from, to, kind] of relations) {
    try { createRelation(db, ids[from % ids.length], kind as 'SUPPORTS', ids[to % ids.length], 'because'); } catch { /* one that may not be */ }
  }
  db.close();
  const context = await getKnowledgeContext('zebra crossing', project);
  const said = formatKnowledgeContext(context);
  if (projects.some((own) => own === project || own === null)) expect(context.facts.length).toBeGreaterThan(0);
  for (const [, own] of said.matchAll(/zebra crossing \d+ of (\/a|\/b|null)/g)) if (project !== null) expect([project, 'null']).toContain(own);
  expect(said.match(/zebra crossing/g)?.length ?? 0).toBe(context.facts.reduce((sum, { relatedFacts }) => sum + 1 + relatedFacts.length, 0));
}, { runs: 60 });

const DAY = '2026-01-02';
const anyArguments = fc.record({
  mode: fc.constantFrom('both', 'vector', 'text', undefined), limit: fc.option(fc.integer({ min: 1, max: 50 }), { nil: undefined }), after: fc.constantFrom(DAY, undefined),
  before: fc.constantFrom('2026-02-03', undefined), includeNoise: fc.boolean(), queries: fc.array(fc.constantFrom('a b', '-', 'x=y', '한글', ''), { minLength: 1, maxLength: 3 }), joined: fc.boolean(),
  literal: fc.array(fc.constantFrom('--text', '-x', '--limit', '--', 'plain'), { maxLength: 2 }), places: fc.array(fc.nat(9), { minLength: 5, maxLength: 5 }),
});
forAll('the arguments of a search mean the same in any order, and what is no option is an error and never a word to search for', [anyArguments, fc.nat(5)], (given, at) => {
  const { limit, after, before, includeNoise, joined, literal, places } = given;
  const queries = given.queries;
  const mode = queries.length + literal.length > 1 ? undefined : given.mode;
  const options = [
    ...(mode ? [[`--${mode}`]] : []), ...(includeNoise ? [['--include-noise']] : []),
    ...Object.entries({ '--limit': limit, '--after': after, '--before': before }).filter(([, value]) => value !== undefined).map(([name, value]) => (joined ? [`${name}=${value}`] : [name, `${value}`])),
  ];
  const parts = queries.map((query) => [query]);
  options.forEach((option, n) => parts.splice(places[n] % (parts.length + 1), 0, option));
  const argv = [...parts.flat(), ...(literal.length > 0 ? ['--', ...literal] : [])];
  const parsed = { kind: 'search', mode: mode ?? 'both', limit: limit ?? 10, after, before, includeNoise, queries: [...queries, ...literal] };
  expect(parseSearchArgs(argv)).toEqual(parsed);
  const end = parts.length;
  const put = (...more: string[]): string[] => [...parts.toSpliced(at % (end + 1), 0, more).flat(), ...(literal.length > 0 ? ['--', ...literal] : [])];
  expect(parseSearchArgs(put('--help'))).toEqual({ kind: 'help' });
  for (const wrong of [['--txt'], ['-x'], ['--limits=3'], ['--text=1'], ['--limit', '0'], ['--limit', '51'], ['--limit', 'abc'], ['--limit', '2.5'], ['--limit='], ['--after', 'yesterday'], ['--before=2026-1-1']]) {
    expect(() => parseSearchArgs(put(...wrong)), wrong.join(' ')).toThrow();
  }
  expect(() => parseSearchArgs(put('--text', '--vector'))).toThrow(/use one of/);
  expect(() => parseSearchArgs(options.flat())).toThrow('no search query given');
}, { runs: 300 });

it('the commands say what they are for, do it, and end with an error when they cannot', () => {
  const m = machine();
  const run = (cli: string, ...args: string[]): [number | null, string] => {
    const { status, out, err } = runNode(`dist/${cli}.js`, args);
    return [status, out + err];
  };
  for (const flag of ['--both', '--vector', '--text', '--after', '--before', '--limit', '--include-noise']) expect(SEARCH_USAGE).toContain(flag);
  for (const cli of ['search-cli', 'show-cli', 'stats-cli', 'analyze-cli']) expect(run(cli, '--help')).toEqual([0, expect.stringMatching(/^\nUsage: memory-bank \w+/)]);
  expect(run('search-cli', 'zebra')).toEqual([1, expect.stringMatching(/There is no conversation index yet: .*\n.*\nTry: memory-bank search --help/)]);
  expect(run('stats-cli')).toEqual([0, expect.stringContaining('Total Conversations: 0')]);
  const db = initDatabase();
  expect(run('search-cli', 'zebra')).toEqual([0, 'No results found.\n']);
  const file = path.join(m.archive, '-p', 'c.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `{"type":"user","message":{"role":"user","content":"a zebra <b>"}}\nbroken\n`);
  addTurn(db, { userMessage: 'a zebra', archivePath: file });
  db.close();
  expect(run('search-cli', '--text', 'zebra')).toEqual([0, expect.stringMatching(/^Found 1 relevant conversation:[^]*"?a zebra/)]);
  expect(run('search-cli', 'zebra', 'question')).toEqual([0, expect.stringMatching(/^(Found|No conversations)/)]);
  expect(run('search-cli', '--txt', 'zebra')).toEqual([1, expect.stringMatching(/^Error: unknown option: --txt/)]);
  expect(run('show-cli', file)).toEqual([0, expect.stringMatching(/^# Conversation[^]*a zebra <b>/)]);
  expect(run('show-cli', '--format', 'html', file)).toEqual([0, expect.stringMatching(/^<!DOCTYPE html>[^]*a zebra &lt;b&gt;/)]);
  for (const wrong of [[], ['--format', 'pdf', file], ['-x', file], [path.join(tempDir(), 'none.jsonl')]]) expect(run('show-cli', ...wrong)).toEqual([1, expect.stringMatching(/^Error: /)]);
  expect(run('analyze-cli', '--json')).toEqual([0, expect.stringMatching(/^\{[^]*"totalExchanges": 1/)]);
  expect(run('analyze-cli', '--out', path.join(m.dir, 'report.md'))).toEqual([0, expect.stringMatching(/^Report written to /)]);
  expect(fs.readFileSync(path.join(m.dir, 'report.md'), 'utf8')).toMatch(/^# Conversation History Analysis/);
  for (const wrong of [['--top', '0'], ['--months', 'x'], ['--what']]) expect(run('analyze-cli', ...wrong)).toEqual([1, expect.stringMatching(/^Error analyzing history: /)]);
}, 120_000);

forAll('the memory map of the search is what is asked for, and a value that is no number is said to be none', [
  fc.oneof(fc.constantFrom('', '0', ' 1048576 ', '-1', '1.5', '1e6', '12abc', '9'.repeat(15), '9'.repeat(16)), fc.nat().map(String)),
], (raw) => {
  const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const isNumber = /^\s*\d{1,15}\s*$/.test(raw);
  expect(searchMmapBytes(raw)).toBe(isNumber ? Number(raw) : DEFAULT_SEARCH_MMAP_BYTES);
  expect(said).toHaveBeenCalledTimes(isNumber || raw === '' ? 0 : 1);
  said.mockRestore();
});
it('the connection the searches share has it, and no other', () => {
  machine();
  initDatabase().close();
  vi.stubEnv('MEMORY_BANK_SQLITE_MMAP_BYTES', '8388608');
  expect(getSearchDb().pragma('mmap_size', { simple: true })).toBe(8388608);
  const other = initDatabase();
  expect(other.pragma('mmap_size', { simple: true })).not.toBe(8388608);
  other.close();
  vi.unstubAllEnvs();
});
