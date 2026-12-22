// monotonicity-ok: the 12 cases that were here are inputs of the properties below; who calls indexExchanges is seen in sync.test.ts, where every way in gives the same index
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RECORD_VERSION } from '../src/archive-progress.js';
import { CONSOLIDATION_SYSTEM_PROMPT } from '../src/consolidator.js';
import { parseGuarded } from '../src/conversation-guard.js';
import { EXTRACTION_SYSTEM_PROMPT } from '../src/fact-extractor.js';
import { readHookInput } from '../src/hook-stdin.js';
import { isNoiseExchange, OBSERVER_PROMPT_PREFIX, shouldIndexExchange, WARMUP_MESSAGE } from '../src/noise.js';
import { BATCH_CLASSIFY_SYSTEM_PROMPT, DETECT_RELATION_SYSTEM_PROMPT } from '../src/ontology-classifier.js';
import { WORKER_PROMPT_PREFIXES } from '../src/paths.js';
import { buildPollutionWhere } from '../src/pollution-predicate.js';
import { exchangeProjectKeys } from '../src/project-canon.js';
import { injectionQuery, promptSkipReason } from '../src/prompt-gate.js';
import { NOISE_EXCHANGE_SQL } from '../src/search.js';
import { forAll } from './kit/property.js';
import { anyText, line, turn } from './kit/transcript.js';
import { emptyDb, REPO, tempDir } from './kit/world.js';

/** A text that marks such a turn, and texts that only look like it. */
const changes: Array<(mark: string) => string> = [
  (mark) => mark, (mark) => `${mark} 순서 알려줘`, (mark) => `${mark}\n<what_happened>`, (mark) => ` ${mark}`, (mark) => `${mark}\n`, (mark) => mark.slice(0, -1),
  (mark) => mark.toLowerCase(), (mark) => mark.toUpperCase(), (mark) => mark.replaceAll('_', 'x'), (mark) => `이건 뭐야: ${mark}`, () => '',
];
describe('what no person wrote', () => {
  const nearMark = fc.tuple(fc.constantFrom(WARMUP_MESSAGE, OBSERVER_PROMPT_PREFIX, ...WORKER_PROMPT_PREFIXES), fc.constantFrom(...changes))
    .map(([mark, change]) => change(mark));
  const db = emptyDb();
  const insert = db.prepare(`
    INSERT INTO exchanges (id, project, timestamp, user_message, assistant_message, archive_path, line_start, line_end, is_sidechain)
    VALUES ('x', ?, '', ?, '', '', 1, 2, ?)`);
  forAll('is known by one rule: the index refuses it, a search hides it and a purge finds it; what a person writes about it stays', [
    fc.oneof({ weight: 3, arbitrary: nearMark }, { weight: 1, arbitrary: anyText }), fc.constantFrom(null, 0, 1),
    fc.constantFrom('-app', '-x-memory-bank-llm', '-memory-bank-llm-notes'),
  ], (text, sidechain, project) => {
    const isWarmup = sidechain === 1 && text === 'Warmup';
    const isObserver = text.startsWith('<observed_from_primary_session>');
    const isWorker = WORKER_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix));
    expect(isNoiseExchange(text, sidechain)).toBe(isWarmup || isObserver);
    expect(shouldIndexExchange({ userMessage: text, isSidechain: sidechain })).toBe(!isWarmup && !isObserver && !isWorker);

    db.exec('DELETE FROM exchanges');
    insert.run(project, text, sidechain);
    const matches = (where: string, params: unknown[] = []): boolean => db.prepare(`SELECT 1 FROM exchanges AS e WHERE ${where}`).get(...params) !== undefined;
    expect(matches(NOISE_EXCHANGE_SQL)).toBe(isWarmup || isObserver);
    for (let families = 0; families < 8; families++) {
      const [legacyPrompts, warmup, observer] = [1, 2, 4].map((bit) => (families & bit) > 0);
      const { where, params } = buildPollutionWhere({ legacyPrompts, warmup, observer, alias: 'e' });
      const isPurged = project === '-x-memory-bank-llm' || (legacyPrompts && isWorker) || (warmup && isWarmup) || (observer && isObserver);
      expect(matches(where, params), JSON.stringify({ legacyPrompts, warmup, observer })).toBe(isPurged);
    }
  }, { runs: 1000 });

  it('every prompt of a worker begins with a text of the list, each with its own', () => {
    const prompts = [EXTRACTION_SYSTEM_PROMPT, BATCH_CLASSIFY_SYSTEM_PROMPT, DETECT_RELATION_SYSTEM_PROMPT, CONSOLIDATION_SYSTEM_PROMPT];
    const found = prompts.map((prompt) => WORKER_PROMPT_PREFIXES.filter((prefix) => prompt.startsWith(prefix)));
    expect(found.map((prefixes) => prefixes.length)).toEqual([1, 1, 1, 1]);
    expect(new Set(found.flat()).size).toBe(WORKER_PROMPT_PREFIXES.length);
  });
});

