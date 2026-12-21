import { ConversationExchange, ToolCall } from './types.js';
import crypto from 'crypto';
import { createArchiveReadStream } from './archive-io.js';
import { archiveLines, FILE_START, lineText, type LinePosition } from './archive-lines.js';

interface JSONLMessage {
  type: string;
  message?: {
    role: 'user' | 'assistant';
    content: string | Array<any>;
  };
  timestamp?: string;
  uuid?: string;
  parentUuid?: string;
  isSidechain?: boolean;
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  version?: string;
  thinkingMetadata?: {
    level?: string;
    disabled?: boolean;
    triggers?: Array<any>;
  };
}

/** Optional taps on the single pass parseConversation makes over the file. */
export interface ParseObserver {
  /**
   * Called with the text of EVERY user message (string content or its text
   * blocks — never tool results), including ones that end up in no exchange
   * because no assistant message follows them.
   */
  userText?: (text: string) => void;
  /** Called for every message that begins a turn, answered or not, with the place of its line. */
  turnStart?: (position: LinePosition) => void;
}

/** What joins the assistant messages of one turn into `assistantMessage`. */
const ASSISTANT_MESSAGE_JOINT = '\n\n';

/** Where each of the joined messages starts in the joined text, with the line it came from. */
function assistantLineStarts(messages: string[], lines: number[]): Array<{ start: number; line: number }> {
  let start = 0;
  return messages.map((message, i) => {
    const at = { start, line: lines[i] };
    start += message.length + ASSISTANT_MESSAGE_JOINT.length;
    return at;
  });
}

/**
 * The exchanges of a transcript. `from`: begin at that line instead of the first - the line of a message that
 * begins a turn (ParseObserver.turnStart). Nothing carries over from one turn to the next, so the exchanges
 * from there on are the ones a parse of the whole file returns.
 */
