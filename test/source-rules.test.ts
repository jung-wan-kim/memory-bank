import { describe, expect, it } from 'vitest';
import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { DETACHED } from '../src/proc.js';
import { serverEnvKind } from '../src/shared-identity.js';
import { machine, REPO, runNode } from './kit/world.js';

/**
 * What code may not do because of where it runs. A shared server is one process for many sessions and belongs to none of
 * them: with its own directory, environment or language it would answer one session with what is another's. That shows in
 * no test of a single call, so the text of every module a server can load is checked.
 */
const linesOf = (file: string): string[] => fs.readFileSync(path.join(REPO, file), 'utf8').split('\n');

/** The entry files and all they import, also later, by a path that is written out. */
function loadedBy(...entries: string[]): string[] {
  const files = new Set(entries);
  for (const file of files) {
    for (const [, target] of linesOf(file).join('\n').matchAll(/(?:\bfrom|\bimport)\s*\(?\s*'(\.[^']+)\.js'/g)) {
      files.add(path.join(path.dirname(file), `${target}.ts`));
    }
  }
  return [...files].sort();
}

function under(folder: string): string[] {
  const names = fs.existsSync(path.join(REPO, folder)) ? fs.readdirSync(path.join(REPO, folder), { recursive: true, encoding: 'utf8' }) : [];
  return names.filter((name) => /\.(ts|js|mjs|cjs)$/.test(name)).map((name) => path.join(folder, name));
}

const SERVER = loadedBy('src/shared-server.ts', 'src/inject-daemon.ts');
const SESSION_ONLY = ['src/own-cwd.ts', 'src/relay.ts', 'src/supervisor.ts', 'src/mcp-server.ts', 'src/stdio-server.ts'];

