import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** Every step on files goes through `disk.step`: a test can do something before one, or in its place. */
type Step = (run: (...args: any[]) => unknown, args: any[], name: string) => unknown;
const disk = vi.hoisted(() => { const plain: Step = (run, args) => run(...args); return { plain, step: plain }; });
vi.mock('node:fs', async (original) => {
  const real = (await original<{ default: Record<string, never> }>()).default;
  const steps = Object.entries(real).filter(([name]) => name.endsWith('Sync'))
    .map(([name, run]) => [name, (...args: unknown[]) => disk.step(run, args, name)]);
  const module = { ...real, ...Object.fromEntries(steps) };
  return { ...module, default: module };
});

import { archiveConversation } from '../src/archive-copy.js';
import {
  archiveChunks, archivedIdentity, archiveTrailingBytes, readArchiveFile, readArchiveLineRange, readResolvedArchiveFile, removeAllSummaries, summaryPathFor,
  unpackedLimit,
} from '../src/archive-io.js';
import { archiveLines, FILE_START, lineText, type ArchiveLine, type LinePosition } from '../src/archive-lines.js';
import { ensureArchiveProgressTable, placeToBegin, recordIndexed } from '../src/archive-progress.js';
import { EXCLUSION_MARKERS, parseGuarded } from '../src/conversation-guard.js';
import { indexExchanges } from '../src/index-exchanges.js';
import { parseConversation } from '../src/parser.js';
import { parseForIndex } from '../src/session-exclusion.js';
import { explore, sharedDb } from './kit/interleave.js';
import { everyList, forAll } from './kit/property.js';
import { anyLine, endsIn, line, queued, SESSION, turn } from './kit/transcript.js';
import { emptyDb, REPO, tempDir } from './kit/world.js';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 }); // on a busy machine: a test that is cut off goes on, and into the next one
/** New folders, gone after the test: there are thousands. */
let folders: string[] = [];
function folder(): string {
  folders = [...folders, tempDir('archive')];
  return folders.at(-1)!;
}
afterEach(() => {
  for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true });
  folders = [];
});
const write = (content: string | Buffer, name = 'x.jsonl'): string => {
  const file = path.join(folder(), name);
  fs.writeFileSync(file, content);
  return file;
};
const at = (file: string, seconds: number): void => fs.utimesSync(file, seconds, seconds);
const linesOf = (text: string): string[] => text.split('\n').slice(0, -1);

const compress = (content: string, checksum = false): Buffer =>
  zlib.zstdCompressSync(Buffer.from(content), { params: { [zlib.constants.ZSTD_c_checksumFlag]: checksum ? 1 : 0 } });

it('a line ends at a line feed and has the number readline gives it: every text of six characters that end lines, cut in two anywhere', async () => {
  const linesIn = new Map<string, number>(); // by readline
  for (const text of everyList(['a', '\n', '\r', '\u2028', '\u2029'], 6).map((signs) => signs.join(''))) {
    linesIn.set(text, (await Array.fromAsync(readline.createInterface({ input: Readable.from([text]), crlfDelay: Infinity }))).length);
  }
  for (const text of linesIn.keys()) {
    let start = 0;
    const wanted = JSON.stringify(text.split('\n').flatMap((content) => {
      const before = text.slice(0, start);
      start += content.length + 1;
      return before.length < text.length ? [[linesIn.get(before)! + 1, Buffer.byteLength(before), content.replace(/\r$/, '')]] : [];
    }));
    const bytes = Buffer.from(text);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const found: ArchiveLine[] = [];
      for await (const group of archiveLines(Readable.from([bytes.subarray(0, cut), bytes.subarray(cut)]))) found.push(...group);
      const got = JSON.stringify(found.map((l) => [l.line, l.offset, lineText(l)]));
      if (got !== wanted) expect({ text, cut, got }).toEqual({ text, cut, got: wanted });
    }
  }
});

