/**
 * Reading a conversation: the `read` tool and `memory-bank show` (src/show.ts), and which file may be opened
 * (src/read-guard.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { initDatabase } from '../src/db.js';
import { indexExchanges } from '../src/index-exchanges.js';
import { parseConversation } from '../src/parser.js';
import { ACCESS_DENIED_MESSAGE, resolveReadableConversation } from '../src/read-guard.js';
import { closestToConcepts, formatMultiConceptResults, formatResults, searchConversationsDetailed, searchMultipleConcepts, searchResultsToJson } from '../src/search.js';
import { formatConversationAsHTML, formatConversationAsMarkdown, readConversationRange, type ConversationRangeOptions } from '../src/show.js';
import { forAll } from './kit/property.js';
import { anyText, anyTranscript, endsIn, line, queued, type Role } from './kit/transcript.js';
import { machine, REPO, tempDir } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));

const TIME = '2026-10-01T03:04:05.000Z';
/** A line of a transcript, and what of it an answer shows in this order when nothing is clipped. */
interface Line { text: string; shows: string[]; isMessage: boolean; blocks: string[]; }

const said = fc.oneof(
  fc.array(fc.constantFrom('배포', 'one', '😀', '\n', '\u2028', '`x`', '<b>'), { minLength: 1, maxLength: 12 }).map((words) => `t${words.join(' ')}`),
  fc.constantFrom('ok'),
);
const blockText = fc.tuple(fc.constantFrom('z', '가 ', '😀'), fc.oneof(fc.nat(30), fc.integer({ min: 900, max: 2600 }))).map(([word, n]) => word.repeat(n + 1));
const act = fc.record({
  kind: fc.constantFrom('ask', 'queued', 'answer', 'answer', 'call', 'call', 'result', 'result', 'note', 'other'),
  text: said, more: said, block: blockText, side: fc.boolean(), isObject: fc.boolean(),
  other: fc.constantFrom('', 'null', '[]', '7', '{broken', '{"type":"summary","summary":"s"}', '{"type":"user"}', '{"type":"assistant","message":null}', '{"type":"attachment","attachment":{"type":"queued_command","commandMode":"task-notification","prompt":"hidden"}}'),
});
/** A conversation whose calls get their results, some of them late or never. */
const conversation = fc.array(act, { minLength: 1, maxLength: 14 }).map((acts) => {
  const lines: Line[] = [];
  const open: Array<{ id: string; at: Line }> = [];
  acts.forEach(({ kind, text, more, block, side, isObject, other }, n) => {
    const add = (role: Role, content: Array<Record<string, unknown>>, shows: string[], extra: object = {}): Line => {
      const at = { text: line(role, content, { timestamp: TIME, isSidechain: side, uuid: n % 3 ? `u${n}` : undefined, cwd: '/w', ...extra }).trimEnd(), shows, isMessage: true, blocks: [] as string[] };
      lines.push(at);
      return at;
    };
    if (kind === 'other') lines.push({ text: other, shows: [], isMessage: false, blocks: [] });
    if (kind === 'ask') add('user', [{ type: 'text', text }, { type: 'text', text: more }], [text, more]);
    if (kind === 'queued') {
      lines.push({ text: queued([{ type: 'text', text }, { type: 'text', text: more }], 'prompt', { timestamp: TIME, isSidechain: side, uuid: `u${n}` }).trimEnd(), shows: [text, more], isMessage: true, blocks: [] });
    }
    if (kind === 'answer') add('assistant', [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text }], [text]);
    if (kind === 'call') {
      const input = isObject ? { given: block } : block;
      const at = add('assistant', [{ type: 'tool_use', id: `t${n}`, name: `Tool${n}`, input: { input } }], [`Tool${n}`]);
      at.blocks.push(isObject ? JSON.stringify(input, null, 2) : block);
      open.push({ id: `t${n}`, at });
    }
    const last = kind === 'result' || kind === 'note' ? open.pop() : undefined;
    if (!last) return;
    const result = { type: 'tool_result', tool_use_id: last.id, content: block };
    last.at.blocks.push(block);
    if (kind === 'result') Object.assign(add('user', [result], []), { isMessage: false });
    else add('user', [result, { type: 'text', text }], [text], { toolUseResult: 'x' });
  });
  return lines;
});

