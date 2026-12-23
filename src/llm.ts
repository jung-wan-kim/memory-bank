import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boundedCount } from './cli-args.js';
import { noteSdkFailure } from './deps-heal.js';
import { classifyLlmError, EmptyLlmResponseError, LlmRefusalError } from './llm-error-class.js';
import { getProjectsDir, LLM_WORKDIR_BASENAME } from './paths.js';
import { asStored, head, messageOf } from './text.js';

/** A full model id: what the alias 'haiku' means depends on the SDK an install carries. */
export const DEFAULT_LLM_MODEL = 'claude-haiku-5-5';

/**
 * What every headless query() of this package is given. Without settings the session it starts runs no hooks, which
 * would start our workers again; without tools and MCP servers a request is 390 tokens long instead of 32,500.
 */
export const ISOLATED_QUERY_OPTIONS = {
  settingSources: [] as never[],
  tools: [] as string[],
  strictMcpConfig: true,
};

/** The folder those sessions run in: their transcripts stay out of the projects of the user, who could resume one by mistake. */
export function llmWorkdir(): string {
  const dir = path.join(os.tmpdir(), LLM_WORKDIR_BASENAME);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* the SDK then starts in the folder of this process */ }
  pruneLlmTranscripts();
  return dir;
}

const HOUR_MS = 3_600_000;

/**
 * Once an hour, delete the transcripts of calls that are older than a day, or than MEMORY_BANK_LLM_TRANSCRIPT_TTL_HOURS
 * says: at least an hour, for a call may still be writing one.
 */
export function pruneLlmTranscripts(now: number = Date.now()): void {
  const maxAge = Math.max(1, boundedCount(process.env.MEMORY_BANK_LLM_TRANSCRIPT_TTL_HOURS, 24, Infinity)) * HOUR_MS;
  const isOld = (file: string): boolean => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() === true && now - stat.mtimeMs > maxAge;
  };
  try {
    const marker = path.join(os.tmpdir(), LLM_WORKDIR_BASENAME, '.last-transcript-prune');
    const last = fs.statSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (now >= last && now - last < HOUR_MS) return;
    try { fs.writeFileSync(marker, new Date(now).toISOString()); } catch { /* then it is done more often */ }
    for (const folder of fs.readdirSync(getProjectsDir(), { withFileTypes: true })) {
      if (!folder.isDirectory() || !`-${folder.name}`.endsWith(`-${LLM_WORKDIR_BASENAME}`)) continue;
      const dir = path.join(getProjectsDir(), folder.name);
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        try {
          // The folder may be that of a project called …-memory-bank-llm: the transcript says where its session ran.
          if (!name.endsWith('.jsonl') || !isOld(file) || !RAN_IN_WORKDIR.test(fs.readFileSync(file, 'utf8'))) continue;
          fs.unlinkSync(file);
          const summary = file.replace(/\.jsonl$/, '-summary.txt');
          if (isOld(summary)) fs.unlinkSync(summary);
        } catch { /* the next hour's turn */ }
      }
      try { fs.rmdirSync(dir); } catch { /* not empty */ }
    }
  } catch { /* no call fails for want of this */ }
}
const RAN_IN_WORKDIR = new RegExp(`"cwd":"[^"]*[\\\\/]${LLM_WORKDIR_BASENAME}"`);

/**
 * Bounds of one question to the model. With every retry and every wait it takes less time than a claim on a session
 * lasts without being renewed (CLAIM_LEASE_MINUTES; test/llm.test.ts adds them up).
 */
export const CALL_LIMIT_MS = 240_000; // configurable-ok
export const MAX_RETRIES = 5; // configurable-ok
export const MAX_BACKOFF_MS = 30_000; // configurable-ok
const MAX_BACKOFF_BASE_MS = 5_000; // configurable-ok

/** The wait after the n-th failure, counted from 0: 500 ms, three times as long each time. */
export const backoffMs = (n: number): number =>
  Math.min(boundedCount(process.env.MEMORY_BANK_LLM_RETRY_BASE_MS?.trim(), 500, MAX_BACKOFF_BASE_MS) * 3 ** n, MAX_BACKOFF_MS);

/**
 * Options of the client for an API key, from the environment of the call. The SDK would read what is missing here from
 * the environment of this process, which in a shared server is not the calling session's.
 */