const ARCHIVED = '/archive/p/x.jsonl';
/** The turns of a transcript, found another way: all messages first, then the turns they make. */
function turnsOf(text: string, undated: string): object[] {
  let next = 1;
  const messages = text.split('\n').flatMap((raw) => {
    const number = next;
    next += 1 + endsIn(raw.replace(/\r$/, ''));
    let entry;
    try { entry = JSON.parse(raw); } catch { return []; }
    const isQueued = entry?.type === 'attachment' && entry.attachment?.commandMode === 'prompt';
    if (!isQueued && (!['user', 'assistant'].includes(entry?.type) || !entry.message)) return [];
    const { role, content } = isQueued ? { role: 'user', content: entry.attachment.prompt } : entry.message;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content as Array<Record<string, any>>;
    const said = blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n');
    const tools = blocks.filter((b) => role === 'assistant' && b.type === 'tool_use');
    return said.trim() || tools.length > 0 ? [{ number, role, said, tools, entry, isQueued }] : [];
  });
  const starts = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  return starts.flatMap((from, n) => {
    const [question, ...rest] = messages.slice(from, starts[n + 1]);
    const answers = rest.filter((m) => m.said.trim());
    // One that came while the agent was at work counts without an answer too, and so does the one before it: the answer to both comes behind it.
    if (answers.length === 0 && !question.isQueued && !messages[starts[n + 1]]?.isQueued) return [];
    const [lineStart, lineEnd] = [question.number, (rest.at(-1) ?? question).number];
    const id = createHash('md5').update(`${ARCHIVED}:${lineStart}-${lineEnd}`).digest('hex');
    const tools = rest.flatMap(({ entry, tools: used }) => used.map(({ name, input }) => ({ name, input, timestamp: entry.timestamp ?? undated })));
    /** The last message that says it is right. */
    const latest = (field: string) => rest.map((m) => m.entry[field]).filter(Boolean).at(-1) ?? question.entry[field];
    const { isSidechain, parentUuid, thinkingMetadata: thinking } = question.entry;
    return [{
      id, project: 'p', archivePath: ARCHIVED, lineStart, lineEnd, userMessage: question.said, assistantMessage: answers.map((m) => m.said).join('\n\n'),
      timestamp: latest('timestamp') ?? undated, sessionId: latest('sessionId'), cwd: latest('cwd'), gitBranch: latest('gitBranch'),
      claudeVersion: latest('version'), isSidechain, parentUuid,
      thinkingLevel: thinking?.level, thinkingDisabled: thinking?.disabled, thinkingTriggers: thinking?.triggers && JSON.stringify(thinking.triggers),
      toolCalls: tools.length === 0 ? undefined
        : tools.map(({ name, input, timestamp }, i) => ({ id: `${id}:${i}`, exchangeId: id, toolName: name, toolInput: input, isError: false, timestamp })),
      assistantLines: answers.map((m, i) => ({ line: m.number, start: answers.slice(0, i).map((a) => `${a.said}\n\n`).join('').length })),
    }];
  });
}

/** Lines whose records say different things about where and when, or nothing. */
const anyRecord = fc.tuple(anyLine, fc.record({
  timestamp: fc.constantFrom(undefined, '2026-10-02T00:00:00.000Z', '2026-10-03T00:00:00.000Z'), sessionId: fc.constantFrom(undefined, 's-1', 's-2'),
  cwd: fc.constantFrom('/a', '/b'), gitBranch: fc.constant('main'), version: fc.constantFrom('2.1', '2.2'),
  isSidechain: fc.boolean(), parentUuid: fc.constantFrom(null, 'u-1'),
  thinkingMetadata: fc.constantFrom({ level: 'high', disabled: false, triggers: [] }, { level: 'none', disabled: true }),
}, { requiredKeys: [] })).map(([text, extra]) => {
  try { return `${JSON.stringify({ ...JSON.parse(text), ...extra })}${text.endsWith('\r\n') ? '\r' : ''}\n`; } catch { return text; }
});

const realOne = (name: string): string => fs.readFileSync(path.join(REPO, `test/fixtures/${name}-conversation.jsonl`), 'utf8');

