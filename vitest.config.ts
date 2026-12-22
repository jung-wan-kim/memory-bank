import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vitest/config';

/**
 * `MUTANT=<file>#<id>` runs the tests on code with a mistake put back: the entry `id` of test/mutants/<file>.json says
 * in which source file which text becomes which (scripts/mutants.mjs goes through all of them).
 */
function mutant(name: string): Plugin {
  const [file, id] = name.split('#');
  const { source, from, to } = JSON.parse(readFileSync(`test/mutants/${file}.json`, 'utf8')).find((m: { id: string }) => m.id === id);
  return {
    name: 'mutant',
    enforce: 'pre',
    transform(code, path) {
      if (!path.split('?')[0].endsWith(`/${source}`)) return undefined; // a test may import a program again as `x.ts?run=2`
      if (code.split(from).length !== 2) throw new Error(`${name}: the text to replace is not there exactly once`);
      return code.replace(from, () => to);
    },
  };
}

export default defineConfig({
  plugins: process.env.MUTANT ? [mutant(process.env.MUTANT)] : [],
  // A script that a test runs in its own process gets the sources as they are, not as they were built last.
  resolve: { alias: [{ find: /^(\.\.\/)+dist\/([\w-]+)\.js$/, replacement: fileURLToPath(new URL('./src/$2.ts', import.meta.url)) }] },
  test: {
    globals: true,
    environment: 'node',
    // What a test fakes ends with it, so that no file has to say so (the clock: test/setup.ts).
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    include: ['test/**/*.test.ts'],
    // Every test file starts isolated from the developer's real config dir,
    // Claude account and LLM endpoint (see test/setup.ts).
    setupFiles: ['test/setup.ts'],
    testTimeout: 30000, // 30 seconds for embedding/indexing tests
    // Hooks get the same budget as tests: some copy a whole install or start a server while the other test files keep every
    // processor busy, and on a computer with much to do that took longer than the ten seconds vitest gives them.
    hookTimeout: 30000,
  },
});
