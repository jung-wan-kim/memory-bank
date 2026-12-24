import { Marked } from 'marked';
import { readArchiveLineRange } from './archive-io.js';
import { asMessage } from './parser.js';
import { head } from './text.js';

/** Conversations as Markdown (the `read` tool, `memory-bank show`) and as an HTML page. */

type Texts<Names extends string> = Partial<Record<Names, string>>;
interface Block extends Texts<'type' | 'text' | 'id' | 'name' | 'tool_use_id'> {
  input?: unknown;
  content?: unknown;
}
/** A line of a transcript that is a message with something in it. */
interface Message extends Texts<'uuid' | 'timestamp' | 'sessionId' | 'gitBranch' | 'cwd' | 'version'> {
  line: number;
  type: 'user' | 'assistant';
  isSidechain?: boolean;
  blocks: Block[];
  usage?: Record<string, number | null>;
}

type Lines = ReadonlyArray<{ line: number; text: string }>;

function messagesOf(lines: Lines): Message[] {
  return lines.flatMap(({ line, text }): Message[] => {
    let entry;
    try { entry = asMessage(JSON.parse(text)); } catch { return []; }
    if (entry?.type !== 'user' && entry?.type !== 'assistant') return [];
    const content = entry.message?.content || [];
    const blocks: Block[] = typeof content === 'string' ? [{ type: 'text', text: content }] : [...content].filter(Boolean);
    const usage = entry.type === 'assistant' ? entry.message?.usage : undefined;
    return blocks.length > 0 || usage ? [{ ...entry, line, blocks, usage }] : [];
  });
}

/** What a tool was given or came back with: on one line, or in a block of its own (`json`, or '' for plain text). */
interface Value {
  text: string;
  block?: string;
}
/** A text of more characters than this is a block even without a line break. */
const ONE_LINE_CHARS = 100;

interface Format {
  /** Longest tool input or result shown before it is clipped. */
  blockChars: number;
  /** Around the messages of a sub-agent. */
  side: readonly [string, string];
  message(message: Message, role: string, id: string, time: string, body: string): string;
  text(text: string, type: Message['type']): string;
  call(name: string, inputs: Array<[string, Value]>, result?: Value): string;
  usage(text: string): string;
}

interface Tools {
  calls: ReadonlySet<string | undefined>;
  results: ReadonlyMap<string | undefined, unknown>;
}
function toolsOf(messages: readonly Message[]): Tools {
  const blocks = messages.flatMap((message) => message.blocks);
  return {
    calls: new Set(blocks.filter(({ type, id }) => type === 'tool_use' && id).map(({ id }) => id)),
    results: new Map(blocks.filter(({ type }) => type === 'tool_result').map((block) => [block.tool_use_id, block.content])),
  };
}

function usageText(usage: NonNullable<Message['usage']>, locale?: string): string {
  const counts = [
    ['in', usage.input_tokens ?? 0], ['cache read', usage.cache_read_input_tokens], ['cache create', usage.cache_creation_input_tokens],
    ['out', usage.output_tokens ?? 0],
  ] as const;
  return counts.filter(([name, n]) => n || name === 'in' || name === 'out').map(([name, n]) => `${name}: ${n!.toLocaleString(locale)}`).join(' | ');
}

/**
 * One message, with the result of each tool under its call. `own` is false for a line that only carries results: they
 * are shown under their calls, and a result whose call is not among the lines that were read gets a note that says so.
 */