describe('the turns of a transcript', () => {
  forAll('are the questions with an answer and those that came while the agent was at work, the same ones from whichever turn on it is read', [
    fc.array(anyRecord, { maxLength: 25 }), fc.nat(40),
  ], async (lines, cut) => {
    const text = lines.join('').slice(0, -cut || undefined); // the last line may still be written
    const file = write(text);
    at(file, 1_790_000_000);
    const starts: LinePosition[] = [];
    const read = await parseConversation(file, 'p', ARCHIVED, { turnStart: (position) => { starts.push(position); } });
    expect(read).toEqual(turnsOf(text, new Date(1_790_000_000_000).toISOString()));
    const packed = write(compress(text), 'x.jsonl.zst'); // is the same conversation, by either name
    at(packed, 1_790_000_000);
    for (const name of [packed, packed.slice(0, -'.zst'.length)]) expect(await parseConversation(name, 'p', ARCHIVED)).toEqual(read);
    for (const from of starts) {
      expect(await parseConversation(file, 'p', ARCHIVED, undefined, from)).toEqual(read.filter((turn) => turn.lineStart >= from.line));
    }
  }, { runs: 200, examples: ['short', 'medium', 'long'].map((name) => [[realOne(name)], 0]) });

  /** Where a marker can stand, and whether it counts there: only what the user wrote does. */
  const places: Record<string, [(text: string) => string, boolean]> = {
    'a question': [(text) => line('user', `please ${text} now`), true],
    'one block of a question': [(text) => line('user', [{ type: 'text', text: 'see' }, { type: 'text', text }]), true],
    'an answer': [(text) => line('assistant', text), false],
    'what a tool returned': [(text) => line('user', [{ type: 'tool_result', content: text }]), false],
    'what a tool was given': [(text) => line('assistant', [{ type: 'tool_use', name: 'Write', input: { text } }]), false],
    'another record': [(text) => `${JSON.stringify({ type: 'summary', summary: text })}\n`, false],
    'two blocks of a question': [(text) => line('user', [{ type: 'text', text: text.slice(0, 9) }, { type: 'text', text: text.slice(9) }]), false],
    'a line that is cut off': [(text) => line('user', text).slice(0, -5) + '\n', false],
    'a message that came while the agent was at work': [(text) => queued(`please ${text} now`), true],
    'a notice of a background task': [(text) => queued(text, 'task-notification'), false],
    'a question, with its letters escaped': [(text) => line('user', text).replace('INDEX', '\\u0049NDEX'), true],
  };
  const anyMarker = fc.record({ place: fc.constantFrom(...Object.keys(places)), marker: fc.constantFrom(...EXCLUSION_MARKERS), isWhole: fc.boolean() });
  forAll('are left out when a question holds a marker, and for nothing else', [
    fc.array(fc.oneof(anyLine, anyMarker), { minLength: 1, maxLength: 8 }),
  ], async (parts) => {
    const lines = parts.map((part) => (typeof part === 'string' ? part : places[part.place][0](part.marker.slice(part.isWhole ? 0 : 1))));
    const { excluded } = await parseGuarded(write(lines.join('')), 'p', ARCHIVED);
    expect(excluded).toBe(parts.some((part) => typeof part !== 'string' && part.isWhole && places[part.place][1]));
  }, { runs: 200 });
});

const skippable = (size: number, kind = 0): Buffer => {
  const frame = Buffer.alloc(8 + size, 7);
  frame.writeUInt32LE(0x184d2a50 + kind, 0);
  frame.writeUInt32LE(size, 4);
  return frame;
};
const TEXTS = ['', 'a line\n', '{"type":"user"}\n두 번째 줄\n', `${'x'.repeat(200_000)}\n`];
/** Frames as compressors write them, with the text in them; the last kind holds none. */
const anyFrame = fc.oneof(
  ...TEXTS.map((text) => fc.boolean().map((checksum) => ({ text, bytes: compress(text, checksum) }))),
  fc.tuple(fc.nat(300), fc.nat(15)).map(([size, kind]) => ({ text: null, bytes: skippable(size, kind) })),
);
const LAST = compress('the last frame\n'.repeat(500), true);
/** What may stand behind them, and the error when the file cannot be read for it. */
const anyEnd: fc.Arbitrary<{ bytes: Buffer; error?: RegExp }> = fc.oneof(
  fc.constant({ bytes: Buffer.alloc(0) }),
  fc.uint8Array({ minLength: 1, maxLength: 1100 }).map((bytes) => ({ bytes: Buffer.from([0x7b, ...bytes]) })),
  fc.constantFrom([0x28], [0x28, 0xb5], [0x28, 0xb5, 0x2f], [0x5a, 0x2a, 0x4d], [0x50]).map((bytes) => ({ bytes: Buffer.from(bytes), error: /incomplete/ })),
  fc.tuple(fc.constantFrom(LAST, skippable(40)), fc.nat())
    .map(([frame, n]) => ({ bytes: frame.subarray(0, 4 + (n % (frame.length - 4))), error: /incomplete/ })),
  fc.integer({ min: 8, max: LAST.length - 1 }).map((i) => ({ bytes: Buffer.from(LAST.map((byte, n) => (n === i ? byte ^ 0x55 : byte))), error: /./ })),
);

