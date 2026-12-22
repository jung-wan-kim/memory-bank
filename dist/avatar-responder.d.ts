import type Database from 'better-sqlite3';
import { type LlmErrorClass } from './llm-error-class.js';
import type { AvatarResponse } from './types.js';
/**
 * Why there is no answer. The text that comes with it is a notice, which a caller that shows it has to mark as an error.
 * A question the memory holds nothing about has an answer, and no failure.
 */
export type AvatarFailure = 'login' | 'refusal' | LlmErrorClass;
export type AvatarResult = AvatarResponse & {
    failure?: AvatarFailure;
};
/**
 * Answer a question from the facts, as the user would. `childEnv`: the settings of the session that asks, for its LLM
 * child; without them this process is that session's own.
 */
export declare function askAvatar(db: Database.Database, question: string, project?: string, { childEnv }?: {
    childEnv?: Readonly<Record<string, string>> | null;
}): Promise<AvatarResult>;
