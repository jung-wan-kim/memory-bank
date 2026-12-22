import { openReadOnlyDatabase } from './db.js';
import { exchangeProjectKeys } from './project-canon.js';

export interface IntentPrediction {
  likelyTools: Array<{ tool: string; frequency: number }>;
  /** Two tools of which the second was used right after the first, at least three times. */
  commonPatterns: string[];
  projectProfile: string;
}

/** Tools every project uses, which say nothing about this one. */
const EVERYDAY = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob'];
const HOUSEKEEPING = [...EVERYDAY, 'TaskUpdate', 'TaskCreate', 'ToolSearch', 'TaskOutput', 'TaskList', 'AskUserQuestion'];
const shortName = (tool: string): string => tool.replace(/mcp__[^_]+_[^_]+__/, '');

/** How a project was worked on so far: its size, the tools it uses, and in what order. */
export function predictIntent(project: string): IntentPrediction {
  const nothing: IntentPrediction = { likelyTools: [], commonPatterns: [], projectProfile: '' };
  const db = openReadOnlyDatabase();
  if (!db) return nothing;
  try {
    const keys = JSON.stringify(exchangeProjectKeys(project));
    const { turns, days, sessions, branches } = db.prepare(`
      SELECT COUNT(*) AS turns, CAST(julianday('now') - julianday(MIN(timestamp)) AS INTEGER) AS days,
             COUNT(DISTINCT session_id) AS sessions, COUNT(DISTINCT git_branch) AS branches
      FROM exchanges WHERE project IN (SELECT value FROM json_each(?))`).get(keys) as Record<string, number>;
    if (turns === 0) return nothing;
    const calls = `
      SELECT tool_name, LEAD(tool_name) OVER (PARTITION BY exchange_id ORDER BY t.timestamp, t.rowid) AS next_tool
      FROM tool_calls t JOIN exchanges e ON e.id = exchange_id WHERE e.project IN (SELECT value FROM json_each(?))`;
    const tools = db.prepare(`
      SELECT tool_name AS tool, COUNT(*) AS frequency FROM (${calls})
      WHERE tool_name NOT IN (SELECT value FROM json_each(?)) GROUP BY tool_name ORDER BY frequency DESC, tool LIMIT 8`)
      .all(keys, JSON.stringify(HOUSEKEEPING)) as IntentPrediction['likelyTools'];
    const pairs = db.prepare(`
      SELECT tool_name AS first, next_tool AS second, COUNT(*) AS times FROM (${calls})
      WHERE next_tool IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value IN (tool_name, next_tool))
      GROUP BY first, second HAVING times >= 3 ORDER BY times DESC, first, second LIMIT 5`)
      .all(keys, JSON.stringify(EVERYDAY)) as Array<{ first: string; second: string; times: number }>;
    return {
      likelyTools: tools.map(({ tool, frequency }) => ({ tool: shortName(tool), frequency })),
      commonPatterns: pairs.map(({ first, second, times }) => `${shortName(first)} → ${shortName(second)} (${times}x)`),
      projectProfile: `${turns} exchanges over ${days} days, ${sessions || '?'} sessions, ${branches || '?'} branches`,
    };
  } finally {
    db.close();
  }
}

export function formatIntentContext({ likelyTools, commonPatterns, projectProfile }: IntentPrediction): string {
  if (likelyTools.length === 0) return '';
  const lines = projectProfile ? [`🎯 프로젝트: ${projectProfile}`] : [];
  lines.push(`  주요 도구: ${likelyTools.slice(0, 5).map(({ tool, frequency }) => `${tool}(${frequency})`).join(', ')}`);
  if (commonPatterns.length > 0) lines.push(`  작업 패턴: ${commonPatterns.slice(0, 3).join(', ')}`);
  return lines.join('\n');
}