describe('a compressed file', () => {
  afterEach(() => { delete process.env.MEMORY_BANK_MAX_DECOMPRESSED_BYTES; });

  forAll('is read to its last frame, however many there are, when that is not more than allowed; what is broken is an error behind what the others hold', [
    fc.array(anyFrame, { maxLength: 5 }), anyEnd, fc.constantFrom(-1, 0, 1, 1e6),
  ], async (frames, end, more) => {
    const packed = write(Buffer.concat([...frames.map((f) => f.bytes), end.bytes]), 'x.jsonl.zst');
    const file = packed.slice(0, -'.zst'.length);
    const held = frames.filter((f) => f.text !== null);
    const text = held.map((f) => f.text).join('');
    const error = end.error ?? (held.length === 0 ? /incomplete/ : undefined);
    expect(archiveTrailingBytes(file)).toBe(error ? 0 : end.bytes.length);
    const allowed = Buffer.byteLength(text) + (error ? 1e6 : more);
    if (allowed > 0) process.env.MEMORY_BANK_MAX_DECOMPRESSED_BYTES = String(allowed);
    const isTooMuch = allowed > 0 && allowed < Buffer.byteLength(text);
    const last = linesOf(text).length;
    if (error || isTooMuch) {
      expect(() => readArchiveFile(file)).toThrow(error);
      expect(() => readResolvedArchiveFile(packed)).toThrow(error);
      await expect(readArchiveLineRange(file)).rejects.toThrow(error ?? /limit/);
      await expect(parseGuarded(file, 'p', file)).rejects.toThrow(); // and not: nothing excluded
    } else {
      expect([readArchiveFile(file), readResolvedArchiveFile(packed)]).toEqual([text, text]);
      const lines = linesOf(text).map((t, i) => ({ line: i + 1, text: t }));
      expect(await readArchiveLineRange(file)).toEqual({ lines, totalLines: last, stoppedEarly: false });
    }
    if (error && last > 0) {
      const { lines } = await readArchiveLineRange(file, { startLine: last, endLine: last });
      expect(lines).toEqual([{ line: last, text: linesOf(text).at(-1) }]);
    }
  }, { runs: 250 });

  const SETTINGS = ['', ' ', '-1', '0', '1', '268435456', '268435457', '1e9', '1e5', 'Infinity', '100abc', '9'.repeat(20)];
  forAll('may unpack to 256 MB or to a hundred times its size; a setting can only lower that', [
    fc.oneof(fc.constantFrom(...SETTINGS), fc.integer().map(String), fc.string()), fc.nat(2 ** 40),
  ], (value, packed) => {
    process.env.MEMORY_BANK_MAX_DECOMPRESSED_BYTES = value;
    const isSetting = Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 256 * 2 ** 20;
    expect(unpackedLimit(packed)).toBe(isSetting ? Number(value) : Math.max(256 * 2 ** 20, packed * 100));
  }, { runs: 1000 });
});

it.each([
  ['this Node', true], ['a Node without zstd', false],
])('of the two forms of a file the newer one is read, and one that can be read before one that cannot: %s', async (_, canUnpack) => {
  vi.resetModules();
  if (!canUnpack) vi.doMock('node:zlib', () => ({ ...zlib, zstdDecompressSync: undefined, createZstdDecompress: undefined }));
  const { resolveArchiveFile } = await import('../src/archive-io.js');
  vi.doUnmock('node:zlib');
  const times = [undefined, 100, 200, 200.0005];
  for (const plainAt of times) for (const packedAt of times) {
    const plain = path.join(folder(), 'x.jsonl');
    const packed = `${plain}.zst`;
    for (const [file, time] of [[plain, plainAt], [packed, packedAt]] as const) if (time) { fs.writeFileSync(file, ''); at(file, time); }
    const newer = plainAt === packedAt ? resolveArchiveFile(plain) : (packedAt ?? 0) > (plainAt ?? 0) ? packed : plain; // the same time: either
    const wanted = plainAt === undefined && packedAt === undefined ? null : plainAt && !canUnpack ? plain : newer;
    expect([resolveArchiveFile(plain), resolveArchiveFile(packed), archiveTrailingBytes(plain)], `${plainAt} ${packedAt}`).toEqual([wanted, wanted, 0]);
    if (wanted) continue;
    for (const read of [readArchiveLineRange, async (file: string) => readArchiveFile(file), (file: string) => parseGuarded(file, 'p', file)]) {
      await expect(read(plain)).rejects.toThrow(/ENOENT/);
    }
  }
});

