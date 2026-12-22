import { openReadOnlyDatabase } from './db.js';
import { exchangeProjectKeys } from './project-canon.js';
import { head } from './text.js';

export interface LastSessionContext {
  sessionId: string;
  project: string;
  timestamp: string;
  exchangeCount: number;
  lastUserMessage: string;
  lastAssistantSummary: string;
  toolsUsed: string[];
  gitBranch: string | null;
}

/** The latest session of a project before this one, which is in the index already when it is resumed. */
export function getLastSessionContext(project: string, currentSessionId: unknown = null): LastSessionContext | null {
  const db = openReadOnlyDatabase();
  if (!db) return null;
  try {
    // SQLite takes the other columns of a group from the row with its MAX: the last turn.
    const last = db.prepare(`
      SELECT session_id, COUNT(*) AS turns, MAX(timestamp) AS timestamp, user_message, assistant_message, git_branch
      FROM exchanges
      WHERE project IN (SELECT value FROM json_each(?)) AND session_id <> ? AND NOT COALESCE(is_sidechain, 0)
      GROUP BY session_id ORDER BY MAX(timestamp) DESC LIMIT 1`)
      .get(JSON.stringify(exchangeProjectKeys(project)), String(currentSessionId ?? '')) as {
      session_id: string; turns: number; timestamp: string; user_message: string; assistant_message: string; git_branch: string | null;
    } | undefined;
    if (!last) return null;
    const toolsUsed = db.prepare(`
      SELECT DISTINCT tool_name FROM tool_calls JOIN exchanges e ON e.id = exchange_id
      WHERE e.session_id = ? AND tool_name NOT IN ('Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob')`).pluck().all(last.session_id) as string[];
    const lines = last.assistant_message.split('\n').filter((line) => line.trim().length > 5);
    return {
      sessionId: last.session_id, project, timestamp: last.timestamp, exchangeCount: last.turns,
      lastUserMessage: head(last.user_message, 300), lastAssistantSummary: head(lines.slice(0, 5).join('\n'), 400),
      toolsUsed, gitBranch: last.git_branch,
    };
  } finally {
    db.close();
  }
}

export function formatSessionContinuity(last: LastSessionContext): string {
  const lines = [
    `📋 이전 세션 (${last.timestamp.slice(0, 10)} ${last.timestamp.slice(11, 16)}, ${last.exchangeCount} exchanges):`,
    `  마지막 요청: "${last.lastUserMessage.trim()}..."`,
  ];
  if (last.lastAssistantSummary) lines.push(`  마지막 응답: ${last.lastAssistantSummary.split('\n')[0].trim()}`);
  if (last.gitBranch) lines.push(`  브랜치: ${last.gitBranch}`);
  if (last.toolsUsed.length > 0) lines.push(`  사용 도구: ${last.toolsUsed.slice(0, 5).join(', ')}`);
  return lines.join('\n');
}
