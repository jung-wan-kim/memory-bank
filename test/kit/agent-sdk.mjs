// Stand-in for @anthropic-ai/claude-agent-sdk (test/kit/child.mjs).
import fs from 'node:fs';

export function query({ prompt, options }) {
  fs.appendFileSync(process.env.MB_TEST_ASKED, `${JSON.stringify({ prompt, options })}\n`);
  return {
    async *[Symbol.asyncIterator]() {
      await new Promise((resolve) => { setTimeout(resolve, Number(process.env.MB_TEST_DELAY_MS ?? 0)); });
      if (process.env.MB_TEST_FAILURE) throw new Error(process.env.MB_TEST_FAILURE);
      yield { type: 'result', subtype: 'success', result: process.env.MB_TEST_ANSWER ?? '' };
    },
  };
}