function render(message: Message, { calls, results }: Tools, format: Format, locale?: string): { text: string; own: boolean } {
  const { type, blocks, usage, line, isSidechain, timestamp } = message;
  const loose = blocks.filter((block) => block.type === 'tool_result' && !calls.has(block.tool_use_id));
  const notes = loose.map(() => `…[line ${line}: the result of a tool call that is not in these lines]\n\n`).join('');
  if (type === 'user' && blocks.every((block) => block.type === 'tool_result')) return { text: notes, own: false };

  const clip = (text: string): string => {
    if (text.length <= format.blockChars) return text;
    const cut = head(text, format.blockChars);
    return `${cut}\n…[+${text.length - cut.length} chars not shown — read again with full: true]`;
  };
  const valueOf = (value: unknown, longest: number): Value => {
    if (typeof value !== 'string') return { text: clip(JSON.stringify(value, null, 2)), block: 'json' };
    return { text: clip(value), block: value.includes('\n') || value.length > longest ? '' : undefined };
  };
  let body = '';
  for (const block of blocks) {
    if (block.type === 'text' && block.text) body += format.text(block.text, type);
    if (block.type !== 'tool_use' || type === 'user') continue;
    const inputs = Object.entries(block.input && typeof block.input === 'object' ? block.input : {});
    const result = block.id ? results.get(block.id) : undefined;
    body += format.call(block.name ?? '', inputs.map(([key, value]) => [key, valueOf(value, Infinity)]),
      result === undefined ? undefined : valueOf(result, ONE_LINE_CHARS));
  }
  if (usage) body += format.usage(usageText(usage, locale));
  const role = { user: isSidechain ? 'Agent' : 'User', assistant: isSidechain ? 'Subagent' : 'Agent' }[type];
  const time = timestamp ? new Date(timestamp).toLocaleString(locale) : '';
  return { text: format.message(message, role, message.uuid || `msg-${line}`, time, body) + notes, own: true };
}

const fenced = ({ text, block }: Value): string => (block === undefined ? text : `\`\`\`${block}\n${text}\n\`\`\``);

const MARKDOWN: Format = {
  blockChars: Infinity,
  side: ['\n---\n**🔀 SIDECHAIN START**\n---\n\n', '\n---\n**🔀 SIDECHAIN END**\n---\n\n'],
  message: (_, role, id, time, body) => `### **${role}** ${time && `(${time}) `}{#${id}}\n\n${body}`,
  text: (text) => `${text}\n\n`,
  call(name, inputs, result) {
    const given = inputs.map(([key, value]) => `- **${key}:**${value.block === undefined ? ' ' : '\n'}${fenced(value)}\n`).join('');
    return `**Tool Use:** \`${name}\`\n\n${given && `${given}\n`}${result ? `**Result:**\n${fenced(result)}\n\n` : ''}`;
  },
  usage: (text) => `_${text}_\n\n`,
};

/** Name and value of what the first message says about the conversation. */
const metadataOf = ({ sessionId, gitBranch, cwd, version }: Message): Array<[string, string]> =>
  Object.entries({ 'Session ID': sessionId, 'Git Branch': gitBranch, 'Working Directory': cwd, 'Claude Code Version': version })
    .filter((entry): entry is [string, string] => Boolean(entry[1]));

const markdownHeader = (first: Message): string =>
  `# Conversation\n\n## Metadata\n\n${metadataOf(first).map(([name, value]) => `**${name}:** ${value}\n\n`).join('')}---\n\n## Messages\n\n`;

/** A whole transcript, one message after the other. */
function renderAll(messages: readonly Message[], format: Format, locale?: string): string {
  const tools = toolsOf(messages);
  let output = '';
  let side = false;
  for (const message of messages) {
    const { text } = render(message, tools, format, locale);
    if (!text) continue;
    if (Boolean(message.isSidechain) !== side) {
      output += format.side[Number(side)];
      side = !side;
    }
    output += text;
  }
  return output + (side ? format.side[1] : '');
}

const linesOf = (jsonl: string): Lines => jsonl.split('\n').map((text, i) => ({ line: i + 1, text }));

export function formatConversationAsMarkdown(jsonl: string): string {
  const messages = messagesOf(linesOf(jsonl));
  return messages.length > 0 ? markdownHeader(messages[0]) + renderAll(messages, MARKDOWN) : '';
}