const store = (lines: readonly string[], isCompressed = false): string => {
  const file = path.join(tempDir('talk'), 'c.jsonl');
  const bytes = Buffer.from(lines.map((text) => `${text}\n`).join(''));
  fs.writeFileSync(isCompressed ? `${file}.zst` : file, isCompressed ? zstdCompressSync(bytes) : bytes);
  return isCompressed ? `${file}.zst` : file;
};
/** What an answer says besides the messages. */
const CUTS = /…\[message at line \d+ continues from character \d+ of \d+\]\n\n|\n\n…\[message clipped: characters \d+-\d+ of \d+ shown\]\n\n|\n---\n\*\*🔀 SIDECHAIN (?:START|END)\*\*\n---\n\n/g;
const LOOSE_RESULT = /…\[line \d+: the result of a tool call that is not in these lines\]\n\n/g;
const FOOTER = /\n---\n_Output truncated at the (\d+)-char limit: .*Continue with startLine=(\d+)(?:, startChar=(\d+))?(?:, endLine=(\d+))?(, full=true)?\._\n$/s;
const bodyOf = (answer: string): string => answer.replace(FOOTER, '').replace(/^[^]*?## Messages\n\n/, '').replace(/^_No user or assistant messages in lines \d+-\d+\._\n$/, '');
const messagesIn = (...answers: string[]): string => answers.map(bodyOf).join('').replace(CUTS, '').replace(LOOSE_RESULT, '');

/** Read on as each answer says, to the end. */
async function follow(file: string, options: ConversationRangeOptions): Promise<string[]> {
  const answers = [await readConversationRange(file, options)];
  for (let next = FOOTER.exec(answers[0]); next; next = FOOTER.exec(answers.at(-1)!)) {
    const [, limit, startLine, startChar, endLine, full] = next;
    if (options.maxChars && Number(limit) !== options.maxChars) expect(limit).toBe('8000000');
    expect([endLine && Number(endLine), Boolean(full)]).toEqual([options.endLine, Boolean(options.full)]);
    const given = { ...options, startLine: Number(startLine), startChar: startChar ? Number(startChar) : undefined };
    answers.push(await readConversationRange(file, given));
    if (answers.length > 5000) throw new Error('it does not come to an end');
  }
  return answers;
}

/** Read with every other limit there is for so short a conversation. */
const TALK = (['user', 'assistant'] as const).map((role): Line => ({ text: line(role, `배포 😀 ${role} one`, { timestamp: TIME }).trimEnd(), shows: [`배포 😀 ${role} one`], isMessage: true, blocks: [] }));
/** The same after a result whose call is not read. */
const LOOSE: Line[] = [
  { text: line('assistant', [{ type: 'tool_use', id: 't0', name: 'Tool0', input: {} }], { timestamp: TIME }).trimEnd(), shows: ['Tool0'], isMessage: true, blocks: [] },
  { text: line('user', [{ type: 'tool_result', tool_use_id: 't0', content: 'z' }]).trimEnd(), shows: [], isMessage: false, blocks: [] },
  ...TALK,
];
forAll('any range is read to its end by following what each answer says, and shows all that is in it', [
  conversation, fc.nat(16), fc.option(fc.nat(16)), fc.integer({ min: 1, max: 1500 }), fc.boolean(), fc.boolean(), fc.constantFrom('ko-KR', 'en-US', 'de-DE'),
], async (lines, from, to, least, full, isCompressed, locale) => {
  // A line with a separator in it takes up two numbers.
  const starts = lines.reduce((numbers, { text }) => [...numbers, numbers.at(-1)! + 1 + endsIn(text)], [1]);
  const total = starts.pop()! - 1;
  const [startLine, endLine] = [from + 1, to === null ? undefined : to + 1];
  const file = store(lines.map(({ text }) => text), isCompressed);
  const options = { startLine, endLine, full, locale };
  const read = (more: object): Promise<string> => readConversationRange(file, { ...options, ...more });
  const refusal = endLine && endLine < startLine ? 'Invalid line range' : startLine > total ? `outside the file: it has ${total} lines` : undefined;
  if (refusal) {
    await expect(read({ maxChars: least })).rejects.toThrow(refusal);
    return;
  }

  const whole = await read({ maxChars: Infinity });
  const isIn = (i: number): boolean => (starts[i + 1] ?? total + 1) > startLine && (!endLine || starts[i] <= endLine);
  let at = 0;
  lines.forEach((own, i) => {
    if (!isIn(i)) return;
    for (const text of own.shows) {
      at = whole.indexOf(text, at) + text.length;
      expect(at, `${text} of line ${starts[i]}`).toBeGreaterThanOrEqual(text.length);
    }
    const isNear = (n: number): boolean => n === 0 || !endLine || starts[lines.findIndex(({ text }, k) => k > i && text.includes(`"tool_use_id":"t${i}"`))] <= endLine + 8;
    own.blocks.filter((_, n) => isNear(n)).forEach((text) => {
      const kept = text.slice(0, 2000).replace(/[\ud800-\udbff]$/, '');
      const shown = full || text.length <= 2000 ? text : `${kept}\n…[+${text.length - kept.length} chars not shown — read again with full: true]`;
      at = whole.indexOf(shown, at) + shown.length;
      expect(at, `a block of line ${starts[i]}`).toBeGreaterThanOrEqual(shown.length);
    });
  });
  const count = lines.filter((own, i) => own.isMessage && isIn(i)).length;
  expect(whole.match(/\{#(?:u|msg-)\d+\}/g)?.length ?? 0).toBe(count);
  if (count > 0) expect(whole).toContain(`(${new Date(TIME).toLocaleString(locale)})`);
  expect(whole).not.toContain('hidden');
  const isCallRead = (id: string): boolean => lines.some(({ text }, i) => text.includes(`"id":"${id}"`) && (starts[i + 1] ?? total + 1) > startLine);
  const resultsIn = lines.filter((_, i) => isIn(i)).flatMap(({ text }) => /"tool_use_id":"(\w+)"/.exec(text)?.[1] ?? []);
  expect(whole.match(LOOSE_RESULT)?.length ?? 0).toBe(resultsIn.filter((id) => !isCallRead(id)).length);
  expect(whole.split('SIDECHAIN START').length).toBe(whole.split('SIDECHAIN END').length);
  if (count === 0) return;

  const maxChars = whole.length < 500 ? least : Math.max(least, 200 + Math.ceil(whole.length / 20)); // not a thousand calls
  const answers = await follow(file, { ...options, maxChars });
  expect(messagesIn(...answers)).toBe(messagesIn(whole));
  for (const answer of answers) {
    expect(answer.length).toBeLessThan(Math.max(maxChars, 200) + 700);
    expect(answer).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    const [, skipTo] = /to skip the rest of it instead, start at line (\d+)/.exec(answer) ?? [];
    if (skipTo) await read({ startLine: Number(skipTo), maxChars });
    else if (/up to character/.test(answer)) expect(answer).toMatch(/nothing follows it in the requested range/);
  }
}, { runs: 250, timeout: 120_000, examples: [TALK, LOOSE].flatMap((lines, from) => Array.from({ length: 250 }, (_, n) => [lines, from, null, 2 * n + 1, false, false, 'ko-KR'])) });

it('what one call reads of a file is bounded, says so, and names a line that is there', async () => {
  const big = 'y'.repeat(2_700_000);
  for (const count of [1, 2, 3, 4, 7]) {
    const file = store(Array.from({ length: count }, (_, n) => line('assistant', [{ type: 'text', text: `part ${n}` }, { type: 'tool_use', id: `${n}`, name: 'Read', input: { big } }]).trimEnd()));
    const answers = await follow(file, {});
    expect(answers.length).toBe(Math.ceil(count / 3));
    expect(messagesIn(...answers).match(/part \d/g)).toHaveLength(count);
    for (const answer of answers.slice(0, -1)) expect(answer).toMatch(/at the 8000000-char limit: lines \d+-\d+ shown \(the limit is on the file text one call reads/);
  }
  const file = store([line('user', 'short').trimEnd()]);
  await expect(readConversationRange(file, { startChar: 5000 })).rejects.toThrow(/startChar 5000 is past the end of the message at line 1: it has \d+ characters/);
});

it('what the documents quote of an answer is what an answer says', async () => {
  const shapesOf = (text: string): string[] =>
    (text.match(/_Output truncated at .*?\._|…\[(?:message clipped|\+)[^\]]*\]/g) ?? []).map((quote) => quote.replace(/\d+|N(?= chars)/g, '#'));
  const say = (text: string): string => line('assistant', text).trimEnd();
  const file = store([say('a'.repeat(15_000)), say('b'.repeat(26_000)), say('c'.repeat(90_000)), line('assistant', [{ type: 'tool_use', name: 'Read', input: { all: 'd'.repeat(3000) } }]).trimEnd()]);
  const heavy = store(Array.from({ length: 4 }, () => line('assistant', [{ type: 'tool_use', name: 'Read', input: { all: 'e'.repeat(2_700_000) } }]).trimEnd()));
  const real = new Set([...await follow(file, { endLine: 4 }), ...await follow(heavy, {})].flatMap(shapesOf));
  const documents = ['skills/remembering-conversations/MCP-TOOLS.md', 'agents/search-conversations.md', 'prompts/search-agent.md'];
  const quoted = documents.flatMap((document) => shapesOf(fs.readFileSync(path.join(REPO, document), 'utf8')));
  expect(quoted.length).toBeGreaterThan(5);
  expect([...real]).toEqual(expect.arrayContaining(quoted));
});

const flat = (text: string): string => text.replace(/\s+/g, ' ');
forAll('every turn that is in the index can be read where the index says it is', [anyTranscript, fc.integer({ min: 200, max: 4000 })], async (lines, maxChars) => {
  const file = store([]);
  fs.writeFileSync(file, lines.join(''));
  for (const { lineStart, lineEnd, userMessage, assistantMessage } of await parseConversation(file, '-p', file)) {
    const answers = await follow(file, { startLine: lineStart, endLine: lineEnd, full: true, maxChars });
    const shown = flat(messagesIn(...answers));
    let at = 0;
    for (const part of `${userMessage}\n${assistantMessage}`.split('\n').map((text) => flat(text).trim())) {
      const next = shown.indexOf(part, at);
      expect(next, part).toBeGreaterThanOrEqual(at);
      at = next + part.length;
    }
  }
}, { runs: 150 });

forAll('Markdown and HTML show the same messages of whatever a file holds', [anyTranscript], (lines) => {
  const jsonl = lines.join('');
  const [markdown, html] = [formatConversationAsMarkdown(jsonl), formatConversationAsHTML(jsonl)];
  expect(html.match(/<div class="message /g)?.length ?? 0).toBe(markdown.match(/^### \*\*(?:User|Agent|Subagent)\*\* .*\{#msg-\d+\}$/gm)?.length ?? 0);
}, { runs: 150 });

const HOSTILE = [
  '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<iframe src="//evil"></iframe>', '[a](javascript:alert(1))', '[b]( JaVaScRiPt:alert(1))',
  '[c](data:text/html,x)', '![d](https://evil/x.png)', '[e](https://ok/"onmouseover="x)', '[f](https://ok)', '<a href="file:///etc">g</a>', '"><b onclick=x>', '**bold**',
  '# title', '- item', '`code`', '```\n<svg onload=x>\n```', '\n\n', '&lt;script&gt;', '[h][1]\n\n[1]: javascript:x', '<https://ok>', 'plain',
];
const TAGS = 'html head meta title style body div table tr th td b a p h1 h2 h3 ul ol li strong em code pre blockquote br hr del thead tbody'.split(' ');
forAll('an exported conversation runs nothing and calls nobody, whatever was said in it', [
  fc.array(fc.constantFrom(...HOSTILE), { minLength: 1, maxLength: 8 }).map((parts) => parts.join(' ')), fc.constantFrom<Role>('user', 'assistant'),
], (text, role) => {
  const html = formatConversationAsHTML(line(role, [{ type: 'text', text }, { type: 'tool_use', id: text, name: text, input: { [text]: text } }], { uuid: text, cwd: text }));
  expect(html).toContain(`content="default-src 'none'; `);
  const body = html.slice(html.indexOf('<body>'));
  for (const [, tag, attributes] of body.matchAll(/<([a-z][a-z0-9]*)\b((?:"[^"]*"|[^>"])*)>/gi)) {
    expect(TAGS).toContain(tag);
    for (const [, name, value] of attributes.matchAll(/([^\s=]+)="([^"]*)"/g)) {
      expect(['class', 'id', 'href', 'rel']).toContain(name);
      if (name === 'href') expect(value).toMatch(/^(?:https?:|mailto:|#)/);
    }
    expect(attributes.replace(/\s[a-z]+="[^"]*"/g, '')).toBe('');
  }
}, { runs: 300, examples: [[HOSTILE.join(' '), 'assistant']] });

describe('which file may be opened', () => {
  const NAMES = ['.', '..', 'in', 'out', 'to-in', 'to-out', 'real.jsonl', 'linked.jsonl', 'packed.jsonl', 'away.jsonl', 'none.jsonl', 'packed.jsonl.zst', 'notes.txt'];
  /** Two folders with the same names in them: one conversations may be read from, and one next to it whose name begins the same. */
  function folders(): { root: string; outside: string } {
    const base = fs.realpathSync(tempDir('guard'));
    const [root, outside] = [path.join(base, 'archive'), path.join(base, 'archive-2')];
    for (const dir of [root, outside]) {
      fs.mkdirSync(path.join(dir, 'in', 'in'), { recursive: true });
      for (const at of [dir, path.join(dir, 'in')]) {
        fs.symlinkSync(path.join(root, 'in'), path.join(at, 'to-in'));
        fs.symlinkSync(outside, path.join(at, 'to-out'));
        for (const name of ['real.jsonl', 'packed.jsonl.zst', 'notes.txt']) fs.writeFileSync(path.join(at, name), '');
        fs.symlinkSync(path.join(root, 'real.jsonl'), path.join(at, 'linked.jsonl'));
        fs.symlinkSync(path.join(outside, 'real.jsonl'), path.join(at, 'away.jsonl'));
      }
    }
    return { root, outside };
  }
  const { root, outside } = folders();
  const real = (file: string): string | undefined => { try { return fs.realpathSync(file); } catch { return undefined; } };
  const isInside = (file: string | undefined): boolean => file === root || Boolean(file?.startsWith(`${root}/`));
  const answerTo = (asked: string, base: string | null): string => {
    try { return resolveReadableConversation(asked, [root, 'relative/folder', undefined as unknown as string], base); } catch (error) { return (error as Error).message; }
  };
  function expected(asked: string, base: string | null): unknown {
    if (base === null) return expect.stringMatching(/a relative path cannot be resolved/);
    const file = path.resolve(base, asked);
    if (!/\.jsonl(\.zst)?$/.test(file)) return 'Invalid file type: only .jsonl files are supported';
    const [folder, target] = [real(path.dirname(file)), real(file) ?? real(`${file}.zst`)];
    if (target) return isInside(folder) && isInside(target) ? target : ACCESS_DENIED_MESSAGE;
    // Nothing is there: that is said of a place in the folders only. Of a folder that is not there it depends on what is above it.
    if (folder) return isInside(folder) ? `File not found: ${file}` : ACCESS_DENIED_MESSAGE;
    return expect.stringMatching(/^(File not found: |Access denied)/);
  }
  forAll('a conversation in the folders for them, and nothing is told about any other path', [
    fc.array(fc.constantFrom(...NAMES), { minLength: 1, maxLength: 5 }), fc.constantFrom<'root' | 'outside' | 'session' | 'nobody'>('root', 'outside', 'session', 'nobody'),
  ], (names, start) => {
    const base = { root, outside, session: path.join(root, 'in'), nobody: null }[start];
    const isRelative = start === 'session' || start === 'nobody';
    const asked = isRelative ? names.join('/') : `${base}/${names.join('/')}`;
    const answer = answerTo(asked, isRelative ? base : null);
    expect(answer).toEqual(expected(asked, base));
  }, { runs: 600 });
});

const PLACES = ['question', 'answer', 'last answer'] as const;
forAll('what was said anywhere in a conversation is found by its words, shown, and read where the answer says', [
  fc.array(fc.tuple(anyText, anyText, anyText), { minLength: 1, maxLength: 3 }), fc.nat(2), fc.constantFrom(...PLACES), fc.nat(9000), fc.constantFrom('one', 'two concepts', 'json'),
], async (turns, which, place, at, how) => {
  machine();
  const word = 'qzx7';
  const filler = 'other words of the same message '.repeat(300);
  const text = `${filler.slice(0, at)} ${word} 표식 ${filler.slice(at)}`;
  const lines = turns.flatMap(([question, answer, more], n) => [
    line('user', `ask ${n} ${question} ${n === which % turns.length && place === 'question' ? text : ''}`),
    line('assistant', `say ${answer} ${n === which % turns.length && place === 'answer' ? text : ''}`), line('assistant', [{ type: 'tool_use', name: 'Bash', input: { command: 'x' } }]),
    line('assistant', `then ${more} ${n === which % turns.length && place === 'last answer' ? text : ''}`),
  ]);
  const file = store([]);
  fs.writeFileSync(file, lines.join(''));
  const db = initDatabase();
  await indexExchanges(db, await parseConversation(file, '-p', file), {});
  db.close();
  let answer: string;
  if (how === 'two concepts') {
    const found = await searchMultipleConcepts([word, '표식']);
    answer = await formatMultiConceptResults(found, [word, '표식'], await closestToConcepts([word, '표식'], {}, found));
  } else {
    const { results, meta } = await searchConversationsDetailed(word);
    answer = await formatResults(results, meta);
    if (how === 'json') {
      const [{ exchange, readLine, passages }] = JSON.parse(searchResultsToJson(results, meta, 'both')).results;
      expect(passages.some((passage: { text: string }) => passage.text.includes(word))).toBe(true);
      answer = `${word} Lines ${readLine}-${readLine} in ${exchange.archivePath}`;
    }
  }
  expect(answer).toContain(word);
  const [, start, end, archived] = /Lines (\d+)-(\d+) in (\S+)/.exec(answer)!;
  const read = await follow(archived, { startLine: Number(start), endLine: Number(end), maxChars: 3000 });
  expect(messagesIn(...read)).toContain(word);
}, { runs: 60, timeout: 120_000 });
