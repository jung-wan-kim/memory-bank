import { type LinePosition } from './archive-lines.js';
import type { ConversationExchange } from './types.js';
/** What can be told about a transcript in the one pass over it. */
export interface ParseObserver {
    /** The text of every user message, answered or not - never what a tool returned. */
    userText?: (text: string) => void;
    /** The place of every message that begins a turn, answered or not. */
    turnStart?: (position: LinePosition) => void;
}
/**
 * The turns of a transcript that have an answer. `from`: begin at that line, the one of a message that begins a turn
 * (ParseObserver.turnStart). Nothing goes over from one turn to the next, so they are the same as when the whole file
 * is read. A message without a time gets the one the file was last written at.
 */
export declare function parseConversation(filePath: string, projectName: string, archivePath: string, observer?: ParseObserver, from?: LinePosition): Promise<ConversationExchange[]>;
/** The turns of a file and the project it belongs to, which is the folder it is in. */
export declare function parseConversationFile(filePath: string): Promise<{
    project: string;
    exchanges: ConversationExchange[];
}>;
