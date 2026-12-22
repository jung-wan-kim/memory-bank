#!/usr/bin/env node
/**
 * Does each test notice the mistake it is there for? Every entry of test/mutants/*.json puts one back into the code
 * (vitest.config.ts) and runs the entry's test, which has to fail.
 *
 * An entry: { id, bugs, test, source, from, to }, and `built: true` when the test runs the compiled code - then the
 * mistake is put into a copy of the repository, which is built first.
 *
 * Usage: node scripts/mutants.mjs [<file> ...] [--only <id>] [--jobs <n>]
 */
import { execFile, execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseCliArgs } from '../dist/cli-args.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const names = argv.slice(0, argv.findIndex((a) => a.startsWith('--')) >>> 0);
const { values } = parseCliArgs(argv.slice(names.length), { values: ['--only', '--jobs'] });
const DIR = path.join(REPO, 'test', 'mutants');
const files = names.length > 0 ? names : fs.readdirSync(DIR).map((f) => path.basename(f, '.json')).sort();
const mutants = files.flatMap((file) => JSON.parse(fs.readFileSync(path.join(DIR, `${file}.json`), 'utf8')).map((m) => ({ ...m, file })))
  .filter((m) => !values['--only'] || m.id === values['--only']);

/** A copy of the repository with the mistake in it, built. */
function builtCopy({ source, from, to, id }) {
  const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mb-mutant-')), 'repo');
  execFileSync('cp', [...(process.platform === 'darwin' ? ['-cR'] : ['-R']), REPO, copy]);
  const code = fs.readFileSync(path.join(copy, source), 'utf8');
  if (code.split(from).length !== 2) throw new Error(`${id}: the text to replace is not there exactly once`);
  fs.writeFileSync(path.join(copy, source), code.replace(from, () => to));
  if (source.startsWith('src/')) for (const build of ['npx tsc --noCheck -p .', 'npm run -s bundle']) execSync(build, { cwd: copy, stdio: 'ignore' });
  return copy;
}

/** 'noticed', or what went wrong instead. */
async function judge(mutant) {
  let cwd = REPO;
  try {
    if (mutant.built) cwd = builtCopy(mutant);
    await promisify(execFile)('npx', ['vitest', 'run', mutant.test, '--maxWorkers=1', '--reporter=json', ...(mutant.name ? ['-t', mutant.name] : [])], {
      cwd, maxBuffer: 1 << 26, env: { ...process.env, ...(mutant.built ? {} : { MUTANT: `${mutant.file}#${mutant.id}` }) },
    });
    return 'NOT NOTICED';
  } catch (error) {
    const report = /\{"numTotalTestSuites".*/s.exec(error.stdout ?? '');
    // A run that ended without one failed test says nothing: the mistake broke the run, not a property.
    if (!report) return `NO RESULT ${String(error.stderr || error.message).trim().split('\n').slice(0, 3).join(' ')}`;
    const { numFailedTests, testResults } = JSON.parse(report[0]);
    return numFailedTests > 0 ? 'noticed' : `NO RESULT ${testResults[0]?.message.split('\n')[0]}`;
  } finally {
    if (cwd !== REPO) fs.rmSync(path.dirname(cwd), { recursive: true, force: true });
  }
}

const queue = [...mutants];
let missed = 0;
await Promise.all(Array.from({ length: Number(values['--jobs'] ?? 3) }, async () => {
  for (let m; (m = queue.shift());) {
    const result = await judge(m);
    if (result !== 'noticed') missed++;
    console.log(`${result === 'noticed' ? 'ok  ' : 'FAIL'} ${m.file}#${m.id} (${m.bugs.join(', ')})${result === 'noticed' ? '' : ` — ${result}`}`);
  }
}));
console.log(`${mutants.length - missed} of ${mutants.length} mistakes noticed`);
process.exitCode = missed ? 1 : 0;
