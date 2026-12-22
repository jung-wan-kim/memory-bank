import type { ConversationExchange } from './types.js';
type Turn = Pick<ConversationExchange, 'userMessage' | 'assistantMessage'>;
/** The turns as the model gets them. When they are too long together, each message is cut to its share. */
export declare function formatConversationText(turns: readonly Turn[]): string;
/**
 * Written as the summary of a conversation that the model declines to summarize: without a file it would be asked again
 * by every sync. Any other failure throws and leaves nothing, so that the conversation is tried again.
 */
export declare const REFUSED_SUMMARY = "[No summary: the model declined to summarize this conversation.]";
/** The summary of a conversation. Throws when there is none now but may be one later. */
export declare function summarizeConversation(turns: readonly Turn[]): Promise<string>;
export {};