/** By the version of the records in the index: what is made of the transcripts below. Records of another version do not count. */
const TAKEN: Record<number, string> = { 2: '4cff21e92bae8ed4' };
it('of the same transcripts the same turns are taken as long as the records have the same version', async () => {
  const file = path.join(tempDir(), 'x.jsonl');
  const taken = async (content: string): Promise<unknown> => {
    fs.writeFileSync(file, content);
    fs.utimesSync(file, 1_790_000_000, 1_790_000_000);
    const { exchanges, excluded } = await parseGuarded(file, 'p', '/archive/x.jsonl');
    return [excluded, exchanges.filter(shouldIndexExchange)];
  };
  const textOf = (names: string[]): string => names.map((name) => fs.readFileSync(path.join(REPO, name), 'utf8')).join('');
  const rules = textOf(['src/noise.ts', 'src/conversation-guard.ts']);
  const marks = [...WORKER_PROMPT_PREFIXES, ...[...rules.matchAll(/'([^'.\n][^'\n]{4,})'/g)].map(([, text]) => text)];
  const found = [await taken(textOf(['tiny', 'short', 'medium'].map((name) => `test/fixtures/${name}-conversation.jsonl`)))];
  for (const text of marks.flatMap((mark) => changes.map((change) => change(mark)))) for (const isSidechain of [true, false]) {
    const answer = line('assistant', [{ type: 'text', text }, { type: 'tool_use', name: 'Read', input: { text } }]);
    found.push(await taken(line('user', text, { isSidechain }) + answer));
  }
  const print = createHash('sha256').update(JSON.stringify(found)).digest('hex').slice(0, 16);
  expect(print, 'Other turns are taken now. Raise RECORD_VERSION, so that all is read again, and put this here for it').toBe(TAKEN[RECORD_VERSION]);
});

describe('what a hook is given', () => {
  forAll('is read to its end, in whatever pieces it comes', [anyText, fc.array(fc.nat(80), { maxLength: 4 })], async (text, cuts) => {
    const bytes = Buffer.from(JSON.stringify({ prompt: `😀${text}` }));
    const input = new PassThrough();
    const read = readHookInput(input, 60_000);
    const places = [0, ...cuts.sort((a, b) => a - b), bytes.length];
    for (const [i, from] of places.slice(0, -1).entries()) {
      input.write(bytes.subarray(from, places[i + 1]));
      await setImmediate();
    }
    input.end();
    expect(await read).toBe(bytes.toString());
  });

  it('does not hold it up: of an input that does not end it takes what came in time, and nothing from a terminal', async () => {
    const endless = new PassThrough();
    endless.write('{"prompt":"half');
    expect(await readHookInput(endless, 30)).toBe('{"prompt":"half');
    expect(await readHookInput(Object.assign(new PassThrough(), { isTTY: true }), 60_000)).toBe('');
  });

  const REASONS = {
    '<task-notification>': 'task-notification', '<local-command-stdout>': 'local-command', '<local-command-caveat>': 'local-command',
    '<cross-session-message from="worker">': 'cross-session', '<teammate-message teammate_id="qa">': 'teammate-message', '<system-reminder>': 'system-reminder',
  };
  const REMINDER = '<system-reminder>The user opened a file</system-reminder>\n';
  const command = (args: string): string => `<command-message>qa</command-message>\n<command-name>/qa</command-name>\n<command-args>${args}</command-args>`;
  const written = anyText.map((text) => text.trim()).filter((text) => !text.startsWith('<'));
  forAll('is searched for by what a person wrote: without what the program puts around it, and not at all when that is nothing or too little', [
    written, fc.constantFrom('', REMINDER, REMINDER + REMINDER, 'command', ...Object.keys(REASONS)), fc.constantFrom('', ' \n'),
  ], (text, before, space) => {
    const prompt = space + (before === 'command' ? command(text) : before + text);
    const query = before === '' ? prompt : text;
    const whenEmpty = { '': 'empty', 'command': 'slash-command' }[before] ?? 'system-reminder';
    const whenShort = query.length < 20 ? 'short' : null;
    const reason = REASONS[before as keyof typeof REASONS] ?? (text === '' ? whenEmpty : whenShort);
    expect(injectionQuery(prompt)).toEqual({ query: reason ? null : query, reason });
    expect(promptSkipReason(prompt)).toBe(reason);
  }, { runs: 500, examples: [['이 로그에 <task-notification> 태그가 왜 남는지 설명해줘', '', '']] });

  forAll('names its project by a path, and the index by the name Claude Code makes of it', [
    fc.array(fc.constantFrom('Users', 'my_app.v2', '분양데이터', 'a b', '-x'), { minLength: 1, maxLength: 4 }),
  ], (names) => {
    const folder = `/${names.join('/')}`;
    const slug = folder.replace(/[^a-zA-Z0-9]/g, '-');
    expect(exchangeProjectKeys(folder)).toContain(slug);
    expect(exchangeProjectKeys(slug)).toEqual([slug]);
    expect(exchangeProjectKeys('')).toEqual([]);
  });
});
