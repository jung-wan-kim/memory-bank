/**
 * A hook's input: stdin to its end, or what has arrived after `timeoutMs`. Decoded as a stream, so that a character
 * cut in two by a chunk stays whole. A stdin that nobody closes does not keep the hook from ending.
 */
export function readHookInput(stream, timeoutMs) {
    return new Promise((resolve) => {
        if (stream.isTTY)
            return resolve('');
        let text = '';
        const done = () => {
            clearTimeout(timer);
            stream.unref?.();
            resolve(text);
        };
        const timer = setTimeout(done, timeoutMs);
        stream.setEncoding('utf8');
        stream.on('data', (chunk) => { text += chunk; });
        stream.on('end', done);
        stream.on('error', done);
    });
}