/** Most characters one `read` call returns (the line that says how to go on comes on top). */
export const READ_MAX_OUTPUT_CHARS = 40_000;
/** Longest tool input or result `read` shows before clipping it. */
export const READ_MAX_BLOCK_CHARS = 2_000;
/** Characters of the file one `read` call holds in memory (lines can be far larger than what is shown of them). */
const READ_MAX_RAW_CHARS = 8_000_000;
/** Lines read past endLine only to find the results of tool calls at the end of the range. */
const TOOL_RESULT_LOOKAHEAD_LINES = 8;

export interface ConversationRangeOptions {
  /** First and last line, from 1, both included: the line numbers search results report. */
  startLine?: number;
  endLine?: number;
  /** Characters to skip of the first message, counted in its Markdown under the same `full`. */
  startChar?: number;
  /** Show tool inputs and results whole. */
  full?: boolean;
  maxChars?: number;
  /** Of the reading session, for dates and numbers; undefined: that of this process. */
  locale?: string;
}

/**
 * The `read` tool: a line range of a conversation as Markdown, read as a stream so the cost follows the range and not
 * the file. What does not fit in one answer ends with a line that names every value of the next call: where the answer
 * stopped between two messages a startLine, inside a message longer than an answer a startChar as well. Following
 * these lines reads any range to its end. A range outside the file is an error, never an empty answer.
 */
export async function readConversationRange(filePath: string, opts: ConversationRangeOptions = {}): Promise<string> {
  const { startLine, endLine, startChar = 0, full, maxChars = READ_MAX_OUTPUT_CHARS, locale } = opts;
  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    throw new Error(`Invalid line range: startLine ${startLine} is after endLine ${endLine}`);
  }
  const firstLine = startLine ?? 1;
  const inRange = (line: number): boolean => endLine === undefined || line <= endLine;
  const range = await readArchiveLineRange(filePath, { startLine, endLine, lookahead: TOOL_RESULT_LOOKAHEAD_LINES, maxChars: READ_MAX_RAW_CHARS });
  const lastLine = range.lines.filter(({ line }) => inRange(line)).at(-1)?.line;
  if (lastLine === undefined) {
    throw new Error(`Line range ${firstLine}-${endLine ?? 'end'} is outside the file: it has ${range.totalLines} lines`);
  }
  const messages = messagesOf(range.lines);
  const shown = messages.filter(({ line }) => inRange(line));
  if (shown.length === 0) return `_No user or assistant messages in lines ${firstLine}-${lastLine}._\n`;

  const tools = toolsOf(messages);
  const format = { ...MARKDOWN, blockChars: full ? Infinity : READ_MAX_BLOCK_CHARS };
  let output = markdownHeader(shown[0]);
  let side = false;
  let empty = true;
  let skip = startChar;
  /** Where the next call goes on: with `char` inside the message of that line. */
  let next: { line: number; char: number } | undefined;
  for (const message of shown) {
    const { text, own } = render(message, tools, format, locale);
    if (!text) continue;
    const from = own ? wholePair(text, skip) : 0;
    if (own && skip >= text.length) {
      throw new Error(`startChar ${skip} is past the end of the message at line ${message.line}: it has ${text.length} characters`
        + (full ? '' : ' (tool inputs/results clipped — an offset from a full: true answer needs full: true)'));
    }
    if (own) skip = 0;
    const turns = Boolean(message.isSidechain) !== side;
    const lead = (turns ? format.side[Number(side)] : '')
      + (from > 0 ? `…[message at line ${message.line} continues from character ${from} of ${text.length}]\n\n` : '');
    const room = maxChars - output.length - lead.length;
    let to = text.length;
    if (to - from > room) {
      next = { line: message.line, char: 0 };
      if (!empty) break;
      // Read from this line on, more of the file fits in, and with it the results of its tools: as the next call has it.
      if (range.stoppedEarly && message.line > firstLine) return readConversationRange(filePath, { ...opts, startLine: message.line });
      // This message alone is longer than an answer: at least one character of it is shown, so every call moves on. A note is not cut.
      if (own) to = wholePair(text, from + Math.max(1, room));
      if (to === from) to = from + 2;
      next = to < text.length ? { line: message.line, char: to } : undefined;
    }
    output += lead + text.slice(from, to);
    if (turns) side = !side;
    empty = false;
    if (next) {
      output += `\n\n…[message clipped: characters ${from}-${to - 1} of ${text.length} shown]\n\n`;
      break;
    }
  }
  if (skip > 0) throw new Error(`startChar ${skip} was given, but lines ${firstLine}-${lastLine} show no message of their own to apply it to`);
  if (side) output += format.side[1];

  /** Whether the range has a line after this one; a call that was stopped by its own limits has to look again. */
  const follows = async (line: number): Promise<boolean> => {
    if (!inRange(line + 1)) return false;
    if (range.totalLines !== null) return line < range.totalLines;
    if (line < range.lines[range.lines.length - 1].line) return true;
    // A file that cannot be read any more counts as "yes": the call that asks for the line is the one that says so.
    return readArchiveLineRange(filePath, { startLine: line + 1, endLine: line + 1, maxChars: 1 }).then(({ lines }) => lines.length > 0, () => true);
  };
  const tooMuchText = !next && range.stoppedEarly && await follows(lastLine);
  if (tooMuchText) next = { line: lastLine + 1, char: 0 };
  if (!next) return output;

  const total = range.totalLines === null || tooMuchText ? '' : ` of ${range.totalLines}`;
  let progress = `lines ${firstLine}-${next.char > 0 ? next.line : next.line - 1}${total} shown`;
  if (tooMuchText) progress += ' (the limit is on the file text one call reads, not on this output)';
  if (next.char > 0) {
    progress += `, the message at line ${next.line} up to character ${next.char}. Without startChar the message starts over from its first character`
      + (await follows(next.line) ? ` — to skip the rest of it instead, start at line ${next.line + 1}` : ' (nothing follows it in the requested range)');
  }
  const given = Object.entries({ startLine: next.line, startChar: next.char || undefined, endLine, full: full || undefined });
  const values = given.filter(([, value]) => value !== undefined).map(([name, value]) => `${name}=${value}`).join(', ');
  return `${output}\n---\n_Output truncated at the ${tooMuchText ? READ_MAX_RAW_CHARS : maxChars}-char limit: ${progress}. Continue with ${values}._\n`;
}

