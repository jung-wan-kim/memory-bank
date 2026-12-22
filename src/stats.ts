import { readIndex, totalsOf } from './analyze.js';

export async function getIndexStats(dbPath?: string) {
  return readIndex(dbPath, (db) => {
    const { conversations, exchanges, projects, dateRange, main, summarized } = totalsOf(db);
    return {
      totalConversations: conversations,
      conversationsWithSummaries: summarized,
      /** Of the ones that get a summary: not the transcripts of sub-agents. */
      conversationsWithoutSummaries: main - summarized,
      totalExchanges: exchanges,
      dateRange,
      projectCount: projects,
      topProjects: db.prepare(`
        SELECT project, COUNT(DISTINCT archive_path) AS count FROM exchanges GROUP BY project ORDER BY count DESC, project LIMIT 10
      `).all() as Array<{ project: string; count: number }>,
    };
  });
}
export type IndexStats = Awaited<ReturnType<typeof getIndexStats>>;

export function formatStats(stats: IndexStats): string {
  const { conversationsWithSummaries: summarized, conversationsWithoutSummaries: missing, dateRange, topProjects } = stats;
  const day = (time: string): string => new Date(time).toLocaleDateString();
  return [
    'Episodic Memory Index Statistics', '='.repeat(50), '',
    `Total Conversations: ${stats.totalConversations.toLocaleString()}`,
    `Total Exchanges: ${stats.totalExchanges.toLocaleString()}`, '',
    `With Summaries: ${summarized.toLocaleString()}`,
    `Without Summaries: ${missing.toLocaleString()}`,
    ...(missing > 0 ? [`  (${((missing / (summarized + missing)) * 100).toFixed(1)}% missing summaries)`] : []), '',
    ...(dateRange ? ['Date Range:', `  Earliest: ${day(dateRange.earliest)}`, `  Latest: ${day(dateRange.latest)}`, ''] : []),
    `Unique Projects: ${stats.projectCount.toLocaleString()}`, '',
    ...(topProjects.length > 0 ? ['Top Projects by Conversation Count:'] : []),
    ...topProjects.map(({ project, count }) => `  ${String(count).padStart(4)} - ${project || '(unknown)'}`), '',
  ].join('\n');
}
