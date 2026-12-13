import Database from 'better-sqlite3';
import { getDbPath } from './paths.js';
import { summaryPathFor } from './archive-io.js';

export interface IndexStats {
  totalConversations: number;
  conversationsWithSummaries: number;
  conversationsWithoutSummaries: number;
  totalExchanges: number;
  dateRange?: {
    earliest: string;
    latest: string;
  };
  projectCount: number;
  topProjects?: Array<{ project: string; count: number }>;
  databaseSize?: string;
}

export async function getIndexStats(dbPath?: string): Promise<IndexStats> {
  const resolvedDbPath = dbPath || getDbPath();

  // Check if database exists
  const fs = await import('fs');
  if (!fs.existsSync(resolvedDbPath)) {
    return {
      totalConversations: 0,
      conversationsWithSummaries: 0,
      conversationsWithoutSummaries: 0,
      totalExchanges: 0,
      projectCount: 0,
    };
  }

  const db = new Database(resolvedDbPath, { readonly: true });

  try {
    // Check if tables exist
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    const hasExchanges = tables.some(t => t.name === 'exchanges');

    if (!hasExchanges) {
      // Empty database
      return {
        totalConversations: 0,
        conversationsWithSummaries: 0,
        conversationsWithoutSummaries: 0,
        totalExchanges: 0,
        projectCount: 0,
      };
    }

    // Collect all SQL results from one snapshot and release it before any file I/O.
    const snapshot = db.transaction(() => {
      const conversations = db.prepare('SELECT DISTINCT archive_path FROM exchanges').all() as Array<{ archive_path: string }>;
      const totals = db.prepare(`
        SELECT COUNT(*) AS exchanges, COUNT(DISTINCT project) AS projects,
               MIN(timestamp) AS earliest, MAX(timestamp) AS latest FROM exchanges
      `).get() as { exchanges: number; projects: number; earliest: string | null; latest: string | null };
      const topProjects = db.prepare(`
        SELECT project, COUNT(DISTINCT archive_path) AS count FROM exchanges
        GROUP BY project ORDER BY count DESC, project LIMIT 10
      `).all() as Array<{ project: string; count: number }>;
      return { conversations, totals, topProjects };
    });
    const { conversations, totals, topProjects } = snapshot();
    let withSummariesCount = 0;
    for (const { archive_path } of conversations) {
      if (!archive_path.endsWith('.jsonl') && !archive_path.endsWith('.jsonl.zst')) continue;
      const summary = summaryPathFor(archive_path);
      // Missing summaries are normal. Avoid two exceptions for each absent file.
      if (fs.statSync(summary, { throwIfNoEntry: false })?.isFile() ||
          fs.statSync(summary + '.zst', { throwIfNoEntry: false })?.isFile()) withSummariesCount++;
    }
    return {
      totalConversations: conversations.length,
      conversationsWithSummaries: withSummariesCount,
      conversationsWithoutSummaries: conversations.length - withSummariesCount,
      totalExchanges: totals.exchanges,
      dateRange: totals.earliest && totals.latest ? { earliest: totals.earliest, latest: totals.latest } : undefined,
      projectCount: totals.projects,
      topProjects,
    };
  } finally {
    db.close();
  }
}

export function formatStats(stats: IndexStats): string {
  let output = 'Episodic Memory Index Statistics\n';
  output += '='.repeat(50) + '\n\n';

  output += `Total Conversations: ${stats.totalConversations.toLocaleString()}\n`;
  output += `Total Exchanges: ${stats.totalExchanges.toLocaleString()}\n\n`;

  output += `With Summaries: ${stats.conversationsWithSummaries.toLocaleString()}\n`;
  output += `Without Summaries: ${stats.conversationsWithoutSummaries.toLocaleString()}\n`;

  if (stats.conversationsWithoutSummaries > 0) {
    const percentage = ((stats.conversationsWithoutSummaries / stats.totalConversations) * 100).toFixed(1);
    output += `  (${percentage}% missing summaries)\n`;
  }
  output += '\n';

  if (stats.dateRange) {
    output += `Date Range:\n`;
    output += `  Earliest: ${new Date(stats.dateRange.earliest).toLocaleDateString()}\n`;
    output += `  Latest: ${new Date(stats.dateRange.latest).toLocaleDateString()}\n\n`;
  }

  output += `Unique Projects: ${stats.projectCount.toLocaleString()}\n\n`;

  if (stats.topProjects && stats.topProjects.length > 0) {
    output += `Top Projects by Conversation Count:\n`;
    for (const { project, count } of stats.topProjects) {
      const displayProject = project || '(unknown)';
      output += `  ${count.toString().padStart(4)} - ${displayProject}\n`;
    }
  }

  return output;
}