describe('summaries', () => {
  const name = fc.array(fc.constantFrom('.jsonl', '.zst', '-summary', '-summary.txt', 'a', '프로젝트', ' ', '.'), { minLength: 1, maxLength: 4 });
  forAll('each conversation has one path for its summary, in its folder and with no other conversation; what is none has no path', [
    fc.array(fc.tuple(name, name), { minLength: 1, maxLength: 5 }),
  ], (paths) => {
    const conversations = [...new Set(paths.map(([dir, file]) => `/archive/${dir.join('')}/${file.join('')}.jsonl`))];
    const summaries = conversations.map(summaryPathFor);
    expect(new Set([...conversations, ...summaries]).size).toBe(2 * conversations.length);
    expect(conversations.map((file) => summaryPathFor(`${file}.zst`))).toEqual(summaries);
    expect(summaries.map((file) => path.dirname(file))).toEqual(conversations.map((file) => path.dirname(file)));
    for (const file of conversations) expect(() => summaryPathFor(`${file}x`)).toThrow();
  });

  const NAMES = ['x-summary.txt', 'x-summary.txt.zst', '-summary.txt', 'x-summary.jsonl', 'summary.txt', 'x.jsonl', 'x-summary.txt.bak'];
  forAll('all are removed in either form, and nothing else', [
    fc.subarray(['p', 'q', 'p/sub'].flatMap((dir) => NAMES.map((file) => path.join(dir, file)))), fc.func(fc.boolean()),
  ], (names, isFolder) => {
    const root = folder();
    fs.writeFileSync(path.join(root, 'loose-summary.txt'), '');
    fs.symlinkSync(path.join(root, 'nowhere'), path.join(root, 'gone'));
    for (const entry of names) {
      fs.mkdirSync(path.join(root, isFolder(entry) ? entry : path.dirname(entry)), { recursive: true });
      if (!isFolder(entry)) fs.writeFileSync(path.join(root, entry), entry);
    }
    const isSummary = (entry: string): boolean => !isFolder(entry) && /^[pq]\/[^/]*-summary\.txt(\.zst)?$/.test(entry);
    expect([root, root, path.join(root, 'nowhere')].map(removeAllSummaries)).toEqual([names.filter(isSummary).length, 0, 0]);
    for (const entry of names) expect(fs.existsSync(path.join(root, entry))).toBe(!isSummary(entry));
  });
});

describe('what is read of a file', () => {
  /** Longer than one read, so that places in the middle are remembered. */
  const longText = (n: number, seed: string): string =>
    Array.from({ length: n }, (_, i) => `${seed} ${i + 1} ${'x'.repeat(i % 7 === 0 ? 3000 : 200)}\n`).join('');
  const replace = (file: string, content: string | Buffer): void => { fs.writeFileSync(`${file}.tmp`, content); fs.renameSync(`${file}.tmp`, file); };
  const anyRange = fc.record({
    from: fc.integer({ min: 1, max: 7000 }), length: fc.nat(50), lookahead: fc.nat(3), maxChars: fc.constantFrom(Infinity, 1, 5000),
  });
  forAll('is the lines that are there now, whatever was read of it before', [
    fc.array(fc.oneof(anyRange, fc.constantFrom('it grows', 'it is written anew', 'other lines take the place of its own')), { minLength: 2, maxLength: 6 }),
  ], async (steps) => {
    let content = longText(5000, 'old');
    const file = write(content);
    at(file, 1_000_000);
    const read = async (from: number, to: number, lookahead: number, maxChars: number): Promise<void> => {
      const all = linesOf(content);
      const inRange = all.slice(from - 1, to + lookahead).map((text, i) => ({ line: from + i, text }));
      let chars = 0;
      const wanted = inRange.filter(({ text }) => (chars += text.length) - text.length < maxChars);
      const { lines, totalLines, stoppedEarly } = await readArchiveLineRange(file, { startLine: from, endLine: to, lookahead, maxChars });
      expect(lines).toEqual(wanted);
      if (wanted.length < inRange.length) expect(stoppedEarly).toBe(true);
      expect(totalLines).toBe(!stoppedEarly && all.length < to + lookahead ? all.length : null);
    };
    for (const [i, step] of steps.entries()) {
      if (typeof step !== 'string') {
        const { from, length, lookahead, maxChars } = step;
        await Promise.all([from, Math.max(1, from - 900)].map((first) => read(first, first + length, lookahead, maxChars)));
        continue;
      }
      if (step === 'it is written anew') replace(file, content = longText(4000 + i, `new${i}`));
      else if (step === 'it grows') fs.appendFileSync(file, 'more\n');
      else { // as long as it was, in the same file, and with the time it had at first
        fs.writeFileSync(file, content = linesOf(content).reverse().map((text) => `${text}\n`).join(''));
        at(file, 1_000_000);
      }
      if (step === 'it grows') content += 'more\n';
    }
  }, { runs: 40 });

  it.each(['x.jsonl', 'x.jsonl.zst'])('is of the file that was there when it began, though another one takes its place: %s', async (name) => {
    const contents = ['old', 'new'].map((seed) => [longText(3000, seed), longText(3000, `${seed} too`)]);
    const [old, other] = contents.map((parts) => (name.endsWith('.zst') ? Buffer.concat(parts.map((part) => compress(part))) : parts.join('')));
    const file = write(old, name);
    const read: Buffer[] = [];
    for await (const chunk of archiveChunks(file)) {
      if (read.length === 0) replace(file, other);
      read.push(chunk);
    }
    expect(Buffer.concat(read).toString()).toBe(contents[0].join(''));
  });
});