export async function parseConversation(
  filePath: string,
  projectName: string,
  archivePath: string,
  observer?: ParseObserver,
  from: LinePosition = FILE_START,
): Promise<ConversationExchange[]> {
  const exchanges: ConversationExchange[] = [];
  let currentExchange: {
    userMessage: string;
    userLine: number;
    assistantMessages: string[];
    /** Physical line of each entry of assistantMessages. */
    assistantMessageLines: number[];
    lastAssistantLine: number;
    timestamp: string;
    parentUuid?: string;
    isSidechain?: boolean;
    sessionId?: string;
    cwd?: string;
    gitBranch?: string;
    claudeVersion?: string;
    thinkingLevel?: string;
    thinkingDisabled?: boolean;
    thinkingTriggers?: string;
    toolCalls: ToolCall[];
  } | null = null;

  const finalizeExchange = () => {
    if (currentExchange && currentExchange.assistantMessages.length > 0) {
      const exchangeId = crypto
        .createHash('md5')
        .update(`${archivePath}:${currentExchange.userLine}-${currentExchange.lastAssistantLine}`)
        .digest('hex');

      // Tool call ids are derived from the exchange id and the call's position
      // in it, so parsing the same file again yields the same ids. A random id
      // per parse made every re-index add the same calls as new rows on a DB
      // whose tool_calls FK has no ON DELETE CASCADE (any DB this code creates).
      const toolCalls = currentExchange.toolCalls.map((tc, index) => ({
        ...tc,
        id: `${exchangeId}:${index}`,
        exchangeId
      }));

      const exchange: ConversationExchange = {
        id: exchangeId,
        project: projectName,
        timestamp: currentExchange.timestamp,
        userMessage: currentExchange.userMessage,
        assistantMessage: currentExchange.assistantMessages.join(ASSISTANT_MESSAGE_JOINT),
        archivePath,
        lineStart: currentExchange.userLine,
        lineEnd: currentExchange.lastAssistantLine,
        parentUuid: currentExchange.parentUuid,
        isSidechain: currentExchange.isSidechain,
        sessionId: currentExchange.sessionId,
        cwd: currentExchange.cwd,
        gitBranch: currentExchange.gitBranch,
        claudeVersion: currentExchange.claudeVersion,
        thinkingLevel: currentExchange.thinkingLevel,
        thinkingDisabled: currentExchange.thinkingDisabled,
        thinkingTriggers: currentExchange.thinkingTriggers,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        assistantLines: assistantLineStarts(currentExchange.assistantMessages, currentExchange.assistantMessageLines)
      };
      exchanges.push(exchange);
    }
  };

  for await (const lines of archiveLines(createArchiveReadStream(filePath, from.offset), from)) for (const at of lines) {
    const lineNumber = at.line;

    try {
      const parsed: JSONLMessage = JSON.parse(lineText(at));

      // Skip non-message types
      if (parsed.type !== 'user' && parsed.type !== 'assistant') {
        continue;
      }

      if (!parsed.message) {
        continue;
      }

      // Extract text from message content
      let text = '';
      const toolCalls: ToolCall[] = [];

      if (typeof parsed.message.content === 'string') {
        text = parsed.message.content;
      } else if (Array.isArray(parsed.message.content)) {
        // Extract text blocks
        const textBlocks = parsed.message.content
          .filter(block => block.type === 'text' && block.text)
          .map(block => block.text);
        text = textBlocks.join('\n');

        // Extract tool use blocks
        if (parsed.message.role === 'assistant') {
          for (const block of parsed.message.content) {
            if (block.type === 'tool_use') {
              toolCalls.push({
                id: '', // Set with the exchange id (finalizeExchange)
                exchangeId: '', // Will be set when we know the exchange ID
                toolName: block.name || 'unknown',
                toolInput: block.input,
                isError: false,
                timestamp: parsed.timestamp || new Date().toISOString()
              });
            }
          }
        }

        // Tool RESULTS are intentionally not associated back to their tool_use
        // here. The tool_calls table therefore stores tool_name + tool_input
        // only; `tool_result` stays NULL and `is_error` stays 0 for every row.
        // This is fine because NO feature reads those two columns — embeddings
        // include tool NAMES only ("Tools: a, b"), search shows name counts, and
        // the `read` tool returns the raw archive (which has full results). If a
        // future feature needs real result/error data, MATCH tool_result blocks
        // to the preceding tool_use by tool_use_id and populate both columns —
        // do NOT trust the current always-0 `is_error`.
      }

      if (observer?.userText && parsed.message.role === 'user' && text) {
        observer.userText(text);
      }

      // Skip empty messages
      if (!text.trim() && toolCalls.length === 0) {
        continue;
      }

      if (parsed.message.role === 'user') {
        // Finalize previous exchange before starting new one
        finalizeExchange();
        observer?.turnStart?.({ line: at.line, offset: at.offset });

        // Start new exchange
        currentExchange = {
          userMessage: text || '(tool results only)',
          userLine: lineNumber,
          assistantMessages: [],
          assistantMessageLines: [],
          lastAssistantLine: lineNumber,
          timestamp: parsed.timestamp || new Date().toISOString(),
          parentUuid: parsed.parentUuid,
          isSidechain: parsed.isSidechain,
          sessionId: parsed.sessionId,
          cwd: parsed.cwd,
          gitBranch: parsed.gitBranch,
          claudeVersion: parsed.version,
          thinkingLevel: parsed.thinkingMetadata?.level,
          thinkingDisabled: parsed.thinkingMetadata?.disabled,
          thinkingTriggers: parsed.thinkingMetadata?.triggers ? JSON.stringify(parsed.thinkingMetadata.triggers) : undefined,
          toolCalls: []
        };
      } else if (parsed.message.role === 'assistant' && currentExchange) {
        // Accumulate assistant messages
        if (text.trim()) {
          currentExchange.assistantMessages.push(text);
          currentExchange.assistantMessageLines.push(lineNumber);
        }
        currentExchange.lastAssistantLine = lineNumber;

        // Add tool calls to current exchange
        if (toolCalls.length > 0) {
          currentExchange.toolCalls.push(...toolCalls);
        }

        // Update timestamp to last assistant message
        if (parsed.timestamp) {
          currentExchange.timestamp = parsed.timestamp;
        }

        // Update metadata from assistant messages (use most recent)
        if (parsed.sessionId) currentExchange.sessionId = parsed.sessionId;
        if (parsed.cwd) currentExchange.cwd = parsed.cwd;
        if (parsed.gitBranch) currentExchange.gitBranch = parsed.gitBranch;
        if (parsed.version) currentExchange.claudeVersion = parsed.version;
      }
    } catch (error) {
      // Skip malformed JSON lines
      continue;
    }
  }

  // Finalize last exchange
  finalizeExchange();

  return exchanges;
}

/**
 * Convenience function to parse a conversation file
 * Extracts project name from the file path and returns exchanges with metadata
 */
export async function parseConversationFile(filePath: string): Promise<{
  project: string;
  exchanges: ConversationExchange[];
}> {
  // Extract project name from path (directory name before the .jsonl file)
  const pathParts = filePath.split('/');
  let project = 'unknown';

  // Find the parent directory name (second to last part)
  if (pathParts.length >= 2) {
    project = pathParts[pathParts.length - 2];
  }

  const exchanges = await parseConversation(filePath, project, filePath);

  return {
    project,
    exchanges
  };
}
