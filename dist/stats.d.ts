export declare function getIndexStats(dbPath?: string): Promise<{
    totalConversations: number;
    conversationsWithSummaries: number;
    /** Of the ones that get a summary: not the transcripts of sub-agents. */
    conversationsWithoutSummaries: number;
    totalExchanges: number;
    dateRange: {
        earliest: string;
        latest: string;
    } | undefined;
    projectCount: number;
    topProjects: Array<{
        project: string;
        count: number;
    }>;
}>;
export type IndexStats = Awaited<ReturnType<typeof getIndexStats>>;
export declare function formatStats(stats: IndexStats): string;
