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
export declare function getLastSessionContext(project: string, currentSessionId?: unknown): LastSessionContext | null;
export declare function formatSessionContinuity(last: LastSessionContext): string;
