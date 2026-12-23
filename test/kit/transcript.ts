/** Transcripts of Claude Code: lines a test writes, and arbitraries for everything such a file can hold. */
import * as fc from 'fast-check';

export const SESSION = '11111111-2222-3333-4444-555555555555';
export type Role = 'user' | 'assistant';
type Content = string | Array<Record<string, unknown>>;

/** One message as a line of the file. */
export const line = (role: Role, content: Content, extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ type: role, sessionId: SESSION, timestamp: '2026-10-01T00:00:00.000Z', message: { role, content }, ...extra })}\n`;
/** A message that was sent while the agent was at work, as Claude Code writes it down. Of another `mode` than this it is a notice that nobody said. */
export const queued = (prompt: Content, mode = 'prompt', extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ type: 'attachment', sessionId: SESSION, timestamp: '2026-10-01T00:00:00.000Z', attachment: { type: 'queued_command', prompt, commandMode: mode }, ...extra })}\n`;
/** How many line ends the readline of this Node sees in the text of a line: U+2028 and U+2029 are some since Node 24. */
export const endsIn = (text: string): number => text.match(Number.parseInt(process.versions.node) < 24 ? /\r/g : /[\r\u2028\u2029]/g)?.length ?? 0;
/** A question and its answers. */
export const turn = (question: Content, ...answers: Content[]): string => line('user', question) + answers.map((a) => line('assistant', a)).join('');

const words = ['배포', '설정을', '바꿨습니다', '검색', 'index', 'passage-search', 'timeout=30', 'SQLITE_BUSY', 'the', 'of', '漢字', 'かな', '😀', 'é', 'x'];
/** Characters that end a line for some readers and not for others, and others that text code trips over. */
const awkward = ['\n', '\r', '\r\n', '\u2028', '\u2029', '\u0085', '\0', '\t', ' ', '\uFEFF', '```', '<summary>', '"', '\\', '%', '_', "'"];
/** Text as people and models write it, with everything awkward in it. */
export const anyText: fc.Arbitrary<string> = fc.oneof(
  { weight: 5, arbitrary: fc.array(fc.oneof({ weight: 4, arbitrary: fc.constantFrom(...words) }, { weight: 1, arbitrary: fc.constantFrom(...awkward) }), { minLength: 1, maxLength: 40 }).map((w) => w.join(' ')) },
  { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 40 }) },
  { weight: 1, arbitrary: fc.tuple(fc.constantFrom(...words), fc.integer({ min: 1, max: 400 })).map(([w, n]) => `${w} `.repeat(n)) },
);

const block = fc.oneof(
  anyText.map((text) => ({ type: 'text', text })),
  fc.record({ type: fc.constant('tool_use'), name: fc.constantFrom('Bash', 'Read', 'Edit'), input: fc.dictionary(fc.constantFrom('command', 'file_path'), anyText) }),
  anyText.map((content) => ({ type: 'tool_result', content })),
  anyText.map((thinking) => ({ type: 'thinking', thinking })),
);
const content = fc.oneof(anyText, fc.array(block, { maxLength: 4 }));
/** What a transcript holds besides messages: other kinds of records, broken and empty lines. */
const other = fc.constantFrom('\n', '{"type":"summary","summary":"s"}\n', '{"type":"user"}\n', '{"type":"assistant","message":null}\n', '{"type":"attachment"}\n', '{broken\n', 'null\n', '[]\n');
export const anyLine: fc.Arbitrary<string> = fc.oneof(
  { weight: 4, arbitrary: content.map((c) => line('user', c)) },
  { weight: 6, arbitrary: content.map((c) => line('assistant', c)) },
  { weight: 2, arbitrary: fc.tuple(content, fc.constantFrom('prompt', 'prompt', 'prompt', 'task-notification')).map(([c, mode]) => queued(c, mode)) },
  { weight: 2, arbitrary: other },
  { weight: 1, arbitrary: content.map((c) => line('assistant', c).replace('\n', '\r\n')) },
);
/** The lines of a transcript, the last one possibly still being written. */
export const anyTranscript: fc.Arbitrary<string[]> = fc.tuple(fc.array(anyLine, { maxLength: 25 }), fc.option(fc.integer({ min: 1, max: 30 }), { nil: 0 }))
  .map(([lines, cut]) => (cut && lines.length > 0 ? [...lines.slice(0, -1), lines.at(-1)!.slice(0, -cut)] : lines));
