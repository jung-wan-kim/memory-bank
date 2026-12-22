import { isWorkerPromptMessage } from './paths.js';

/**
 * Turns that no person wrote and no search should return: the one a sub-agent is warmed up with, and the prompts of
 * another plugin that watches sessions. They are known by the whole text and by its beginning, so that what a person
 * writes about them stays. pollution-predicate.ts and search.ts say the same in SQL (test/noise.test.ts).
 */
export const WARMUP_MESSAGE = 'Warmup';
export const OBSERVER_PROMPT_PREFIX = '<observed_from_primary_session>';

export function isNoiseExchange(userMessage: string | null | undefined, isSidechain: boolean | number | null | undefined): boolean {
  if (!userMessage) return false;
  return (Boolean(isSidechain) && userMessage === WARMUP_MESSAGE) || userMessage.startsWith(OBSERVER_PROMPT_PREFIX);
}

/** Whether a turn goes into the index: neither noise nor a prompt of this plugin's own workers. */
export const shouldIndexExchange = ({ userMessage, isSidechain }: { userMessage: string; isSidechain?: boolean | number | null }): boolean =>
  !isWorkerPromptMessage(userMessage) && !isNoiseExchange(userMessage, isSidechain);
