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
 * A record of a transcript as the message it is. One that is sent while Claude is at work, and that the running turn takes
 * in, gets no `user` line: Claude Code writes it down as an attachment. The notices of background tasks come in the same
 * way, and nobody said them. Every other record stays what it is.
 */
export declare function asMessage(record: any): any;
/**
 * The turns of a transcript that have an answer. One that came while the agent was at work counts without one too, and so
 * does the one it cut short: what is said after both answers both. `from`: begin at that line, the one of a message that
 * begins a turn (ParseObserver.turnStart). Nothing goes over from one turn to the next, so they are the same as when the
 * whole file is read. A message without a time gets the one the file was last written at.
 */
export declare function parseConversation(filePath: string, projectName: string, archivePath: string, observer?: ParseObserver, from?: LinePosition): Promise<ConversationExchange[]>;
/** The turns of a file and the project it belongs to, which is the folder it is in. */
export declare function parseConversationFile(filePath: string): Promise<{
    project: string;
    exchanges: ConversationExchange[];
}>;