export function fallbackClientOptions(
  apiKey: string, llmEnv: Readonly<Record<string, string | undefined>>, ownBaseUrl: string | undefined,
): { apiKey: string; authToken: string | null; baseURL?: string; defaultHeaders: Record<string, string> } {
  const baseURL = ownBaseUrl || llmEnv.ANTHROPIC_BASE_URL;
  const headers = (llmEnv.ANTHROPIC_CUSTOM_HEADERS ?? '').split('\n').filter((line) => line.includes(':'))
    .map((line) => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()]);
  return { apiKey, authToken: llmEnv.ANTHROPIC_AUTH_TOKEN ?? null, ...(baseURL ? { baseURL } : {}), defaultHeaders: Object.fromEntries(headers) };
}

/** Loaded with the first question: most of the processes that might ask never do, and it takes longer than all they do instead. */
let sdk: Promise<typeof import('@anthropic-ai/claude-agent-sdk')> | undefined;

interface Question {
  system: string;
  text: string;
  maxTokens: number;
  /** The settings of the session a shared server asks for. A process of its own has them in its environment. */
  childEnv?: Readonly<Record<string, string>> | null;
  /** Instead of MEMORY_BANK_FACT_MODEL. */
  model?: string;
}

/** Ask through the Agent SDK (the subscription of the user's Claude Code) or, when that fails and there is a key, the API. */
async function askOnce({ system, text, maxTokens, childEnv, model: wanted }: Question, stop: AbortController): Promise<string> {
  const model = wanted || process.env.MEMORY_BANK_FACT_MODEL?.trim() || DEFAULT_LLM_MODEL;
  const own: Record<string, string | undefined> = process.env;
  const llmEnv = childEnv ? { ...own, ...childEnv } : own;
  let result: SDKResultMessage | undefined;
  let refusal: LlmRefusalError | undefined;
  try {
    const { query } = await (sdk ??= import('@anthropic-ai/claude-agent-sdk'));
    for await (const message of query({
      prompt: `${system}\n\n${text}`,
      options: {
        model, max_tokens: maxTokens, systemPrompt: system, maxTurns: 1, ...ISOLATED_QUERY_OPTIONS, cwd: llmWorkdir(), abortController: stop,
        ...(childEnv ? { env: llmEnv } : {}),
      } as object,
    })) {
      if (message.type === 'system' && message.subtype === 'model_refusal_no_fallback') {
        refusal = new LlmRefusalError(message.api_refusal_category ?? null);
      }
      if (message.type === 'system' && message.subtype === 'model_refusal_fallback') {
        console.error(`callHaiku: ${message.original_model} refused; answered by ${message.fallback_model}`);
      }
      if (message.type === 'result') {
        result = message;
        break;
      }
    }
  } catch (error) {
    noteSdkFailure(error, 'memory-bank llm');
    const apiKey = llmEnv.ANTHROPIC_API_KEY || process.env.MEMORY_BANK_API_TOKEN;
    if (!apiKey || stop.signal.aborted) throw error;
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const response = await new Anthropic(fallbackClientOptions(apiKey, llmEnv, process.env.MEMORY_BANK_API_BASE_URL)).messages.create({
      model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: text }],
      // Thinking counts towards max_tokens, which is sized for the answer. Larger models do not let it be turned off.
      ...(model === DEFAULT_LLM_MODEL ? { thinking: { type: 'disabled' as const } } : {}),
    }, { signal: stop.signal });
    if (response.stop_reason === 'refusal') throw new LlmRefusalError(response.stop_details?.category ?? null);
    const answer = response.content.find((block) => block.type === 'text')?.text ?? '';
    if (response.stop_reason === 'max_tokens') {
      console.error(`callHaiku: ${model} hit max_tokens (${maxTokens}) — ${answer ? 'answer cut off' : 'no answer text'}`);
    }
    return answer;
  }
  // Judged out here: thrown in there, a refusal or an error turn would be asked again with the key.
  if (refusal || result?.stop_reason === 'refusal') throw refusal ?? new LlmRefusalError();
  if (result && 'errors' in result) throw new Error(`Agent SDK turn ended with ${result.subtype}: ${result.errors.join('; ')}`);
  if (result?.is_error) throw new Error(result.result || 'Agent SDK turn ended with an error');
  return result?.result ?? '';
}

