// `node --import <this file>`: a program of the repository runs with stand-ins for the two models it may ask.
//  - the Agent SDK answers MB_TEST_ANSWER to everything (or fails with MB_TEST_FAILURE), after MB_TEST_DELAY_MS if
//    that is set, and writes what it was asked to MB_TEST_ASKED, one JSON line per question; no CLI is started and
//    nothing leaves the machine
//  - dist/embeddings.js is test/kit/embeddings.ts, which makes vectors from words
import { registerHooks } from 'node:module';

const here = (file) => new URL(file, import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@anthropic-ai/claude-agent-sdk') return { url: here('./agent-sdk.mjs'), shortCircuit: true };
    if (specifier.endsWith('/src/embedding-version.js')) return { url: here('../../dist/embedding-version.js'), shortCircuit: true };
    const found = next(specifier, context);
    return found.url.endsWith('/dist/embeddings.js') ? { url: here('./embeddings.ts'), shortCircuit: true } : found;
  },
});
