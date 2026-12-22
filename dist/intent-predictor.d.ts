export interface IntentPrediction {
    likelyTools: Array<{
        tool: string;
        frequency: number;
    }>;
    /** Two tools of which the second was used right after the first, at least three times. */
    commonPatterns: string[];
    projectProfile: string;
}
/** How a project was worked on so far: its size, the tools it uses, and in what order. */
export declare function predictIntent(project: string): IntentPrediction;
export declare function formatIntentContext({ likelyTools, commonPatterns, projectProfile }: IntentPrediction): string;
