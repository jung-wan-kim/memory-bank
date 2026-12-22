#!/usr/bin/env node
/**
 * Is dist/ what the sources build to? The tests run what is in it and an installed plugin is nothing else, so `npm test`
 * asks first (`pretest`) and fails when it is not. Nothing in the project is written: the build goes into a temp folder,
 * with the commands of package.json, and is compared with dist/ byte for byte.
 *
 * The bundle must have modules of this repository in it and no other. One of a package would make its bytes depend on
 * the version that happens to be installed, and carry the path that has on the computer it was built on.
 *
 *   node scripts/check-dist-fresh.mjs [--root <project>]     0: it is · 1: it is not · 2: the sources do not build
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTFILE = '--outfile=dist/mcp-server.js';

/** Run a build tool of this repository in the project, or throw with what it said. */
function run(root, tool, args) {
  const { status, error, stdout, stderr } = spawnSync(path.join(REPO, 'node_modules', '.bin', tool), args, { cwd: root, encoding: 'utf8' });
  if (status !== 0) throw new Error(`${tool} failed: ${error?.message ?? `${stdout}${stderr}`.trim()}`);
}

/** The files of a folder with what is in them. */
const contentsOf = (folder) => new Map(!fs.existsSync(folder) ? [] : fs.readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).map((file) => [path.relative(folder, file), fs.readFileSync(file)]));

function build(root, out) {
  const [bundler, ...bundle] = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.bundle.split(/\s+/);
  if (bundler !== 'esbuild' || !bundle.includes(OUTFILE)) throw new Error(`package.json "bundle" is not esbuild with ${OUTFILE}`);
  run(root, 'tsc', ['-p', path.join(root, 'tsconfig.json'), '--outDir', out]);
  const meta = path.join(out, '..', 'meta.json');
  run(root, 'esbuild', [...bundle.map((arg) => (arg === OUTFILE ? `--outfile=${path.join(out, 'mcp-server.js')}` : arg)), `--metafile=${meta}`, '--log-level=warning']);
  const inputs = Object.keys(JSON.parse(fs.readFileSync(meta, 'utf8')).inputs);
  const foreign = inputs.filter((file) => file.startsWith('..') || file.split(/[\\/]/).includes('node_modules'));
  return { built: contentsOf(out), foreign };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-bank-dist-check-'));
try {
  const [option, value, ...more] = process.argv.slice(2);
  if (option && (option !== '--root' || !value || more.length > 0)) throw new Error('usage: check-dist-fresh.mjs [--root <project>]');
  const root = path.resolve(value ?? REPO);
  const { built, foreign } = build(root, path.join(tmp, 'dist'));
  const there = contentsOf(path.join(root, 'dist'));
  const wrong = {
    'differs from a build of the sources': [...built].filter(([name, bytes]) => there.has(name) && !bytes.equals(there.get(name))),
    'missing in dist/': [...built].filter(([name]) => !there.has(name)),
    'without a source any more (remove it)': [...there].filter(([name]) => !built.has(name)),
    'in the bundle, but not of this repository': foreign.map((name) => [name]),
  };
  const lines = Object.entries(wrong).filter(([, files]) => files.length > 0)
    .map(([what, files]) => `  ${what} (${files.length}): ${files.slice(0, 20).map(([name]) => name).join(', ')}`);
  if (lines.length > 0) {
    console.error(['check-dist-fresh: dist/ is stale — run `npm run build`', ...lines].join('\n'));
    process.exitCode = 1;
  } else console.log(`check-dist-fresh: the ${built.size} files of dist/ are what the sources build to`);
} catch (error) {
  console.error(`check-dist-fresh: ${error.message}`);
  process.exitCode = 2;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
