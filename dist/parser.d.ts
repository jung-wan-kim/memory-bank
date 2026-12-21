import { ConversationExchange } from './types.js';
import { type LinePosition } from './archive-lines.js';
/** Optional taps on the single pass parseConversation makes over the file. */
export interface ParseObserver {
    /**
     * Called with the text of EVERY user message (string content or its text
     * blocks — never tool results), including ones that end up in no exchange
     * because no assistant message follows them.
     */
    userText?: (text: string) => void;
    /** Called for every message that begins a turn, answered or not, with the place of its line. */
    turnStart?: (position: LinePosition) => void;
}
/**
 * The exchanges of a transcript. `from`: begin at that line instead of the first - the line of a message that
 * begins a turn (ParseObserver.turnStart). Nothing carries over from one turn to the next, so the exchanges
 * from there on are the ones a parse of the whole file returns.
 */
export declare function parseConversation(filePath: string, projectName: string, archivePath: string, observer?: ParseObserver, from?: LinePosition): Promise<ConversationExchange[]>;
/**
 * Convenience function to parse a conversation file
 * Extracts project name from the file path and returns exchanges with metadata
 */
export declare function parseConversationFile(filePath: string): Promise<{
    project: string;
    exchanges: ConversationExchange[];
}>;
