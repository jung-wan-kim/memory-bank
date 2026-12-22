import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The folder an environment keeps everything in: the first of these settings that has a value says which. Nothing is made. */
export function superpowersDirOf(env: NodeJS.ProcessEnv): string {
  return env.MEMORY_BANK_CONFIG_DIR || env.PERSONAL_SUPERPOWERS_DIR
    || path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config'), 'superpowers');
}
export const indexDirOf = (env: NodeJS.ProcessEnv): string => path.join(superpowersDirOf(env), 'conversation-index');

/**
 * Make a folder that nobody but its owner can look into, for in these is all that was ever said. One that is there
 * stays as it is (file-perms.ts closes those of older versions). Throws when there can be none.
 */
export function privateDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
export const getIndexDir = (): string => privateDir(indexDirOf(process.env));
export const getArchiveDir = (): string => privateDir(process.env.TEST_ARCHIVE_DIR || path.join(superpowersDirOf(process.env), 'conversation-archive'));
export const getDbPath = (): string => process.env.MEMORY_BANK_DB_PATH || process.env.TEST_DB_PATH || path.join(getIndexDir(), 'db.sqlite');
/** Where Claude Code keeps its transcripts. */
export const getProjectsDir = (): string => process.env.TEST_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects');

/** A coding agent, and the folder that has its conversations. */
export interface AgentSource { name: string; sourceDir: string }
const told = new Set<string>();

/**
 * The agents whose conversations are indexed: Claude Code, and those of MEMORY_BANK_AGENT_SOURCES or, without that, of
 * agent-sources.json in the index folder: [{"name": "codex", "sourceDir": "/path/to/its/conversations"}].
 */
export function getAgentSources(): AgentSource[] {
  const file = path.join(getIndexDir(), 'agent-sources.json');
  const [where, text] = process.env.MEMORY_BANK_AGENT_SOURCES ? ['MEMORY_BANK_AGENT_SOURCES', process.env.MEMORY_BANK_AGENT_SOURCES]
    : [file, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '[]'];
  let more: AgentSource[] = [];
  let isRight = false;
  try {
    const all = JSON.parse(text) as Array<Partial<AgentSource> | null>;
    more = all.filter((one): one is AgentSource => typeof one?.name === 'string' && path.isAbsolute(String(one.sourceDir)));
    isRight = more.length === all.length;
  } catch { /* no list at all */ }
  if (!isRight && !told.has(where)) {
    console.error(`[memory-bank] ${where} should be a JSON list of {"name", "sourceDir": an absolute path}: what is not that is left out`);
    told.add(where);
  }
  return [{ name: 'claude-code', sourceDir: path.join(os.homedir(), '.claude', 'projects') }, ...more];
}

/** The projects that are not indexed: those of CONVERSATION_SEARCH_EXCLUDE_PROJECTS or, without that, of exclude.txt, one in a line. */
export function getExcludedProjects(): string[] {
  const file = path.join(getIndexDir(), 'exclude.txt');
  const names = process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS?.split(',')
    ?? (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((line) => !line.trim().startsWith('#')) : []);
  return names.map((name) => name.trim()).filter(Boolean);
}

/** The folder in which this plugin asks a model (llm.ts). The transcripts of that are no conversations of the user. */
export const LLM_WORKDIR_BASENAME = 'memory-bank-llm';
/** `project` is the name of a folder of transcripts: a path in which every "/" has become a "-". */
export const isExcludedProject = (project: string, excluded = getExcludedProjects()): boolean =>
  excluded.includes(project) || `-${project}`.endsWith(`-${LLM_WORKDIR_BASENAME}`);

/**
 * How the prompts of this plugin begin. Old versions asked the model in the folder of the user's project, so of those
 * transcripts only the text tells what they are. Whole sentences, so that nothing a person writes begins like one.
 */
export const WORKER_PROMPT_PREFIXES: readonly string[] = [
  'You are an expert at extracting long-term facts from conversations.', // fact-extractor
  'You are an ontology classifier for technical decision facts.', // ontology-classifier
  'You are analyzing relationships between technical decision facts.', // ontology-relations
  'Compare two facts and determine their relationship.', // consolidator
];
export const isWorkerPromptMessage = (message: string | null | undefined): boolean =>
  WORKER_PROMPT_PREFIXES.some((prefix) => message?.startsWith(prefix));
