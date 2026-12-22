export declare function formatConversationAsMarkdown(jsonl: string): string;
/** Most characters one `read` call returns (the line that says how to go on comes on top). */
export declare const READ_MAX_OUTPUT_CHARS = 40000;
/** Longest tool input or result `read` shows before clipping it. */
export declare const READ_MAX_BLOCK_CHARS = 2000;
export interface ConversationRangeOptions {
    /** First and last line, from 1, both included: the line numbers search results report. */
    startLine?: number;
    endLine?: number;
    /** Characters to skip of the first message, counted in its Markdown under the same `full`. */
    startChar?: number;
    /** Show tool inputs and results whole. */
    full?: boolean;
    maxChars?: number;
    /** Of the reading session, for dates and numbers; undefined: that of this process. */
    locale?: string;
}
/**
 * The `read` tool: a line range of a conversation as Markdown, read as a stream so the cost follows the range and not
 * the file. What does not fit in one answer ends with a line that names every value of the next call: where the answer
 * stopped between two messages a startLine, inside a message longer than an answer a startChar as well. Following
 * these lines reads any range to its end. A range outside the file is an error, never an empty answer.
 */
export declare function readConversationRange(filePath: string, opts?: ConversationRangeOptions): Promise<string>;
export declare function formatConversationAsHTML(jsonl: string, locale?: string): string;
