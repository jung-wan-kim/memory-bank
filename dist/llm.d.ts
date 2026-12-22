/** A full model id: what the alias 'haiku' means depends on the SDK an install carries. */
export declare const DEFAULT_LLM_MODEL = "claude-haiku-5-5";
/**
 * What every headless query() of this package is given. Without settings the session it starts runs no hooks, which
 * would start our workers again; without tools and MCP servers a request is 390 tokens long instead of 32,500.
 */
export declare const ISOLATED_QUERY_OPTIONS: {
    settingSources: never[];
    tools: string[];
    strictMcpConfig: boolean;
};
/** The folder those sessions run in: their transcripts stay out of the projects of the user, who could resume one by mistake. */
export declare function llmWorkdir(): string;
/**
 * Once an hour, delete the transcripts of calls that are older than a day, or than MEMORY_BANK_LLM_TRANSCRIPT_TTL_HOURS
 * says: at least an hour, for a call may still be writing one.
 */
export declare function pruneLlmTranscripts(now?: number): void;
/**
 * Bounds of one question to the model. With every retry and every wait it takes less time than a claim on a session
 * lasts without being renewed (CLAIM_LEASE_MINUTES; test/llm.test.ts adds them up).
 */
export declare const CALL_LIMIT_MS = 240000;
export declare const MAX_RETRIES = 5;
export declare const MAX_BACKOFF_MS = 30000;
/** The wait after the n-th failure, counted from 0: 500 ms, three times as long each time. */
export declare const backoffMs: (n: number) => number;
/**
 * Options of the client for an API key, from the environment of the call. The SDK would read what is missing here from
 * the environment of this process, which in a shared server is not the calling session's.
 */
export declare function fallbackClientOptions(apiKey: string, llmEnv: Readonly<Record<string, string | undefined>>, ownBaseUrl: string | undefined): {
    apiKey: string;
    authToken: string | null;
    baseURL?: string;
    defaultHeaders: Record<string, string>;
};
interface Question {
    system: string;
    text: string;
    maxTokens: number;
    /** The settings of the session a shared server asks for. A process of its own has them in its environment. */
    childEnv?: Readonly<Record<string, string>> | null;
    /** Instead of MEMORY_BANK_FACT_MODEL. */
    model?: string;
}
/**
 * Ask the model. What comes back has text in it; everything else is thrown, after two more attempts
 * (MEMORY_BANK_LLM_RETRIES) unless the request itself was refused.
 */
export declare function callHaiku(systemPrompt: string, userMessage: string, maxTokens?: number, opts?: Pick<Question, 'childEnv' | 'model'>): Promise<string>;
/**
 * The JSON of a reply, null when there is none. With 'array', a list that came wrapped in an object is taken out of it,
 * unless it is empty and the object says something else besides: such an object is itself the answer.
 */
export declare function parseJsonResponse<T>(text: string, expect?: 'array'): T | null;
export {};
