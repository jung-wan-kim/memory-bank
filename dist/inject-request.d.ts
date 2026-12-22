import { type InjectLogEntry } from './inject-log.js';
import type { HookInput } from './inject-protocol.js';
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
/**
 * The prompt comes in the envelope of the host on stdin, as plain text on stdin, or in USER_PROMPT: by hand as text,
 * from the Codex wrapper as the whole envelope. An envelope says whose prompt it is before the environment does.
 */
export declare function readRequest({ stdin, env: hookEnv, cwd }: HookInput): PromptRequest;
/** The line in the log of a prompt nobody searches for. */
export declare function logSkipped(request: PromptRequest, { req_id, client_impl }: Pick<InjectLogEntry, 'req_id' | 'client_impl'>): void;
