import Database from 'better-sqlite3';
/** What is in the conversation index, counted without a model: `memory-bank analyze`, and what `stats` shares with it. */
/** Read the index as it is at one moment. A database that is not there, or has no conversations table, is an empty one. */
export declare function readIndex<T>(dbPath: string | undefined, read: (db: Database.Database) => T): T;
/** Whether `memory-bank sync` writes a summary of a conversation: not of a sub-agent's transcript, nor of a session of Codex. */
export declare const isMainConversation: (file: string) => boolean;
/** What `analyze` and `stats` both tell. `main`: the conversations that get a summary; `summarized`: those of them that have it. */
export declare function totalsOf(db: Database.Database): {
    conversations: number;
    main: number;
    summarized: number;
    dateRange: {
        earliest: string;
        latest: string;
    } | undefined;
    exchanges: number;
    projects: number;
    earliest: string | null;
    latest: string | null;
};
/** The name of the folder Claude Code keeps the conversations of a project in, which `exchanges.project` has. */
export declare const projectSlug: (project: string) => string;
export type AnalysisReport = Awaited<ReturnType<typeof analyzeHistory>>;
export declare function analyzeHistory(options?: {
    dbPath?: string;
    topProjects?: number;
    timelineMonths?: number;
}): Promise<{
    generatedAt: string;
    coverage: {
        totalConversations: number;
        mainConversations: number;
        agentTranscripts: number;
        totalSessions: number;
        totalExchanges: number;
        projectCount: number;
        dateRange: {
            earliest: string;
            latest: string;
        } | null;
        extraction: {
            processed: number;
            seeded: number;
            errors: number;
            retrying: number;
            pending: number;
        };
        summaries: {
            withSummary: number;
            withoutSummary: number;
        };
    };
    facts: {
        active: number;
        inactive: number;
        byCategory: {
            category: string;
            count: number;
        }[];
        byScope: {
            scope: string;
            count: number;
        }[];
    };
    domains: {
        domain: string;
        facts: number;
    }[];
    projects: {
        facts: number;
        exchanges: number;
        sessions: number;
        conversations: number;
        firstActivity: string | null;
        lastActivity: string | null;
        project: string;
    }[];
    timeline: {
        month: string;
        exchanges: number;
        sessions: number;
    }[];
    recommendations: string[];
}>;
/** A value from the database as the cell of a table: it must not end the cell or the row. The escape itself goes first. */
export declare const mdCell: (value: string) => string;
export declare function formatAnalysisMarkdown({ generatedAt, coverage, facts, domains, projects, timeline, recommendations }: AnalysisReport): string;
