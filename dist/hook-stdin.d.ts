/**
 * A hook's input: stdin to its end, or what has arrived after `timeoutMs`. Decoded as a stream, so that a character
 * cut in two by a chunk stays whole. A stdin that nobody closes does not keep the hook from ending.
 */
export declare function readHookInput(stream: NodeJS.ReadableStream & {
    isTTY?: boolean;
    unref?: () => void;
}, timeoutMs: number): Promise<string>;
