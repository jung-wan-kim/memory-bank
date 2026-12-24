import { createHash } from 'node:crypto';
import { archiveChunks, statArchiveFile } from './archive-io.js';
import { archiveLines, FILE_START, lineText, type ArchiveLine, type LinePosition } from './archive-lines.js';
import type { ConversationExchange, ToolCall } from './types.js';

/** What can be told about a transcript in the one pass over it. */
export interface ParseObserver {
  /** The text of every user message, answered or not - never what a tool returned. */
  userText?: (text: string) => void;
  /** The place of every message that begins a turn, answered or not. */
  turnStart?: (position: LinePosition) => void;
}

/** A line of a transcript that is a message. */
interface Entry extends Pick<ConversationExchange, 'parentUuid' | 'isSidechain' | 'sessionId' | 'cwd' | 'gitBranch'> {
  type: string;
  message: { role: string; content: unknown };
  timestamp?: string;
  version?: string;
  thinkingMetadata?: { level?: string; disabled?: boolean; triggers?: unknown[] };
  /** It came while the agent was at work. */
  cutsIn?: true;
}
type Block = Record<string, any>;

/**
 * A record of a transcript as the message it is. One that is sent while Claude is at work, and that the running turn takes
 * in, gets no `user` line: Claude Code writes it down as an attachment. The notices of background tasks come in the same
 * way, and nobody said them. Every other record stays what it is.
 */
export function asMessage(record: any): any {
  const queued = record?.type === 'attachment' ? record.attachment : undefined;
  if (queued?.type !== 'queued_command' || queued.commandMode !== 'prompt') return record;
  return { ...record, type: 'user', message: { role: 'user', content: queued.prompt }, cutsIn: true };
}

/** What a line says; undefined for records of other kinds and for lines that cannot be read (one may still be written). */
function messageIn(line: ArchiveLine): { entry: Entry; text: string; tools: Block[] } | undefined {
  try {
    const entry = asMessage(JSON.parse(lineText(line))) as Entry;
    if (entry.type !== 'user' && entry.type !== 'assistant') return undefined;
    const { role, content } = entry.message;
    const blocks: Block[] = Array.isArray(content) ? content : [];
    const text = typeof content === 'string' ? content
      : blocks.filter((block) => block.type === 'text' && block.text).map((block) => block.text).join('\n');
    // What the tools returned is not kept: the index has only their names and what they were given.
    return { entry, text, tools: role === 'assistant' ? blocks.filter((block) => block.type === 'tool_use') : [] };
  } catch {
    return undefined;
  }
}

type OpenTurn = Omit<ConversationExchange, 'id' | 'assistantMessage' | 'toolCalls' | 'assistantLines'> & {
  cutsIn?: true;
  answers: Array<{ text: string; line: number }>;
  tools: Array<Omit<ToolCall, 'id' | 'exchangeId'>>;
};

const BETWEEN_ANSWERS = '\n\n';

/** The ids are made of the place in the file: read again, the same turn has the same ones, and one that has grown a new one. */
function closed({ answers, tools, cutsIn, ...turn }: OpenTurn): ConversationExchange {
  const id = createHash('md5').update(`${turn.archivePath}:${turn.lineStart}-${turn.lineEnd}`).digest('hex');
  let start = 0;
  return {
    ...turn,
    id,
    assistantMessage: answers.map(({ text }) => text).join(BETWEEN_ANSWERS),
    toolCalls: tools.length > 0 ? tools.map((tool, i) => ({ ...tool, id: `${id}:${i}`, exchangeId: id })) : undefined,
    assistantLines: answers.map(({ text, line }) => {
      const begins = { start, line };
      start += text.length + BETWEEN_ANSWERS.length;
      return begins;
    }),
  };
}

/**
 * The turns of a transcript that have an answer. One that came while the agent was at work counts without one too, and so
 * does the one it cut short: what is said after both answers both. `from`: begin at that line, the one of a message that
 * begins a turn (ParseObserver.turnStart). Nothing goes over from one turn to the next, so they are the same as when the
 * whole file is read. A message without a time gets the one the file was last written at.
 */
export async function parseConversation(
  filePath: string,
  projectName: string,
  archivePath: string,
  observer: ParseObserver = {},
  from: LinePosition = FILE_START,
): Promise<ConversationExchange[]> {
  const exchanges: ConversationExchange[] = [];
  const undated = statArchiveFile(filePath)?.mtime.toISOString() ?? '';
  let turn: OpenTurn | undefined;
  const close = (isCutShort = false): void => {
    if (turn && (turn.answers.length > 0 || turn.cutsIn || isCutShort)) exchanges.push(closed(turn));
  };
  for await (const lines of archiveLines(archiveChunks(filePath, from.offset), from)) {
    for (const at of lines) {
      const message = messageIn(at);
      if (!message) continue;
      const { entry, text, tools } = message;
      const { role } = entry.message;
      if (role === 'user' && text) observer.userText?.(text);
      if (!text.trim() && tools.length === 0) continue;

      if (role === 'user') {
        close(entry.cutsIn);
        observer.turnStart?.({ line: at.line, offset: at.offset });
        const { level, disabled, triggers } = entry.thinkingMetadata ?? {};
        turn = {
          cutsIn: entry.cutsIn, project: projectName, archivePath, lineStart: at.line, lineEnd: at.line,
          userMessage: text, timestamp: entry.timestamp || undated, answers: [], tools: [],
          parentUuid: entry.parentUuid, isSidechain: entry.isSidechain, sessionId: entry.sessionId,
          cwd: entry.cwd, gitBranch: entry.gitBranch, claudeVersion: entry.version,
          thinkingLevel: level, thinkingDisabled: disabled, thinkingTriggers: triggers ? JSON.stringify(triggers) : undefined,
        };
      } else if (role === 'assistant' && turn) {
        turn.lineEnd = at.line;
        if (text.trim()) turn.answers.push({ text, line: at.line });
        turn.tools.push(...tools.map((tool) => ({
          toolName: tool.name || 'unknown', toolInput: tool.input, isError: false, timestamp: entry.timestamp || undated,
        })));
        // The last message that says when and where the turn was is right.
        turn.timestamp = entry.timestamp || turn.timestamp;
        turn.sessionId = entry.sessionId || turn.sessionId;
        turn.cwd = entry.cwd || turn.cwd;
        turn.gitBranch = entry.gitBranch || turn.gitBranch;
        turn.claudeVersion = entry.version || turn.claudeVersion;
      }
    }
  }
  close();
  return exchanges;
}

/** The turns of a file and the project it belongs to, which is the folder it is in. */
export async function parseConversationFile(filePath: string): Promise<{ project: string; exchanges: ConversationExchange[] }> {
  const project = filePath.split('/').at(-2) ?? 'unknown';
  return { project, exchanges: await parseConversation(filePath, project, filePath) };
}