describe('a copy in the archive', () => {
  afterEach(() => { disk.step = disk.plain; });
  /** Longer than what is compared of a file at its beginning and at its end. */
  const messages = Array.from({ length: 250 }, (_, i) => line('user', `${i} ${'y'.repeat(200)}`));
  const long = `${JSON.stringify({ id: 'a', text: 'x'.repeat(5000) })}\n${messages.join('')}`;
  const less = long.slice(0, long.indexOf('\n', long.length - 30_000) + 1);
  const HELD = {
    'nothing': undefined, 'an empty file': '', 'less': less, 'half a line less': long.slice(0, -30), 'the same': long, 'more': long + line('user', 'more'),
    'another end': `${long.slice(0, -30)}${'z'.repeat(40)}\n`, 'an end that came earlier': `${less}{}\n`, 'another conversation': long.replace('"a"', '"b"'),
  };
  /** The archived file, plain or packed. */
  const put = (file: string, isPacked: boolean, content: string, { seconds = 1_000_000, mode = 0o600, cut = 0 } = {}): void => {
    const name = isPacked ? `${file}.zst` : file;
    fs.writeFileSync(name, isPacked ? compress(content, true).subarray(0, -cut || undefined) : content, { mode });
    at(name, seconds);
  };
  const conversation = (): string => path.join(folder(), 'x.jsonl');
  const filesNextTo = (file: string): string[] => fs.readdirSync(path.dirname(file)).map((name) => path.join(path.dirname(file), name));
  /** What readers find under each name. */
  const archivedNextTo = (file: string): string[] =>
    [...new Set(filesNextTo(file).filter((name) => /\.jsonl(\.zst)?$/.test(name)).map((name) => name.replace(/\.zst$/, '')))].map(readArchiveFile);

  const FORMS = ['plain', 'packed', 'packed, and less of it plain', 'plain, and less of it packed', 'packed and cut off'];
  const KINDS = ['as this version makes it', 'as an older one did', 'with a second name', 'on a disk that rounds times'];
  it.each(Object.entries(HELD))('of a conversation of which it has %s: what is there stays, what goes on is taken over, another one gets another name', async (_, text) => {
    for (const form of FORMS) for (const kind of KINDS) for (const later of [-100, 0, 100]) { // 0: at the very time of the source
      const [source, file] = [write(long), conversation()];
      at(source, 1_000_000.123456);
      const isBroken = text !== undefined && form.endsWith('cut off');
      const isPacked = !form.startsWith('plain');
      const mode = kind === KINDS[1] ? 0o644 : 0o600;
      const rounded: Step = (run, args, name) => run(...args.map((arg) => (name.includes('utimes') && typeof arg === 'number' ? Math.floor(arg) : arg)));
      if (kind === KINDS[3]) disk.step = rounded;
      if (text !== undefined) put(file, isPacked, text, { seconds: 1_000_000.123456 + later, mode, cut: isBroken ? 3 : 0 });
      if (text && form.includes(', and less')) put(file, !isPacked, text.slice(0, 5500), { seconds: 999_000, mode });
      if (kind === KINDS[2]) for (const name of filesNextTo(file)) fs.linkSync(name, `${name}.kept`);
      const before = filesNextTo(file).map((name) => [name, fs.readFileSync(name)] as const);
      const made = await archiveConversation(source, file);
      disk.step = disk.plain;
      const what = `${form}, ${kind}, ${later} s later`;
      const isCovered = !isBroken && text?.startsWith(long) === true;
      expect(made.copied, what).toBe(!isCovered);
      if (!isBroken) expect(made.file, what).toBe(isCovered || long.startsWith(text ?? '') ? file : file.replace('.jsonl', '.2.jsonl'));
      expect(readArchiveFile(made.file).startsWith(long), what).toBe(true);
      if (made.copied) expect(fs.statSync(made.file).mode & 0o777).toBe(0o600);
      const changed = before.filter(([name, bytes]) => !fs.readFileSync(name).equals(bytes));
      expect(changed.filter(([name, bytes]) => name !== made.file || !long.startsWith(bytes.toString())), what).toEqual([]);
      expect(await archiveConversation(source, file), what).toMatchObject({ file: made.file, copied: false });
    }
  });

  /** A write takes only half of what it is given; then the disk may be full. */
  const halfWrites = (isFull: boolean): Step => (run, args, name) => {
    if (name !== 'writeSync') return run(...args);
    const [fd, bytes, from, length, to] = args;
    const written = run(fd, bytes, from, Math.ceil(length / 2), to);
    if (isFull) throw new Error('ENOSPC');
    return written;
  };
  const renamedOver = (file: string, content: string): void => { fs.writeFileSync(`${file}.new`, content); fs.renameSync(`${file}.new`, file); };
  /** What can happen to the source and to the archived file, by programs that know of no lock but the last, before the step `next`. */
  const HAPPENINGS: Record<string, (source: string, file: string, next: string) => unknown> = {
    'the source grows': (source) => fs.appendFileSync(source, line('user', 'more')),
    'the source is cut': (source) => fs.truncateSync(source, 5500),
    'the source is another one': (source) => renamedOver(source, HELD['another conversation']),
    'the source goes': (source) => fs.rmSync(source),
    'an older version has archived it': (source, file) => renamedOver(file, fs.readFileSync(source, 'utf8')),
    'an older version archives what it was before': (_, file) => renamedOver(file, less.slice(0, 5500)),
    'an older version archives more, and the source goes': (source, file, next) => {
      if (next === 'renameSync') return; // nothing but a lock could close the gap between the last look and this
      renamedOver(file, HELD.more);
      fs.rmSync(source);
    },
    'it is compressed': (_, file) => { if (fs.existsSync(file)) { put(file, true, fs.readFileSync(file, 'utf8')); fs.rmSync(file); } },
    'writes take half': () => { disk.step = halfWrites(false); },
    'the disk is full': () => { disk.step = halfWrites(true); },
    'another run archives it': (source, file) => archiveConversation(source, file).catch(() => {}),
  };
  it.each(Object.entries(HAPPENINGS))('has all it had and nothing else than its source, whatever happens between any two steps, and is what it says: %s', async (_, happens) => {
    for (const isPacked of [false, true]) for (let step = 1, isOver = false; !isOver; step++) {
      const [source, file] = [write(long), conversation()];
      put(file, isPacked, less);
      const first = archivedIdentity(file);
      const moments = [long, HELD.more];
      let kept = [less];
      let steps = 0;
      let other: unknown;
      disk.step = (run, args, name) => {
        if (++steps === step) {
          disk.step = disk.plain;
          other = happens(source, file, name);
          if (fs.existsSync(source)) moments.push(fs.readFileSync(source, 'utf8'));
          kept = archivedNextTo(file);
        }
        return run(...args);
      };
      const made = await archiveConversation(source, file).catch((error: Error) => error);
      await other;
      disk.step = disk.plain;
      isOver = steps < step;
      const where = `step ${step}${isPacked ? ', packed' : ''}`;
      const texts = archivedNextTo(file);
      expect(filesNextTo(file).filter((name) => !/\.jsonl(\.zst)?$/.test(name)), where).toEqual([]);
      expect(kept.filter((text) => !texts.some((now) => now.startsWith(text))), where).toEqual([]);
      expect(texts.filter((text) => !moments.some((moment) => moment.startsWith(text))), where).toEqual([]);
      if (made instanceof Error) expect(made.message, where).toMatch(/ENOENT|ENOSPC/);
      else if (made.archived === archivedIdentity(made.file)) {
        expect(moments.some((moment) => readArchiveFile(made.file).startsWith(moment)), where).toBe(true);
        const [then, now] = [first, made.archived].map((identity) => identity.split(':')[1]);
        expect(made.before !== first || then === now, where).toBe(true); // the same inode: it was only appended to
      }
      if (!fs.existsSync(source)) continue;
      const again = await archiveConversation(source, file);
      expect(readArchiveFile(again.file).startsWith(fs.readFileSync(source, 'utf8')), where).toBe(true);
    }
  });
});