/** Lines that break the rule, lines that do not, and the files that may, each with the reason. */
type Rule = [rule: string, pattern: RegExp, breaks: string[], fine: string[], except?: Record<string, string>];
const RULES: Rule[] = [
  ['asks for the working directory of its process', /\bprocess\.(cwd|chdir)\s*\(/, ['const here = process.cwd();', 'process.chdir(dir)'], ['ctx.cwd']],
  ['resolves a path against that directory', /\bpath\.resolve\((?:[^(),]|\([^()]*\))*\)/, ['path.resolve(file)', 'path.resolve(os.homedir())'],
    ['path.resolve(base, file)'], {
    'src/read-guard.ts': 'an absolute path, or one that was made absolute',
    'src/test-guard.ts': 'settings of the server: a relative one was made absolute before the server started',
  }],
  ['starts a process', /'(node:)?(child_process|worker_threads|cluster)'/, ["import { spawn } from 'node:child_process';"], ["import net from 'node:net';"], {
    'src/proc.ts': 'ps, with an environment of its own, and the workers, which are of its own index',
    'src/node-abi.ts': 'a server only reads an error with it',
  }],
  ['asks a model', /'@anthropic-ai\//, ["import { query } from '@anthropic-ai/claude-agent-sdk';"], [], { 'src/llm.ts': 'with the settings of the call' }],
  ['reads the LLM settings of a session', /\.childEnv\b/, ['spawn(program, { env: ctx.childEnv })'], ['sessionLlmEnv(ctx)'], {
    'src/session-context.ts': 'the one check that all of them arrived',
    'src/llm.ts': 'uses what was checked',
  }],
  ['uses the whole environment of its process', /\bprocess\.env(?![.[\w])|\b(process\.)?env\[(?!')/,
    ['spawn(program, { env: process.env })', 'process.env[name]'], ['process.env.HOME', "env['HOME']"], {
      'src/inject-host-skip.ts': 'reads names of it', 'src/paths.ts': 'reads names of it', 'src/test-guard.ts': 'reads names of it',
      'src/shared-identity.ts': 'picks by kind', 'src/shared-server.ts': 'works out which server it is', 'src/node-abi.ts': 'not in a server',
      'src/llm.ts': 'what a session declared goes on top',
    }],
  ['writes or orders in the language of its process', /\.toLocale\w*\(\s*\)|\.localeCompare\(\s*[^(),]+\s*\)|\bIntl\.\w+\(\s*\)/,
    ['date.toLocaleString()', 'a.localeCompare(b)', 'new Intl.DateTimeFormat().format(0)'], ['date.toLocaleString(locale)', 'a.localeCompare(b, locale)']],
];

describe('no module a server loads', () => {
  it('is missed by these rules, or meant for the process of a session', () => {
    expect(SERVER.length).toBeGreaterThan(40);
    expect(SERVER).toEqual(expect.arrayContaining(['src/search.ts', 'src/server-core.ts', 'src/llm.ts', 'src/inject-core.ts', 'src/avatar-responder.ts']));
    expect(SERVER.filter((file) => SESSION_ONLY.includes(file))).toEqual([]);
  });

  it.each(RULES)('%s', (_, pattern, breaks, fine, except = {}) => {
    expect([breaks.every((line) => pattern.test(line)), fine.some((line) => pattern.test(line))]).toEqual([true, false]);
    const found = SERVER.flatMap((file) => linesOf(file).filter((line) => pattern.test(line)).map((line) => `${file}: ${line.trim()}`));
    expect(found.filter((line) => !Object.hasOwn(except, line.split(':')[0]))).toEqual([]);
    expect(Object.keys(except).filter((file) => !found.some((line) => line.startsWith(`${file}:`))), 'needs no exception any more').toEqual([]);
  });

  it('reads a variable that a server is not started with', () => {
    const read = (text: string): string[] => [...text.matchAll(/\benv(?:\.([A-Z]\w+)|\['([^']+)'\])/g)].map(([, name, quoted]) => name ?? quoted);
    const lost = (names: string[]): string[] => names.filter((name) => !['identity', 'passthrough'].includes(String(serverEnvKind(name))));
    expect(lost(read("process.env.HOME env['SHELL_SECRET'] env.CLAUDE_PROJECT_DIR process.env.ANTHROPIC_BASE_URL env.LANG"))).toEqual([
      'SHELL_SECRET', 'CLAUDE_PROJECT_DIR', 'ANTHROPIC_BASE_URL', 'LANG',
    ]);
    const names = SERVER.flatMap((file) => read(linesOf(file).join('\n')));
    expect(names).toEqual(expect.arrayContaining(['MEMORY_BANK_DB_PATH', 'MEMORY_BANK_CONFIG_DIR', 'TEST_ARCHIVE_DIR']));
    // Whoever starts a server has looked at the switch, so one that runs may read it as "not off"; the backfill is a process of its own.
    expect(lost(names).filter((name) => !/^(MEMORY_BANK_SHARED_SERVER|BACKFILL_\w+)$/.test(name))).toEqual([]);
  });
});

/** What other programs of a user look up in an installed copy: hooks of other agents, a bridge to Slack, an importer of notes. */
const USED_BY_NAME = {
  modules: {
    db: ['initDatabase', 'insertExchange', 'getVecQuant', 'vecParamSql', 'embeddingToVecBlob'], 'fact-db': ['insertFact', 'deactivateFact', 'insertRevision'],
    embeddings: ['initEmbeddings', 'generateEmbedding', 'generateExchangeEmbedding'], 'fact-extractor': ['runFactExtraction'],
    'conversation-guard': ['hasExclusionMarker'], 'session-exclusion': ['isSessionExcluded'], 'sync-export': ['exportForSync'], 'sync-import': ['importFromSync'],
  },
  programs: [
    'cli/memory-bank.js', 'cli/mcp-server-wrapper.js', ...['inject-context.js', 'fact-extract-hook.js', 'fact-consolidate-hook.js', 'fact-consolidate-worker.js',
      'session-start-maintenance.js', 'reembed-worker.js', 'sync-import-hook.js', 'sync-export-hook.js', 'dedupe-exchange-snapshots.mjs'].map((name) => `scripts/${name}`),
  ],
};
it('what programs outside this repository use by name keeps its name', async () => {
  for (const [module, names] of Object.entries(USED_BY_NAME.modules)) {
    const there = await import(path.join(REPO, 'dist', `${module}.js`)) as Record<string, unknown>;
    expect(names.filter((name) => typeof there[name] !== 'function'), module).toEqual([]);
  }
  expect(USED_BY_NAME.programs.filter((file) => !fs.existsSync(path.join(REPO, file)))).toEqual([]);
  machine();
  expect(runNode('scripts/sync-export-hook.js')).toMatchObject({ status: 0, err: '', out: expect.stringMatching(/^sync-export: 0 facts/) });
});

describe('in the whole source', () => {
  it('the process of a session loads modules of node and nothing else: no database, no model, no MCP SDK', () => {
    const bundle = linesOf('dist/mcp-server.js');
    const imported = bundle.flatMap((line) => /^import\s[^'"]*["']([^'"]+)["'];?$/.exec(line)?.[1] ?? []);
    expect(imported.length).toBeGreaterThan(5);
    expect(imported.filter((name) => !isBuiltin(name))).toEqual([]);
    expect(bundle.filter((line) => /^\/\/ .*node_modules\//.test(line))).toEqual([]); // a module that was taken in says where it is from
  });

  it('what runs at every prompt or start of a session loads neither the model nor all that writes, and most of it no database', () => {
    /** Files of this repository and packages that are loaded before the program does anything. */
    const loads = (program: string): string[] => {
      const names = new Set([program]);
      for (const name of names) {
        if (!/^(dist|scripts|cli)\//.test(name)) continue;
        for (const [, what] of linesOf(name).join('\n').matchAll(/^(?:import|export)\b(?:[^'"();=]*\bfrom)?\s*['"]([^'"]+)['"]/gm)) names.add(what.startsWith('.') ? path.join(path.dirname(name), what) : what);
      }
      return ['@xenova/transformers', '@anthropic-ai/claude-agent-sdk', 'dist/llm.js', 'dist/db.js', 'better-sqlite3'].filter((name) => names.has(name));
    };
    expect(loads('dist/server-core.js')).toEqual(expect.arrayContaining(['better-sqlite3', 'dist/db.js'])); // it finds what is there
    const hooks = [...linesOf('hooks/hooks.json').join().matchAll(/scripts\/[\w-]+\.js/g)].map(([name]) => name).concat('scripts/inject-context.js');
    expect(hooks.length).toBeGreaterThan(4);
    for (const program of new Set(hooks)) expect([program, loads(program)]).toEqual([program, /consolidate/.test(program) ? ['better-sqlite3'] : []]); // it reads the facts of the project
  });

  it('every file is the kind of module that its name says, and nothing is loaded with require but the native module that may not fit', () => {
    const files = ['src', 'scripts', 'cli', 'ui', 'bench'].flatMap(under);
    const has = (file: string, what: RegExp): boolean => linesOf(file).some((line) => what.test(line));
    const [common, modules] = [true, false].map((isCommon) => files.filter((file) => file.endsWith('.cjs') === isCommon && !file.endsWith('.min.js')));
    expect(modules.filter((file) => has(file, /\brequire\s*\(|\bcreateRequire\b|\bmodule\.exports\b|\b__(?:dir|file)name\b/))).toEqual(['src/node-abi.ts']);
    expect(common).toEqual(['ui/server.cjs']);
    expect(common.filter((file) => has(file, /^(?:import\s+[\w{*'"]|export\s)/))).toEqual([]);
  });

  it('nothing that a program is given becomes part of a statement: it is bound to one', () => {
    const statements = ['src', 'scripts', 'cli', 'ui', 'bench'].flatMap(under).flatMap((file) =>
      [...linesOf(file).join('\n').matchAll(/\.(?:exec|prepare|pragma)\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g)].map(([call]) => `${file}: ${call}`));
    expect(statements.length).toBeGreaterThan(200);
    expect(statements.filter((call) => /\bprocess\.|\bargv\b|\benv\b/.test(call))).toEqual([]);
  });

  it('where the index is, is worked out in one place, whichever program asks', () => {
    const files = ['src', 'scripts', 'cli', 'ui'].flatMap(under);
    const names = /\benv(?:\.|\[')(?:MEMORY_BANK_CONFIG_DIR|PERSONAL_SUPERPOWERS_DIR|XDG_CONFIG_HOME|MEMORY_BANK_DB_PATH|TEST_DB_PATH)\b/;
    expect(files.filter((file) => linesOf(file).some((line) => names.test(line)))).toEqual(['src/inject-daemon.ts' /* is it asked of the index it has? */, 'src/paths.ts']);
  });

  it('what goes on after the program that started it is started in one place, and shows no window; none needs a tool of the workshop', () => {
    const starts = ['src', 'scripts', 'cli', 'ui'].flatMap(under).flatMap((file) =>
      [...linesOf(file).join('\n').matchAll(/\bspawn(?:Sync)?\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g)].map(([call]) => ({ file, call })));
    expect(starts.length).toBeGreaterThan(10);
    const goingOn = starts.filter(({ call }) => /\bdetached\b/.test(call));
    expect(goingOn.map(({ file }) => file)).toEqual(['src/proc.ts', 'src/relay.ts', 'scripts/version-drift-check.js']); // the shared server, which Windows has not; git, for as long as it is waited for
    expect(goingOn.filter(({ file, call }) => file !== 'src/relay.ts' && !call.includes('windowsHide: true'))).toEqual([]);
    expect(starts.filter(({ file, call }) => file !== 'src/npm.ts' && /['"](npm|npx|tsx|vitest)\b/.test(call))).toEqual([]);
    // Each of them is there, and is on the list by which those of older versions are ended.
    const users = ['src', 'scripts'].flatMap(under).filter((file) => file !== 'src/proc.ts' && linesOf(file).some((line) => /\bstartDetached\b/.test(line)));
    const named = users.flatMap((file) => [...linesOf(file).join('\n').matchAll(/'((?:scripts|dist)\/[\w-]+\.(?:js|sh))'/g)].map(([, program]) => program));
    expect([...new Set(named)].sort()).toEqual([...DETACHED].sort());
    expect(DETACHED.filter((program) => !fs.existsSync(path.join(REPO, program)))).toEqual([]);
  });

  it('every file is text, which a search and a comparison show, unless it is a picture, a film, a sound or a font', () => {
    const names = execFileSync('git', ['-C', REPO, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0')
      .filter((name) => name && fs.existsSync(path.join(REPO, name)) && !/\.(png|jpe?g|gif|ico|webp|mp4|mov|mp3|woff2?|ttf|pdf)$/i.test(name));
    const isText = (bytes: Buffer): boolean => isUtf8(bytes) && !bytes.includes(0);
    expect(names.length).toBeGreaterThan(200);
    expect(names.filter((name) => !isText(fs.readFileSync(path.join(REPO, name))))).toEqual([]);
  });

  it('a fact gets another sentence in one place, which puts the old one into its history, and another category or label does not make it a recent one', () => {
    const writes = ['src', 'scripts', 'cli', 'ui'].flatMap(under).flatMap((file) =>
      [...linesOf(file).join('\n').matchAll(/UPDATE facts\s+SET ([^;]*?)\bWHERE\b/g)].map(([, columns]) => ({ file, columns })));
    expect(writes.length).toBeGreaterThan(20);
    expect(writes.filter(({ columns }) => /\bfact = /.test(columns)).map(({ file }) => file)).toEqual(['src/fact-db.ts']);
    expect(writes.filter(({ columns }) => /\b(ontology_category_id|tags) = [?:]/.test(columns) && /\bupdated_at\b/.test(columns))).toEqual([]);
  });

  it('what a session was shown is noted only after it was shown, and forgotten only after a compaction', () => {
    const files = ['src', 'scripts', 'cli', 'ui', 'hooks'].flatMap(under).filter((file) => file !== 'src/inject-ledger.ts');
    /** Where a name is used, with the lines up to there. */
    const usesOf = (name: RegExp) => files.flatMap((file) => {
      const lines = linesOf(file);
      return lines.flatMap((line, i) => (name.test(line) && !line.startsWith('import') ? [{ file, lines: lines.slice(0, i + 1) }] : []));
    });
    const notes = usesOf(/\bappendLedger\b/);
    expect(notes.length).toBeGreaterThan(1);
    expect(notes.filter(({ lines }) => !/!err\b|\bdelivered\b|await print\(/.test(lines.slice(-3).join('\n')))).toEqual([]);
    const forgets = usesOf(/\bresetLedger\b/);
    expect(forgets.map(({ file }) => file)).toEqual(['scripts/ledger-reset-hook.js']);
    expect(forgets[0].lines.join('\n')).toMatch(/source !== 'compact'\) return/);
    expect(usesOf(/['/]inject-ledger['/]/)).toEqual([]);
  });
});
