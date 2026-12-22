import { hostSkipReason } from './inject-host-skip.js';
import { appendInjectLog } from './inject-log.js';
import { injectionQuery } from './prompt-gate.js';
/** The object a text is in JSON, or null. */
function objectIn(text) {
    try {
        const value = JSON.parse(text.trim());
        return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
    }
    catch {
        return null;
    }
}
const textOf = (value) => String(value ?? '');
/**
 * The prompt comes in the envelope of the host on stdin, as plain text on stdin, or in USER_PROMPT: by hand as text,
 * from the Codex wrapper as the whole envelope. An envelope says whose prompt it is before the environment does.
 */
export function readRequest({ stdin, env: hookEnv, cwd }) {
    const sent = objectIn(stdin) ?? { prompt: stdin };
    let prompt = textOf(sent.prompt);
    let wrapped = {};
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
    const field = (name) => textOf(sent[name]) || textOf(wrapped[name]);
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
export function logSkipped(request, { req_id, client_impl }) {
    const { prompt, project, sessionId, client, entrypoint, skip } = request;
    appendInjectLog({
        status: 'skipped', reason: skip ?? undefined, project, prompt_len: prompt.length, via: 'client',
        has_session: sessionId !== '', client, entrypoint, req_id, client_impl,
    });
}