describe('what the index says of a conversation', () => {
  const CHANGES: Record<string, (file: string) => void> = {
    'grown': (file) => fs.appendFileSync(file, line('user', 'more')), 'gone': (file) => fs.rmSync(file), 'packed': (file) => fs.renameSync(file, `${file}.zst`),
    'another one': (file) => { fs.rmSync(file); fs.writeFileSync(file, turn('of another', 'conversation')); },
    'edited in the middle': (file) => { const fd = fs.openSync(file, 'r+'); fs.writeSync(fd, 'X', 100); fs.futimesSync(fd, 1, 1); fs.closeSync(fd); },
  };
  it.each(Object.entries(CHANGES))('is of the file that was read, and of none that is %s since: it is not written down, and no place in it counts', async (_, changes) => {
    const db = emptyDb();
    ensureArchiveProgressTable(db);
    const file = write(turn('one', 'answer') + turn('two', 'answer'), `${SESSION}.jsonl`);
    const archived = archivedIdentity(file);
    const { exchanges: turns, from, lastTurn } = await parseForIndex(db, file, 'p');
    await indexExchanges(db, turns, { vectorsLater: true });
    const read = { file, source: 'now', archived, from, turns, lastTurn };
    expect([recordIndexed(db, read), placeToBegin(db, file, archived)]).toEqual([true, lastTurn]);
    db.exec('UPDATE archive_progress SET version = version - 1'); // it is of another version of the parser
    expect([placeToBegin(db, file, archived), recordIndexed(db, read)]).toEqual([FILE_START, true]);
    changes(file);
    expect([recordIndexed(db, read), placeToBegin(db, file, archivedIdentity(file))]).toEqual([false, FILE_START]);
  });

  it('is true at any time while two runs read it and turns are deleted, wherever one of them stops', async () => {
    const file = path.join(folder(), `${SESSION}.jsonl`);
    const store = async (db: Database.Database, source: string, before: string): Promise<boolean> => {
      const { exchanges: turns, from, lastTurn } = await parseForIndex(db, file, 'p', { before });
      await indexExchanges(db, turns, { vectorsLater: true });
      return recordIndexed(db, { file, source, archived: archivedIdentity(file), from, turns, lastTurn });
    };
    const lines = [turn('one', 'answer'), turn('two', 'answer'), line('assistant', 'more of it')];
    const start = emptyDb();
    ensureArchiveProgressTable(start);
    fs.writeFileSync(file, lines.slice(0, 2).join(''));
    const known = [archivedIdentity(file)]; // what the file was, and is
    expect(await store(start, 'before', known[0])).toBe(true);
    fs.appendFileSync(file, lines.slice(2).join(''));
    known.push(archivedIdentity(file));
    const turns: Record<string, number[][]> = { before: [[1, 2], [3, 4]], now: [[1, 2], [3, 5]] };
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const deleted = (pid: number, where: string) => ({ pid, run: () => { sharedDb().prepare(`DELETE FROM exchanges WHERE ${where}`).run(); } });
    const run = (pid: number) => ({ pid, run: () => store(sharedDb(), 'now', known[0]) });
    const check = (view: { db: <T>(use: (db: Database.Database) => T) => T }): void => view.db((db) => {
      const rows = db.prepare('SELECT line_start, line_end FROM exchanges ORDER BY line_start, line_end').raw().all() as number[][];
      expect(new Set(rows.map(([begin]) => begin)).size, 'one row for a turn').toBe(rows.length);
      const has = ([begin, end]: number[]): boolean => rows.some(([from, to]) => from === begin && to >= end);
      const record = db.prepare('SELECT source FROM archive_progress WHERE source IS NOT NULL').pluck().get() as string | undefined;
      if (record) expect(turns[record].every(has), record).toBe(true);
      for (const { line: begin } of known.map((before) => placeToBegin(db, file, before))) {
        expect(turns.now.filter(([from]) => from < begin).every(has), `before line ${begin}`).toBe(true);
      }
    });
    // All three at once are 6,842 states and take a quarter of a minute: PROPERTY_RUNS=2.
    const deletions = ['line_start = 1', 'line_start = 3', 'true'].map((where) => deleted(3, where));
    const inPairs = [[run(1), run(2)], ...deletions.map((deletion) => [run(1), deletion])];
    for (const processes of process.env.PROPERTY_RUNS ? deletions.map((deletion) => [run(1), run(2), deletion]) : inPairs) {
      const { states } = await explore({ processes, db: start.serialize(), check });
      expect(states).toBeGreaterThan(10);
    }
  }, 600_000);
});
