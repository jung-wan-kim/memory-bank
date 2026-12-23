/** What is released, and how it takes the place of older versions on the computers that have it. */
import { describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import * as fc from 'fast-check';
import { z } from 'zod';
import { compareVersions, syncHolderMustEnd } from '../src/version-guard.js';
import { liveApply } from '../scripts/live-apply.js';
import { forAll } from './kit/property.js';
import { putFile, REPO, tempDir } from './kit/world.js';

const read = (file: string): string => fs.readFileSync(path.join(REPO, file), 'utf8');

describe('a version', () => {
  const STAGES = ['alpha', 'beta', 'rc'];
  const anyVersion = fc.record({
    numbers: fc.array(fc.constantFrom(0, 1, 2, 9, 10, 11), { minLength: 1, maxLength: 4 }), stage: fc.option(fc.tuple(fc.constantFrom(...STAGES), fc.constantFrom(1, 2, 10))),
    before: fc.constantFrom('', 'v'), after: fc.constantFrom('', '+build5'),
  }).map(({ numbers, stage, before, after }) => ({
    text: `${before}${numbers.join('.')}${stage ? `-${stage.join('.')}` : ''}${after}`,
    /** In this order they count: the numbers, whether it is the release, and before that how far it is. */
    rank: [...[0, 1, 2, 3].map((i) => numbers[i] ?? 0), stage ? 0 : 1, STAGES.indexOf(stage?.[0] ?? ''), stage?.[1] ?? 0],
  }));
  forAll('is newer than another as its numbers say and not its letters, and a release newer than what was tried out before it', [anyVersion, anyVersion], (a, b) => {
    const differs = a.rank.findIndex((part, i) => part !== b.rank[i]);
    expect(compareVersions(a.text, b.text)).toBe(differs < 0 ? 0 : Math.sign(a.rank[differs] - b.rank[differs]));
  }, { runs: 1000 });

  forAll('that syncs makes way for a newer one at once, and for any other when it has done so for more than six hours', [
    fc.option(anyVersion), anyVersion, fc.nat(720),
  ], (theirs, mine, minutes) => {
    const lock = theirs ? JSON.stringify({ pid: 9, version: theirs.text, startedAt: 0 }) : '36387\n'; // versions up to 1.4.3 left their pid alone
    const isOlder = compareVersions(theirs?.text ?? '0', mine.text) < 0;
    expect(syncHolderMustEnd(lock, minutes * 60_000, mine.text) !== null).toBe(isOlder || minutes > 360);
  }, { runs: 500 });
});

const text = z.string().min(1);
const author = z.strictObject({ name: text, email: text.optional() });
/** What Claude Code takes. It refuses a manifest with another field or type, and reads hooks/hooks.json without being told, so naming it is an error. */
const PLUGIN = z.strictObject({
  name: z.literal('memory-bank'), version: z.string().regex(/^\d+\.\d+\.\d+$/), description: text, author, homepage: z.url(), repository: z.url(), license: text, keywords: z.array(text),
  agents: z.array(z.string().regex(/^\.\/agents\/[\w-]+\.md$/)), commands: z.literal('./commands/'),
  mcpServers: z.strictObject({ 'memory-bank': z.strictObject({ command: z.literal('node'), args: z.tuple([z.literal('${CLAUDE_PLUGIN_ROOT}/cli/mcp-server-wrapper.js')]), env: z.strictObject({}) }) }),
});
const MARKET = z.strictObject({
  name: z.literal('memory-bank-dev'), description: text, owner: author,
  plugins: z.tuple([z.strictObject({ name: z.literal('memory-bank'), description: text, version: text, source: z.literal('./'), author })]),
});
const HOOK = z.strictObject({ type: z.literal('command'), command: text, async: z.literal(true).optional(), timeout: z.int().min(1).max(30).optional() });
const HOOKS = z.strictObject({ hooks: z.record(z.enum(['SessionStart', 'SessionEnd', 'UserPromptSubmit']), z.array(z.strictObject({ matcher: z.string(), hooks: z.array(HOOK).min(1) })).min(1)) });

type Manifests = Record<'pkg' | 'plugin' | 'market', Record<string, unknown>> & { changes: string };
/** What keeps a release from being one: a host that does not take it, or shows another version than there is. */
function faultsOf({ pkg, plugin, market, changes }: Manifests): string[] {
  const versions = [pkg.version, plugin.version, (market.plugins as Array<{ version?: string }> | undefined)?.[0]?.version, /^## \[([^\]]+)\]/m.exec(changes)?.[1]];
  return [
    ...[PLUGIN.safeParse(plugin), MARKET.safeParse(market)].flatMap(({ error }) => error?.issues.map(({ path: at, message }) => `${at.join('.')}: ${message}`) ?? []),
    ...(new Set(versions).size > 1 ? [`versions: ${versions.join(', ')}`] : []),
  ];
}
const manifests = (): Manifests => ({
  pkg: JSON.parse(read('package.json')), plugin: JSON.parse(read('.claude-plugin/plugin.json')), market: JSON.parse(read('.claude-plugin/marketplace.json')), changes: read('CHANGELOG.md'),
});

describe('the manifests', () => {
  it('are what Claude Code takes, name one version, and point at documents that say what they are for', () => {
    expect(faultsOf(manifests())).toEqual([]);
    const commands = fs.readdirSync(path.join(REPO, 'commands')).map((name) => `commands/${name}`);
    for (const file of commands) expect(read(file)).toMatch(new RegExp(`^---\\nname: ${path.basename(file, '.md')}\\ndescription: \\S`));
    for (const file of manifests().plugin.agents as string[]) expect(read(file)).toMatch(/^---\ndescription: \S/);
    const { plugin: { name, repository }, market } = manifests(); // Claude Code has no `/plugin update`: it opens a list and leaves the version as it is
    const toType = [`/plugin marketplace add ${repository}`, `/plugin install ${name}`, `/plugin marketplace update ${market.name}`, `claude plugin marketplace update ${market.name}`, `claude plugin update ${name}@${market.name}`];
    for (const file of ['README.md', 'README-KR.md']) expect(read(file).match(/^(?:\/|claude )plugin .*/gm), file).toEqual(toType);
  });
  const { plugin } = manifests();
  forAll('are refused with any field more, less or of another type, and when a version was left behind', [
    fc.constantFrom('another field', 'none', 'another type', 'pkg', 'plugin', 'market', 'changes'), fc.constantFrom(...Object.keys(plugin)), fc.constantFrom({}, [{}], 7, null), fc.stringMatching(/^[a-z]{3,9}[A-Z]?$/),
  ], (what, field, value, name) => {
    const all = manifests();
    if (what === 'another field') all.plugin[Object.hasOwn(plugin, name) ? 'hooks' : name] = value;
    else if (what === 'none') delete all.plugin[field];
    else if (what === 'another type') all.plugin[field] = value;
    else if (what === 'changes') all.changes = all.changes.replace(/^## \[/m, '## [0.0.1]\n\n## [');
    else if (what === 'market') (all.market.plugins as Array<{ version: string }>)[0].version = '0.0.1';
    else all[what as 'pkg' | 'plugin'].version = '0.0.1';
    expect(faultsOf(all)).not.toEqual([]);
  });
});

/** When a hook runs, which program it is, and whether the session waits for it: what a hook prints is lost unless it does. */
const REGISTERED = [
  ['SessionStart', 'startup|resume', 'scripts/session-start.js', false], ['SessionStart', 'startup|resume', 'scripts/fact-consolidate-hook.js', true], // prints the key facts
  ['SessionStart', 'compact', 'scripts/ledger-reset-hook.js', true], ['SessionEnd', '', 'scripts/fact-extract-hook.js', false],
  ['UserPromptSubmit', '', 'hooks/inject-context.sh', true], // prints the facts for the prompt
] as const;

describe('the hooks', () => {
  const registered = () => Object.entries(HOOKS.parse(JSON.parse(read('hooks/hooks.json'))).hooks)
    .flatMap(([event, groups]) => groups.flatMap(({ matcher, hooks }) => hooks.map((hook) => ({ event, matcher, ...hook }))));
  it('are registered, each once and for its event, and those a session waits for have a limit', () => {
    const programOf = (command: string): string | undefined => /\/([\w-]+\/[\w.-]+)"/.exec(command)?.[1];
    expect(registered().map(({ event, matcher, command, async }) => [event, matcher, programOf(command), !async])).toEqual(REGISTERED);
    expect(registered().filter(({ async, timeout }) => !async && !timeout)).toEqual([]);
    expect(registered().find(({ command }) => command.includes('fact-consolidate'))!.timeout).toBeLessThanOrEqual(5);
  });

  /** Stand-ins for the two programs that run hooks: they say what they are given. */
  const PROGRAMS = ['node', 'bash'].map((name) => `${name}() { printf '%s\\001' ${name} "$@"; printf '\\002'; }`);
  const anyFolder = (...units: string[]) => fc.string({ unit: fc.constantFrom('a', ' ', "'", '(', ')', '&', ';', '*', '~', '#', '가', ...units), minLength: 1, maxLength: 12 });
  forAll('reach their program wherever the plugin is, whether the host or the shell puts its folder in', [anyFolder('$', '"', '`', '\\', '\n'), anyFolder()], (forShell, forHost) => {
    for (const [folder, isHost] of [[forShell, false], [forHost, true]] as const) {
      const root = `/plugins/${folder}`;
      const lines = registered().map(({ command }) => (isHost ? command.replaceAll('${CLAUDE_PLUGIN_ROOT}', () => root) : command));
      const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', [...PROGRAMS, ...lines].join('\n')], { env: isHost ? {} : { CLAUDE_PLUGIN_ROOT: root }, encoding: 'utf8' });
      expect([status, stderr]).toEqual([0, '']);
      const given = stdout.split('\x02').filter(Boolean).map((said) => said.split('\x01').slice(0, -1));
      expect(given).toEqual(REGISTERED.map(([, , program]) => [program.endsWith('.sh') ? 'bash' : 'node', `${root}/${program}`]));
    }
  }, { runs: 100 });
});

describe('the package', () => {
  /** The names npm would put into it. */
  const contentsOf = (folder: string): string[] =>
    (JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) as Array<{ files: Array<{ path: string }> }>)[0]
      .files.map((file) => file.path).sort();
  const contents = contentsOf(REPO);
  const FOLDERS = 'dist|cli|scripts|hooks|native|ui|prompts|commands|agents|skills';

  it('has every file that one of its programs names, and git keeps them, for a plugin is installed from that', () => {
    const { pkg, plugin } = manifests();
    const reached = new Set(['package.json', 'dist/stdio-server.js' /* dist/mcp-server.js puts the name together */, pkg.main as string, pkg.types as string, ...Object.values(pkg.bin as object).map((file) => path.normalize(file)), '.claude-plugin/plugin.json', 'hooks/hooks.json',
      ...(plugin.agents as string[]).map((file) => path.normalize(file)), ...contents.filter((file) => /^(commands|skills)\//.test(file))]);
    const isProgram = /\.(js|mjs|cjs|sh|json|md|html)$/;
    for (const file of reached) {
      if (!isProgram.test(file) || file.endsWith('three.min.js')) continue;
      // Beside itself, or in a folder of the plugin. In a comment it counts too: that should be right as well.
      for (const [, name] of read(file).matchAll(new RegExp(`(?<![\\w@/.-])((?:\\.{1,2}/|(?:${FOLDERS})/)[\\w./-]*\\w\\.(?:js|mjs|cjs|sh|html|ts))\\b(?!\\.map)`, 'g'))) {
        reached.add(path.join(name.startsWith('.') ? path.dirname(file) : '', name));
      }
    }
    for (const file of ['dist/shared-server.js', 'dist/stdio-server.js', 'dist/inject-daemon.js', 'scripts/reembed-worker.js', 'scripts/build-native-client.sh', 'ui/access.mjs', 'docs/graph-3d.html']) expect(reached).toContain(file);
    expect([...reached].filter((file) => !contents.includes(file)), 'not in the package').toEqual([]);
    expect(spawnSync('git', ['-C', REPO, 'check-ignore', '--no-index', '--stdin'], { input: [...reached].join('\n'), encoding: 'utf8' }).stdout, 'ignored by git').toBe('');
    const crate = fs.readdirSync(path.join(REPO, 'native/inject-client/src'), { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.rs')).map((file) => `src/${file}`);
    for (const file of ['Cargo.toml', 'Cargo.lock', 'SRC_HASH', ...crate]) expect(contents).toContain(`native/inject-client/${file}`);
  });

  it('has nothing of the workshop in it, nor what the dashboard has made of the memory of its user', () => {
    expect(contents.filter((file) => !new RegExp(`^(?:${FOLDERS})/|^docs/graph-3d\\.html$|^\\.claude-plugin/plugin\\.json$|^package\\.json$|^(?:README|README-KR|CHANGELOG)\\.md$|^LICENSE$`).test(file))).toEqual([]);
    const copy = path.join(tempDir('package'), 'copy');
    for (const file of contents) putFile(path.join(copy, file), read(file));
    const names = ['data.json', 'data-2.json', 'export.html', 'notes.md', '.env', 'db.sqlite', 'cookies.txt'];
    const strays = ['', 'ui', 'ui/relations', 'ui/cache', 'native', 'native/inject-client', 'native/inject-client/target/release', '.claude-plugin', '.claude', '.bench-out', 'docs', 'test', 'src', 'bench']
      .flatMap((folder) => names.map((name) => path.join(folder, name)));
    for (const file of strays) putFile(path.join(copy, file), 'a fact');
    expect(contentsOf(copy)).toEqual(contents);
  });

  /** What a document must not tell everybody's computer to do. */
  const FOR_ONE_COMPUTER: Array<[what: string, pattern: RegExp, examples: string[]]> = [
    ['a home folder', /\/(?:Users|home)\/[\w.-]+/, ['node "/Users/someone/memory-bank/ui/server.cjs" &', 'cd /home/dev/memory-bank']],
    ['credentials', /\.credentials\b|credentials\.json|\bid_(?:rsa|ed25519)\b|\.(?:netrc|npmrc)\b|\.aws\/|find-(?:generic|internet)-password|[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)=/,
      ['X="$(cat ~/.claude/.credentials)"', 'security find-generic-password -s x', `ANTHROPIC_API_${'KEY'}="$X" node server.cjs`]],
    ['whatever holds a port', /\bkill\b.*\blsof\b|\blsof\b.*\|\s*xargs\b.*\bkill\b|\bfuser\b.*\s-k\b|\bkill-port\b/, ['kill $(lsof -ti:3847)', 'lsof -ti:3847 | xargs kill -9', 'fuser 3847/tcp -k', 'npx kill-port 3847']],
    ['a program from elsewhere', /\bnode\s+(?!"?\$\{CLAUDE_PLUGIN_ROOT\}\/|command)/, ['node ui/server.cjs &', 'node "~/memory-bank/ui/server.cjs"']],
  ];
  const commands = contents.filter((file) => file.startsWith('commands/'));
  const refusedIn = (command: string): string[] => FOR_ONE_COMPUTER.filter(([, pattern]) => command.split('\n').some((line) => pattern.test(line.replaceAll('`', '')))).map(([what]) => what);
  forAll('has commands that do the same on every computer: none names a home folder, reads credentials, or ends what happens to hold a port', [
    fc.constantFrom(...commands), fc.constantFrom(...FOR_ONE_COMPUTER.flatMap(([what, , examples]) => examples.map((line) => [what, line]))), fc.nat(),
  ], (file, [what, line], at) => {
    const lines = read(file).split('\n');
    expect(refusedIn(lines.join('\n'))).toEqual([]);
    lines.splice(at % lines.length, 0, `   ${line}`);
    expect(refusedIn(lines.join('\n'))).toContain(what);
  });
  it('has commands that start the dashboard of the plugin and end that and no other', () => {
    for (const name of ['show-dashboard', 'show-memory-bank']) {
      const commands = [...read(`commands/${name}.md`).matchAll(/^ *```bash\n([^`]*)```$/gm)].map(([, text]) => text.trim());
      expect(commands).toEqual(['pkill -f "ui/server.cjs"', expect.stringContaining('node "${CLAUDE_PLUGIN_ROOT}/ui/server.cjs" &\n')]);
    }
  });
});

describe('the code of a new version', () => {
  /** What a package of these tests has, and what is in a folder beside that. */
  const FILES = ['dist/a.js', 'dist/sub/b.js', 'scripts/hook.js', 'native/inject-client/SRC_HASH', 'native/inject-client/src/main.rs', 'ui/server.cjs', 'ui/relations/app.js', 'README.md'];
  const pack = ['dist/', 'scripts/', 'native/inject-client/SRC_HASH', 'native/inject-client/src/', 'ui/server.cjs', 'ui/relations/app.js', 'README.md', 'LICENSE'];
  const DATA = 'ui/relations/data.json';
  const treeOf = (folder: string): Record<string, string> => Object.fromEntries(fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).filter((file) => !file.includes('.live-apply.lock'))
    .map((file) => [path.relative(folder, file), fs.readFileSync(file, 'utf8')]).sort(([a], [b]) => (a < b ? -1 : 1)));

  interface Folder { name: string; version: string | null; needs: string; files: string[]; hasData: boolean; kind: string }
  const anyFolder = fc.record<Folder>({
    name: fc.constantFrom('1.2.0', '1.9.0', '1.10.0', '3.0.0', '1.5', 'latest', '.tmp'), version: fc.constantFrom('1.2.0', '1.9.0', '1.10.0', '2.0.0', '3.0.0', null),
    needs: fc.constantFrom('1', '1', '1', '2'), files: fc.subarray(['old/only.js', 'dist/old.js', ...FILES]), hasData: fc.boolean(), kind: fc.constantFrom('folder', 'folder', 'folder', 'link', 'file'),
  });
  const NEW: Folder = { name: '2.0.0', version: '2.0.0', needs: '1', files: FILES, hasData: true, kind: 'folder' };
  /** <plugins>/plugin/<version>, as Claude Code keeps them. Returns the folder of the version that is new. */
  function cacheWith(folders: Folder[]): string {
    const plugins = tempDir('plugins');
    for (const { name, version, needs, files, hasData, kind } of [...folders, NEW]) {
      const place = path.join(plugins, 'plugin', name);
      if (kind === 'file') { putFile(place, 'no folder'); continue; }
      const dir = kind === 'link' ? path.join(plugins, 'checkout', name) : place;
      for (const file of [...files, 'node_modules/x/index.js', ...(hasData ? [DATA] : [])]) putFile(path.join(dir, file), `${file} of ${name} ${version}`);
      if (version) putFile(path.join(dir, 'package.json'), JSON.stringify({ version, dependencies: { x: needs }, files: pack }));
      if (kind === 'link') { fs.mkdirSync(path.dirname(place), { recursive: true }); fs.symlinkSync(dir, place); }
    }
    return path.join(plugins, 'plugin', NEW.name);
  }
  const quiet = (): void => {};
  /** What the folders are like after it. */
  function expected(before: Record<string, string>, folders: Folder[]): Record<string, string> {
    const after = { ...before };
    for (const { name, version, needs, kind, hasData } of folders) {
      if (kind !== 'folder' || !/^\d/.test(name) || (version && (needs !== NEW.needs || compareVersions(version, '2.0.0') >= 0))) continue;
      for (const file of Object.keys(before).filter((one) => one.startsWith(`plugin/${name}/`))) {
        const rest = file.slice(`plugin/${name}/`.length);
        if (!/^(dist|scripts|native|ui|README\.md|package\.json)\b/.test(rest)) continue;
        if (rest !== DATA) after[`.live-apply-backup/${name}-${version ?? 'unknown'}/${rest}`] = before[file];
        delete after[file];
      }
      for (const file of [...FILES, 'package.json']) after[`plugin/${name}/${file}`] = before[`plugin/2.0.0/${file}`];
      if (hasData) after[`plugin/${name}/${DATA}`] = before[`plugin/${name}/${DATA}`];
    }
    return Object.fromEntries(Object.entries(after).sort(([a], [b]) => (a < b ? -1 : 1)));
  }
  const anyFolders = fc.uniqueArray(anyFolder, { selector: ({ name }) => name, minLength: 1, maxLength: 4 });
  forAll('goes into the folders of older ones that need no other packages, whole, and into nothing else; what they had is kept', [anyFolders], (folders) => {
    const root = cacheWith(folders);
    const plugins = path.join(root, '../..');
    const before = treeOf(plugins);
    const { applied, skipped } = liveApply(root, quiet);
    const after = treeOf(plugins);
    expect(after).toEqual(expected(before, folders));
    expect(applied.length + skipped.length).toBe(folders.filter(({ name }) => /^\d/.test(name)).length);
    expect(liveApply(root, quiet).applied, 'once').toEqual([]);
    expect(treeOf(plugins)).toEqual(after);
    expect(liveApply(cacheWith([{ ...NEW, name: 'checkout' }]).replace('2.0.0', 'checkout'), quiet)).toMatchObject({ applied: [], reason: 'this is no folder of the plugin cache' });
  }, { runs: 60, examples: [[[{ name: '1.2.0', version: null, needs: '1', files: [], hasData: false, kind: 'folder' }]]] }); // hardly anything left of it

  const real = { ...fs };
  /** Runs it and calls `step` before each change of files. */
  function stepwise(root: string, step: (change: string, from: string, to: string) => void): ReturnType<typeof liveApply> {
    const spies = (['cpSync', 'renameSync', 'rmSync', 'mkdirSync', 'writeFileSync'] as const).map((name) => vi.spyOn(fs, name).mockImplementation(((...args: [string, string]) => {
      step(name, ...args);
      return (real[name] as (...given: unknown[]) => unknown)(...args);
    }) as never));
    try { return liveApply(root, quiet); } finally { for (const spy of spies) spy.mockRestore(); }
  }
  const old = { needs: '1', kind: 'folder' };
  const OLD: Folder[] = [{ ...old, name: '1.9.0', version: '1.9.0', files: ['dist/old.js', 'dist/a.js', 'scripts/hook.js', 'ui/server.cjs'], hasData: true }, { ...old, name: '1.2.0', version: '1.2.0', files: ['dist/a.js'], hasData: false }];
  it('is there whole or not at all at any moment, and after a run that broke off anywhere the next one leaves nothing of it (every step)', () => {
    let [changes, isDone] = [0, false];
    for (; !isDone; changes++) {
      const root = cacheWith(OLD);
      const plugins = path.join(root, '../..');
      const before = treeOf(plugins);
      const mine = Object.fromEntries(['dist', 'scripts', 'native', 'ui'].map((item) => [item, treeOf(path.join(root, item))]));
      const look = (): void => {
        for (const { name } of OLD) {
          const dir = path.join(plugins, 'plugin', name);
          const there = treeOf(dir);
          const missing: string[] = [];
          const isNew = Object.entries(mine).map(([item, whole]) => {
            const [now, had] = [there, before].map((tree, i) => Object.fromEntries(Object.entries(tree).map(([file, code]) => [i ? file.replace(`plugin/${name}/`, '') : file, code]).filter(([file]) => file.startsWith(`${item}/`) && file !== DATA)));
            const all = Object.fromEntries(Object.entries(whole).map(([file, code]) => [`${item}/${file}`, code]).filter(([file]) => file !== DATA));
            if (Object.keys(now).length === 0 && Object.keys(had).length > 0) missing.push(item);
            else expect([had, all]).toContainEqual(now);
            return JSON.stringify(now) === JSON.stringify(all);
          });
          expect(missing.length, 'between two renames').toBeLessThanOrEqual(1);
          expect(JSON.parse(there['package.json']).version === '2.0.0' && !isNew.every(Boolean), 'the version is told last').toBe(false);
        }
      };
      let step = 0;
      try {
        stepwise(root, (change, from, to) => {
          if (step++ < changes) return;
          if (step === changes + 1) look();
          if (step === changes + 1 && change === 'cpSync') { // in the middle of it
            real.mkdirSync(fs.statSync(from).isDirectory() ? to : path.dirname(to), { recursive: true });
            real.writeFileSync(fs.statSync(from).isDirectory() ? path.join(to, 'half') : to, 'half');
          }
          throw new Error('died');
        });
        isDone = step <= changes;
      } catch (error) {
        if ((error as Error).message !== 'died') throw error;
      }
      const lock = path.join(plugins, 'plugin', '.live-apply.lock', 'pid');
      if (fs.existsSync(lock)) fs.writeFileSync(lock, '99999999'); // the process that wrote it is gone
      liveApply(root, quiet);
      expect(treeOf(plugins)).toEqual(expected(before, OLD));
    }
    expect(changes).toBeGreaterThan(80);
  });

  forAll('is not put over newer code by a run that is slower: while one is at it no other begins', [fc.nat(90)], (when) => {
    const root = cacheWith([...OLD, { ...NEW, name: '3.0.0', version: '3.0.0' }]);
    const newer = path.join(root, '../3.0.0');
    let [step, isLocked] = [0, false];
    stepwise(root, () => {
      if (step++ !== when) return;
      isLocked = fs.existsSync(path.join(root, '../.live-apply.lock'));
      if (isLocked) expect(liveApply(newer, quiet)).toMatchObject({ applied: [], reason: 'another run is at it' });
    });
    if (when > 5 && when < step - 5) expect(isLocked).toBe(true);
    expect(liveApply(newer, quiet).applied).toHaveLength(3);
    expect(liveApply(root, quiet).applied).toEqual([]);
    for (const { name } of OLD) expect(fs.readFileSync(path.join(root, '..', name, 'dist/a.js'), 'utf8')).toBe('dist/a.js of 3.0.0 3.0.0');
  }, { runs: 12 });
});

describe('dist/', () => {
  const SOURCES: Record<string, string> = {
    'package.json': JSON.stringify({ type: 'module', scripts: { bundle: 'esbuild src/mcp-server.ts --bundle --platform=node --format=esm --outfile=dist/mcp-server.js' } }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', outDir: 'dist', rootDir: 'src', types: [], lib: ['ES5'], noCheck: true }, include: ['src'] }),
    'src/mcp-server.ts': "import { two } from './two.js';\nexport const four: number = two * 2;\n", 'src/two.ts': 'export const two = 2;\n',
    'node_modules/pkg/index.js': 'export const two = 2;\n', 'node_modules/pkg/package.json': '{"name":"pkg","type":"module"}',
  };
  const DIST: Record<string, string> = { 'dist/two.js': 'export const two = 2;\n', 'dist/mcp-server.js': '// src/two.ts\nvar two = 2;\n\n// src/mcp-server.ts\nvar four = two * 2;\nexport {\n  four\n};\n' };
  /** What is changed after the build, how the check ends then, and what it names. */
  const CASES: Array<[what: string, change: Record<string, string | null>, status: number, says: RegExp]> = [
    ['nothing', {}, 0, /the 2 files of dist\/ are what/],
    ['a source', { 'src/two.ts': 'export const two = 1 + 1;\n' }, 1, /differs from a build of the sources \(2\): (two\.js, mcp-server\.js|mcp-server\.js, two\.js)/],
    ['a built file', { 'dist/two.js': 'export const two = 3;\n' }, 1, /differs .* \(1\): two\.js/],
    ['one byte of the bundle', { 'dist/mcp-server.js': `${DIST['dist/mcp-server.js']} ` }, 1, /differs .* \(1\): mcp-server\.js/],
    ['a source without its build', { 'src/more.ts': 'export {};\n' }, 1, /missing in dist\/ \(1\): more\.js/],
    ['a build without its source', { 'dist/old/gone.js': '' }, 1, /without a source any more \(remove it\) \(1\): old\/gone\.js/],
    ['a package in the bundle', { 'src/two.ts': "export { two } from '../node_modules/pkg/index.js';\n", 'dist/two.js': "export { two } from '../node_modules/pkg/index.js';\n" }, 1, /not of this repository \(1\): node_modules\/pkg\/index\.js/],
    ['a source that is none', { 'src/two.ts': 'export const two = ;\n' }, 2, /tsc failed: .*error TS/],
    ['how it is bundled', { 'package.json': '{"scripts":{"bundle":"rollup"}}' }, 2, /not esbuild/],
  ];
  it('is what the sources build to, or `npm test` does not begin: every difference is found, and nothing is written', async () => {
    expect((manifests().pkg.scripts as Record<string, string>).pretest).toBe('node scripts/check-dist-fresh.mjs');
    await Promise.all(CASES.map(async ([what, change, status, says]) => {
      const project = tempDir('project');
      for (const [file, code] of Object.entries({ ...SOURCES, ...DIST, ...change })) if (code !== null) putFile(path.join(project, file), code);
      const state = (): unknown => fs.readdirSync(project, { recursive: true, encoding: 'utf8' }).sort().map((file) => [file, fs.statSync(path.join(project, file), { bigint: true }).mtimeNs]);
      const before = state();
      const ran = await promisify(execFile)(process.execPath, [path.join(REPO, 'scripts/check-dist-fresh.mjs'), '--root', project]).then((out) => ({ ...out, code: 0 }), (error) => error);
      expect([what, ran.code, ran.stdout + ran.stderr]).toEqual([what, status, expect.stringMatching(says)]);
      expect(state()).toEqual(before);
    }));
  });
});
