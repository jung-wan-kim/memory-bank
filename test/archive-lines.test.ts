import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { archiveLines, FILE_START, lineText, type ArchiveLine } from '../src/archive-lines.js';
import { mayCarryExclusionMarker, EXCLUSION_MARKERS, hasExclusionMarker } from '../src/conversation-guard.js';
import { cloneFile } from '../src/file-clone.js';
import { parseConversation } from '../src/parser.js';
import { readConversationRange } from '../src/show.js';

/** The bytes in pieces of `size`, the way a stream hands them over. */
const pieces = (bytes: Buffer, size: number): Readable =>
  Readable.from(Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size)));

async function linesOf(bytes: Buffer, size: number, from = FILE_START): Promise<ArchiveLine[]> {
  const out: ArchiveLine[] = [];
  for await (const lines of archiveLines(pieces(bytes, size), from)) out.push(...lines);
  return out;
}

async function readlineLines(bytes: Buffer): Promise<string[]> {
  const out: string[] = [];
  for await (const line of readline.createInterface({ input: Readable.from([bytes]), crlfDelay: Infinity })) out.push(line);
  return out;
}

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-lines-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('archiveLines', () => {
  const samples: Record<string, string> = {
    plain: 'a\nbb\n\nccc\n',
    'no line end at the end': 'a\nbb',
    'Korean text': '{"가":"나다"}\n{"라":"마바사"}\n',
    CRLF: 'a\r\nbb\r\n\r\nccc\r\n',
    'line separators inside a line': 'a\n{"t":"x\u2028y\u2029z"}\nb\n',
    'a lone carriage return inside a line': 'a\nx\ry\nb\n',
    'all of them': 'a\r\nx\ry\u2028z\r\n\u2029\nend',
    empty: '',
  };

  it.each(Object.entries(samples))('ends a line at a line feed only, whatever pieces the bytes come in: %s', async (_name, text) => {
    const bytes = Buffer.from(text);
    const expected = text.split('\n').map((line) => line.replace(/\r$/, ''));
    if (expected.at(-1) === '') expected.pop();
    for (const size of [1, 2, 3, 5, 1000]) {
      const lines = await linesOf(bytes, size);
      expect(lines.map(lineText)).toEqual(expected);
      for (const { offset, bytes: content } of lines) expect(bytes.subarray(offset, offset + content.length)).toEqual(content);
    }
  });

  it.each(Object.entries(samples))('numbers the lines as readline does: %s', async (_name, text) => {
    const numbered = await readlineLines(Buffer.from(text));
    for (const size of [1, 2, 3, 5, 1000]) {
      const lines = await linesOf(Buffer.from(text), size);
      // Each line begins where readline has its first piece, and takes up as many numbers as readline has pieces.
      for (const line of lines) {
        const pieceTexts = lineText(line).split(/[\u2028\u2029\r]/);
        expect(line.lastLine - line.line + 1).toBe(pieceTexts.length);
        expect(numbered.slice(line.line - 1, line.lastLine)).toEqual(pieceTexts);
      }
      expect(lines.at(-1)?.lastLine ?? 0).toBe(numbered.length);
    }
  });

  it('goes on from a place in the middle of a file with the same numbers and offsets', async () => {
    const bytes = Buffer.from(samples['all of them'] + '\nmore\nlines');
    const all = await linesOf(bytes, 4);
    for (const [i, { line, offset }] of all.entries()) {
      expect(await linesOf(bytes.subarray(offset), 4, { line, offset })).toEqual(all.slice(i));
    }
  });
});

describe('a message that holds a line separator', () => {
  const record = (role: 'user' | 'assistant', text: string) => JSON.stringify({ type: role, timestamp: '2026-10-01T00:00:00.000Z', message: { role, content: text } });

  it('is parsed and shown, and what follows keeps its line number', async () => {
    const file = path.join(dir, 'c.jsonl');
    fs.writeFileSync(file, [record('user', 'first'), record('assistant', 'one\u2028two'), record('user', 'second'), record('assistant', 'last')].join('\n') + '\n');

    const [first, second] = await parseConversation(file, 'p', file);
    expect(first).toMatchObject({ assistantMessage: 'one\u2028two', lineStart: 1, lineEnd: 2 });
    // readline had cut the answer in two, so it counted one line more: the number of the next turn is kept.
    expect(second).toMatchObject({ userMessage: 'second', lineStart: 4, lineEnd: 5 });

    const shown = await readConversationRange(file, { startLine: 2, endLine: 2, locale: 'en-US' });
    expect(shown).toContain('one');
    expect(shown).toContain('two');
    expect(await readConversationRange(file, { startLine: 4, endLine: 5, locale: 'en-US' })).toContain('second');
  });
});

describe('mayCarryExclusionMarker', () => {
  const write = (text: string, name = 'c.jsonl') => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, name.endsWith('.gz') ? gzipSync(text) : text);
    return file;
  };

  it('is true for every marker as a transcript holds it, and false for a file without one', async () => {
    for (const marker of EXCLUSION_MARKERS) {
      expect(hasExclusionMarker(marker)).toBe(true);
      expect(await mayCarryExclusionMarker(write(JSON.stringify({ text: `before ${marker} after` })))).toBe(true);
      // A writer that escapes everything it may escape.
      const escaped = JSON.stringify({ text: marker }).replace(/[<>/']/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
      expect(await mayCarryExclusionMarker(write(escaped))).toBe(true);
    }
    expect(await mayCarryExclusionMarker(write(JSON.stringify({ text: 'an ordinary conversation about an index' })))).toBe(false);
    expect(await mayCarryExclusionMarker(write(''))).toBe(false);
  });

  it('finds a marker that lies across two blocks of the file', async () => {
    const marker = EXCLUSION_MARKERS[0];
    const block = 1024 * 1024;
    for (const at of [block - 1, block - 20, block - marker.length + 1]) {
      expect(await mayCarryExclusionMarker(write('x'.repeat(at) + marker + 'y'.repeat(100)))).toBe(true);
    }
  });

  it('rejects for a file that is not there', async () => {
    await expect(mayCarryExclusionMarker(path.join(dir, 'missing.jsonl'))).rejects.toThrow();
  });
});

describe('cloneFile', () => {
  it.each([['small', 1000], ['large enough to be cloned', 9 * 1024 * 1024]])('makes a copy of its own: %s', (_name, size) => {
    const from = path.join(dir, 'from file');
    const to = path.join(dir, '-to $(file)');
    fs.writeFileSync(from, Buffer.alloc(size, 'ab'));
    cloneFile(from, to);
    expect(fs.readFileSync(to).equals(fs.readFileSync(from))).toBe(true);

    fs.appendFileSync(from, 'more');
    expect(fs.statSync(to).size).toBe(size);
  });

  it('says why when there is nothing to copy', () => {
    expect(() => cloneFile(path.join(dir, 'missing'), path.join(dir, 'to'))).toThrow(/ENOENT/);
    expect(fs.existsSync(path.join(dir, 'to'))).toBe(false);
  });
});
