/** The folder an environment keeps everything in: the first of these settings that has a value says which. Nothing is made. */
export declare function superpowersDirOf(env: NodeJS.ProcessEnv): string;
export declare const indexDirOf: (env: NodeJS.ProcessEnv) => string;
/**
 * Make a folder that nobody but its owner can look into, for in these is all that was ever said. One that is there
 * stays as it is (file-perms.ts closes those of older versions). Throws when there can be none.
 */
export declare function privateDir(dir: string): string;
export declare const getIndexDir: () => string;
export declare const getArchiveDir: () => string;
export declare const getDbPath: () => string;
/** Where Claude Code keeps its transcripts. */
export declare const getProjectsDir: () => string;
/** A coding agent, and the folder that has its conversations. */
export interface AgentSource {
    name: string;
    sourceDir: string;
}
/**
 * The agents whose conversations are indexed: Claude Code, and those of MEMORY_BANK_AGENT_SOURCES or, without that, of
 * agent-sources.json in the index folder: [{"name": "codex", "sourceDir": "/path/to/its/conversations"}].
 */
export declare function getAgentSources(): AgentSource[];
/** The projects that are not indexed: those of CONVERSATION_SEARCH_EXCLUDE_PROJECTS or, without that, of exclude.txt, one in a line. */
export declare function getExcludedProjects(): string[];
/** The folder in which this plugin asks a model (llm.ts). The transcripts of that are no conversations of the user. */
export declare const LLM_WORKDIR_BASENAME = "memory-bank-llm";
/** `project` is the name of a folder of transcripts: a path in which every "/" has become a "-". */
export declare const isExcludedProject: (project: string, excluded?: string[]) => boolean;
/**
 * How the prompts of this plugin begin. Old versions asked the model in the folder of the user's project, so of those
 * transcripts only the text tells what they are. Whole sentences, so that nothing a person writes begins like one.
 */
export declare const WORKER_PROMPT_PREFIXES: readonly string[];
export declare const isWorkerPromptMessage: (message: string | null | undefined) => boolean;
