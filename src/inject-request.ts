import { hostSkipReason } from './inject-host-skip.js';
import { appendInjectLog, type InjectLogEntry } from './inject-log.js';
import type { HookInput } from './inject-protocol.js';
import { injectionQuery } from './prompt-gate.js';

/** What the hook is asked: the prompt and whose it is. `skip`: why nobody searches for it, null when somebody does. */
export interface PromptRequest {
  prompt: string;
  project: string;
  sessionId: string;
  /** The file the host writes the session to, '' when it says none. */
  transcript: string;
  /** 'claude-code', 'codex' or 'manual', or what MEMORY_BANK_CLIENT says. */
  client: string;
  entrypoint?: string;
  skip: string | null;
}

type Fields = Record<string, unknown>;

/** The object a text is in JSON, or null. */
function objectIn(text: string): Fields | null {
  try {
    const value: unknown = JSON.parse(text.trim());
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : null;
  } catch {
    return null;
  }
}
const textOf = (value: unknown): string => String(value ?? '');

/**
 * The prompt comes in the envelope of the host on stdin, as plain text on stdin, or in USER_PROMPT: by hand as text,
 * from the Codex wrapper as the whole envelope. An envelope says whose prompt it is before the environment does.
 */
export function readRequest({ stdin, env: hookEnv, cwd }: HookInput): PromptRequest {
  const sent = objectIn(stdin) ?? { prompt: stdin };
  let prompt = textOf(sent.prompt);
  let wrapped: Fields = {};
  let isOtherEvent = false;
  if (!prompt) {
    prompt = hookEnv.USER_PROMPT ?? '';
    const envelope = objectIn(prompt);
    if (envelope && 'hook_event_name' in envelope) {
      isOtherEvent = envelope.hook_event_name !== 'UserPromptSubmit' || typeof envelope.prompt !== 'string';
      if (!isOtherEvent) {
        wrapped = envelope;
        prompt = textOf(envelope.prompt);
      }
    }
  }
  const field = (name: string): string => textOf(sent[name]) || textOf(wrapped[name]);
  const host = field('turn_id') ? 'codex' : field('transcript_path') ? 'claude-code' : 'manual';
  const request = {
    prompt,
    project: field('cwd') || hookEnv.CWD || cwd,
    sessionId: field('session_id') || hookEnv.SESSION_ID || '',
    transcript: field('transcript_path'),
    client: (hookEnv.MEMORY_BANK_CLIENT || host).slice(0, 40),
    entrypoint: hookEnv.CLAUDE_CODE_ENTRYPOINT?.slice(0, 40) || undefined,
  };
  return { ...request, skip: isOtherEvent ? 'hook-envelope' : injectionQuery(prompt).reason ?? hostSkipReason(request, hookEnv) };
}

/** The line in the log of a prompt nobody searches for. */
export function logSkipped(request: PromptRequest, { req_id, client_impl }: Pick<InjectLogEntry, 'req_id' | 'client_impl'>): void {
  const { prompt, project, sessionId, client, entrypoint, skip } = request;
  appendInjectLog({
    status: 'skipped', reason: skip ?? undefined, project, prompt_len: prompt.length, via: 'client',
    has_session: sessionId !== '', client, entrypoint, req_id, client_impl,
  });
}