/** One attempt, given up after CALL_LIMIT_MS even if the SDK does not listen. */
async function askInTime(question: Question): Promise<string> {
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`LLM call timed out after ${CALL_LIMIT_MS / 1000} s`));
      stop.abort();
    }, CALL_LIMIT_MS);
  });
  try { return await Promise.race([askOnce(question, stop), late]); } finally { clearTimeout(timer); }
}

/**
 * Ask the model. What comes back has text in it; everything else is thrown, after two more attempts
 * (MEMORY_BANK_LLM_RETRIES) unless the request itself was refused.
 */
export async function callHaiku(
  systemPrompt: string, userMessage: string, maxTokens: number = 2048, opts: Pick<Question, 'childEnv' | 'model'> = {},
): Promise<string> {
  const attempts = 1 + boundedCount(process.env.MEMORY_BANK_LLM_RETRIES?.trim(), 2, MAX_RETRIES);
  for (let n = 1; ; n++) {
    try {
      const answer = await askInTime({ system: systemPrompt, text: userMessage, maxTokens, ...opts });
      if (answer.trim()) return answer;
      throw new EmptyLlmResponseError(`LLM returned an empty response (attempt ${n}/${attempts})`);
    } catch (error) {
      if (n >= attempts || classifyLlmError(error) === 'deterministic') throw error;
      console.error(`callHaiku: attempt ${n}/${attempts} failed (${messageOf(error)}) — retrying`);
    }
    const pause = backoffMs(n - 1);
    await new Promise((resolve) => { setTimeout(resolve, pause); });
  }
}

/**
 * The JSON of a reply, null when there is none. With 'array', a list that came wrapped in an object is taken out of it,
 * unless it is empty and the object says something else besides: such an object is itself the answer.
 */
export function parseJsonResponse<T>(text: string, expect?: 'array'): T | null {
  const value = jsonIn(text);
  if (value === undefined) {
    console.error('parseJsonResponse: no JSON found in LLM response:', head(text, 200));
    return null;
  }
  if (expect === 'array' && !Array.isArray(value)) {
    const fields = Object.values(value);
    const lists = fields.filter(Array.isArray);
    if (lists.length === 1 && (lists[0].length > 0 || fields.length === 1)) return lists[0] as T;
    console.error(`parseJsonResponse: expected a JSON array, got an object with ${lists.length} array fields:`, head(text, 200));
  }
  return value as T;
}

/** A bracket with what JSON has after one. What people put in brackets seldom looks like it. */
const VALUE_START = /\[(?=\s*(?:[[{"\d\]-]|true|false|null))|\{(?=\s*["}])/g;

/**
 * The whole reply, or the first value in its ```json block or in its text that reads as an answer. A fence in the middle
 * of a line may be one that a string of the answer quotes.
 */
function jsonIn(reply: string): object | undefined {
  const whole = objectOf(reply);
  if (whole) return whole;
  const block = reply.search(/^[ \t]*```json/m);
  let from = Math.max(0, block);
  for (const { index } of reply.matchAll(VALUE_START)) {
    if (index < from) continue;
    from = endOfValue(reply, index);
    if (from < 0) return undefined; // the reply was cut off in the middle of it
    const value = objectOf(reply.slice(index, from));
    if (value && (block >= 0 || !Array.isArray(value) || isListOfAnswers(value, reply, index, from))) return value;
  }
  return undefined;
}

function objectOf(json: string): object | undefined {
  try {
    const value = JSON.parse(json, (_, part: unknown) => (typeof part === 'string' ? asStored(part) : part)) as unknown;
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/** In running text "[1]" and "[ ]" are marks. A list is an answer when it holds objects, has lines of its own, or is an empty one that ends the reply. */
function isListOfAnswers(list: unknown[], reply: string, start: number, end: number): boolean {
  const before = reply.slice(0, start).split('\n').at(-1)!;
  const after = reply.slice(end);
  return list.some((item) => typeof item === 'object' && item) || (!before.trim() && !after.split('\n')[0].trim())
    || (reply.slice(start, end) === '[]' && /^[\s.`]*$/.test(after));
}

/** Behind the bracket that closes the one at `start`, or -1. Brackets in strings are text. */
function endOfValue(text: string, start: number): number {
  let depth = 0;
  for (let i = start, inString = false; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && inString) i++;
    else if (c === '"') inString = !inString;
    else if (inString) continue;
    else if (c === '[' || c === '{') depth++;
    else if ((c === ']' || c === '}') && --depth === 0) return i + 1;
  }
  return -1;
}