/** The offset, or the one before it when it is between the halves of a surrogate pair. */
const wholePair = (text: string, at: number): number =>
  (/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(Math.max(0, at - 1), at + 1)) ? at - 1 : at);

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ENTITIES[char]);

/** Link targets an exported conversation may carry; anything else (javascript:, data:, file:) is dropped. */
const SAFE_LINK = /^(?:https?:|mailto:|#)/i;

/**
 * The text of a conversation is whatever a model, a tool or a pasted page said. So raw HTML in it is written out as
 * text, a link keeps only a safe target, and an image is shown as its source: opening an export must not call out.
 */
const conversationMarkdown = new Marked({
  renderer: {
    html: ({ text }) => escapeHtml(text),
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens);
      return SAFE_LINK.test(href.trim()) ? `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${label}</a>` : label;
    },
    image: ({ href, text }) => escapeHtml(`![${text}](${href})`),
  },
});

/** Headings, bold, italics, code, fences, lists, quotes and links: a text with two of them is taken for Markdown. */
const MARKDOWN_SIGNS = [/^#{1,6}\s/m, /\*\*[^*]+\*\*/, /\*[^*]+\*/, /`[^`]+`/, /```/, /^\s*[-*+]\s/m, /^\s*\d+\.\s/m, /^\s*>\s/m, /\[.+\]\(.+\)/];

const htmlValue = ({ text, block }: Value): string => (block === undefined ? escapeHtml(text) : `<pre>${escapeHtml(text)}</pre>`);

const HTML: Format = {
  blockChars: Infinity,
  side: ['<div class="sidechain">', '</div>'],
  message(message, role, id, time, body) {
    const anchor = escapeHtml(`msg-${id}`);
    return `<div class="message ${message.type}" id="${anchor}"><div class="top"><b>${role}</b> <a href="#${anchor}">${escapeHtml(time || 'link')}</a></div>${body}</div>`;
  },
  text(text, type) {
    const isMarkdown = type === 'assistant' && MARKDOWN_SIGNS.filter((sign) => sign.test(text)).length >= 2;
    return isMarkdown ? `<div>${conversationMarkdown.parse(text, { async: false })}</div>` : `<div class="plain">${escapeHtml(text)}</div>`;
  },
  call(name, inputs, result) {
    const given = inputs.map(([key, value]) => `<div><b>${escapeHtml(key)}:</b> ${htmlValue(value)}</div>`).join('');
    return `<div class="tool"><b>Tool Use:</b> <code>${escapeHtml(name)}</code>${given}${result ? `<div><b>Result:</b> ${htmlValue(result)}</div>` : ''}</div>`;
  },
  usage: (text) => `<div class="usage">${text}</div>`,
};

const STYLE = `
    body { box-sizing: border-box; max-width: 900px; margin: 0 auto; padding: 24px; color: #1d1d1f; background: #f5f5f7; }
    body { font: 14px/1.6 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; }
    .header { margin-bottom: 32px; padding: 24px; border-radius: 12px; background: #fff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05); }
    .header h1 { margin: 0 0 20px; font-size: 28px; font-weight: 600; }
    .header table { width: 100%; border-collapse: collapse; }
    .header th, .header td { padding: 10px 0; border-bottom: 1px solid #f5f5f7; text-align: left; font-size: 13px; }
    .header th { width: 180px; font-weight: 500; color: #86868b; }
    .message { margin-bottom: 2px; padding: 20px 24px; background: #fff; }
    .user { border-left: 3px solid #007aff; }
    .assistant { border-left: 3px solid #34c759; }
    .sidechain { margin: 8px 0; padding: 2px; border-left: 3px solid #ffcc00; border-radius: 8px; background: #fffbf0; }
    .top { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 12px; }
    .user .top b, a { color: #007aff; }
    .assistant .top b { color: #34c759; }
    a:not(:hover) { text-decoration: none; }
    p, ul, ol { margin: 0 0 12px; }
    pre, code, .header td, .tool, .usage { font-family: 'SF Mono', Consolas, monospace; font-size: 12px; }
    .top a, .usage { font-size: 11px; color: #86868b; }
    pre { padding: 16px; border-radius: 8px; color: #f5f5f7; background: #1d1d1f; }
    .plain, pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    :not(pre) > code, .tool b { color: #5e5ce6; background: #f5f5f7; }
    blockquote { margin: 12px 0; padding-left: 16px; border-left: 3px solid #e5e5e7; color: #6e6e73; }
    .tool { margin: 16px 0; padding: 16px; border: 1px solid #e5e5e7; border-radius: 8px; background: #f5f5f7; }
    .tool > b { color: #8e8e93; }
    .tool > b, .tool > code { font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; }
    .tool div { margin-top: 8px; }
    .tool pre { margin: 6px 0 0; padding: 8px 12px; border: 1px solid #e5e5e7; color: #1d1d1f; background: #fff; }`;

export function formatConversationAsHTML(jsonl: string, locale?: string): string {
  const messages = messagesOf(linesOf(jsonl));
  if (messages.length === 0) return '';
  const metadata = metadataOf(messages[0]).map(([name, value]) => `<tr><th>${name}</th><td>${escapeHtml(value)}</td></tr>`).join('');
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Conversation</title>
  <style>${STYLE}
  </style>
</head>
<body>
<div class="header"><h1>Conversation</h1><table>${metadata}</table></div>
${renderAll(messages, HTML, locale)}
</body>
</html>`;
}
