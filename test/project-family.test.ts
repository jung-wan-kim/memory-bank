/**
 * Which folders belong together, on a real disk: worked out here from what each folder was made as, and there from what
 * is on the disk.
 */
// monotonicity-ok: the 36 cases that were here, one layout each, are layouts the first property builds (KINDS names every one of them)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, vi } from 'vitest';
import * as fc from 'fast-check';
import { autoHealScopeProjects, canonicalizeProject, exchangeProjectKeys, projectsSeenFrom } from '../src/project-canon.js';
import { clearRepoRootCache, resolveRepoRoots, scopeMatcher, WORKTREE_CONTAINERS } from '../src/project-family.js';
import { forAll } from './kit/property.js';
import { addFact, addTurn, day } from './kit/rows.js';
import { emptyDb, GIT_HEAD, makeWorktree, putFile, tempDir } from './kit/world.js';

let pipe = '';
/** To read a pipe is to wait for ever. */
function putPipe(file: string): void {
  if (!pipe) {
    pipe = path.join(tempDir('pipe'), 'pipe');
    execFileSync('mkfifo', [pipe]);
  }
  fs.linkSync(pipe, file);
}

/** What a folder is part of: whatever the one above it is, itself, its repository, or nothing that can be told. */
type Is = 'plain' | 'own' | 'linked' | 'none';
const KINDS: Record<string, { is: Is; make: (dir: string, repository: string) => unknown }> = {
  folder: { is: 'plain', make: () => {} },
  repository: { is: 'own', make: (dir) => putFile(`${dir}/.git/HEAD`, GIT_HEAD) },
  'repository with a link for a HEAD': { is: 'own', make: (dir) => {
    fs.mkdirSync(`${dir}/.git`);
    fs.symlinkSync('refs/heads/main', `${dir}/.git/HEAD`);
  } },
  submodule: { is: 'own', make: (dir, repository) => {
    putFile(`${repository}/.git/modules/m/HEAD`, GIT_HEAD);
    putFile(`${dir}/.git`, `gitdir: ${repository}/.git/modules/m\n`);
  } },
  worktree: { is: 'linked', make: (dir, repository) => makeWorktree(dir, repository) },
  'worktree the repository does not know': { is: 'own', make: (dir, repository) => makeWorktree(dir, repository, { back: repository }) },
  'worktree known by a pipe': { is: 'own', make: (dir, repository) => {
    const back = `${makeWorktree(dir, repository)}/gitdir`;
    fs.unlinkSync(back);
    putPipe(back);
  } },
  'worktree of a link': { is: 'own', make: (dir, repository) => {
    const by = `${tempDir('link')}/to`;
    fs.symlinkSync(repository, by);
    makeWorktree(dir, repository, { by });
  } },
  'words for a .git': { is: 'none', make: (dir) => putFile(`${dir}/.git`, 'not a gitdir line\n') },
  'an empty .git': { is: 'none', make: (dir) => fs.mkdirSync(`${dir}/.git`) },
  'a link for a .git': { is: 'none', make: (dir, repository) => fs.symlinkSync(`${repository}/.git`, `${dir}/.git`) },
  'a pipe for a .git': { is: 'none', make: (dir) => putPipe(`${dir}/.git`) },
  'a .git that names its own folder': { is: 'none', make: (dir) => putFile(`${dir}/.git`, 'gitdir: .\n') },
  'a .git that names no git folder': { is: 'none', make: (dir) => putFile(`${dir}/.git`, `gitdir: ${tempDir('plain')}\n`) },
  'a folder for a HEAD': { is: 'none', make: (dir) => fs.mkdirSync(`${dir}/.git/HEAD`, { recursive: true }) },
  'a pipe for a HEAD': { is: 'none', make: (dir) => {
    fs.mkdirSync(`${dir}/.git`);
    putPipe(`${dir}/.git/HEAD`);
  } },
};

/** `to`: the repository of a worktree, or where a link leads. */
interface Place { is: Is | 'file' | 'link' | 'gone'; to: string }
interface World { root: string; places: Map<string, Place>; /** The folders one can walk into. */ folders: string[]; /** Every path, and some through a link. */ names: string[] }
const anyPlace = fc.record({
  inside: fc.nat(20), of: fc.nat(20),
  kind: fc.oneof(fc.constantFrom('folder', 'repository', 'worktree'), fc.constantFrom(...Object.keys(KINDS), 'file', 'link', 'gone')),
  name: fc.constantFrom('a', 'a-b', 'Docs/deep', '가', '.claude/worktrees/w', '.claude/worktrees/w', '.auto-issue-worktrees/ORG/i'),
});
type Seed = typeof anyPlace extends fc.Arbitrary<infer T> ? T : never;

function build(seeds: Seed[]): World {
  const root = fs.realpathSync(tempDir('world'));
  const outside = `${root}/outside`;
  putFile(`${outside}/.git/HEAD`, GIT_HEAD);
  const places = new Map<string, Place>([[root, { is: 'plain', to: '' }], [outside, { is: 'own', to: '' }]]);
  const [folders, repositories] = [[root, outside], [outside]];
  for (const { inside, of, kind, name } of seeds) {
    const parent = folders[inside % folders.length];
    const dir = `${parent}/${name}`;
    const steps = name.split('/').map((_, i, all) => [parent, ...all.slice(0, i + 1)].join('/'));
    if (places.has(dir) || steps.some((step) => places.has(step) && !folders.includes(step))) continue;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    for (const step of steps.slice(0, -1).filter((step) => !places.has(step))) {
      places.set(step, { is: 'plain', to: '' });
      folders.push(step);
    }
    const to = kind === 'link' ? folders[of % folders.length] : repositories[of % repositories.length];
    places.set(dir, { is: KINDS[kind]?.is ?? kind as Place['is'], to });
    if (kind === 'file') fs.writeFileSync(dir, '');
    if (kind === 'link') fs.symlinkSync(to, dir);
    if (!KINDS[kind]) continue;
    fs.mkdirSync(dir);
    KINDS[kind].make(dir, to);
    folders.push(dir);
    if (kind === 'repository') repositories.push(dir);
  }
  const throughLinks = [...places].filter(([, { is }]) => is === 'link').flatMap(([link, { to }]) =>
    [...places.keys()].filter((dir) => path.dirname(dir) === to).map((dir) => link + dir.slice(to.length)));
  return { root, places, folders, names: [...places.keys(), ...throughLinks] };
}

interface Home { top: string; repository: string }
/** From the top down: the work tree a folder is in with its repository, or null. */
function homeIn({ root, places }: World, name: string, usersHomes: string[]): Home | null {
  const isBroad = (dir: string): boolean => usersHomes.some((home) => `${home}/`.startsWith(`${dir}/`));
  let home: Home | null = null;
  let [given, real] = [root, root];
  for (const step of path.relative(root, name).split('/').filter(Boolean)) {
    const { is, to } = places.get(`${real}/${step}`)!;
    given += `/${step}`;
    real = is === 'link' ? to : `${real}/${step}`;
    if (is === 'gone' || is === 'file') return null;
    if (is === 'own' || is === 'linked') home = isBroad(given) ? null : { top: given, repository: is === 'own' || isBroad(to) ? given : to };
    else if (is !== 'plain' || (home && WORKTREE_CONTAINERS.some((container) => given.startsWith(home!.top + container)))) home = null;
  }
  return home;
}
const isIn = (name: string, dir: string): boolean => `${name}/`.startsWith(`${dir}/`);

/** Other ways to write the path of a folder; where case and the form of the letters do not count, also in capitals and with them taken apart. */
const SPELLINGS: Array<(name: string) => string> = [
  (name) => name, (name) => `${name}/`, (name) => name.replace(/\//g, '//'), (name) => `${path.dirname(name)}/./${path.basename(name)}`,
  ...(fs.existsSync(os.homedir().toUpperCase()) ? [(name: string) => name.toUpperCase(), (name: string) => name.normalize('NFD')] : []),
];
/** A folder that is gone has no other names, for nobody can ask the disk about them. */
const spelled = (name: string, spell: (name: string) => string): string =>
  (fs.statSync(name, { throwIfNoEntry: false })?.isDirectory() ? spell(name) : name);

beforeEach(clearRepoRootCache);
afterEach(() => { vi.restoreAllMocks(); });

describe('the folders of one repository', () => {
  const usersHome = fc.option(fc.nat(9), { freq: 3 });
  const spelling = fc.constantFrom(...SPELLINGS);
  forAll('see the facts of each other that are below them or their repository; what cannot be told is seen by nobody else, however a path is written', [
    fc.array(anyPlace, { maxLength: 9 }), usersHome, usersHome, spelling, spelling, fc.constantFrom('/', '/', '/', '/', '/', '\\'),
  ], (seeds, user, account, spellCwd, spellScope, separator) => {
    const world = build(seeds);
    const { names } = world;
    const waits: string[] = [];
    const readFile = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: string, how: 'utf8') => {
      if (fs.lstatSync(file).isFile()) return readFile(file, how);
      waits.push(file); // on a pipe, until somebody writes into it
      return '';
    }) as typeof fs.readFileSync);
    const [ofUser, ofAccount] = [user, account].map((n) => (n === null ? '/somebody' : names[n % names.length]));
    vi.spyOn(os, 'homedir').mockReturnValue(ofUser);
    vi.spyOn(os, 'userInfo').mockReturnValue({ homedir: ofAccount } as os.UserInfo<string>);
    const homes = new Map(names.map((name) => [name, separator === '/' ? homeIn(world, name, [ofUser, ofAccount]) : null]));
    Object.assign(path, { sep: separator });
    try {
      for (const cwd of names) {
        const own = homes.get(cwd);
        expect(resolveRepoRoots(cwd), cwd).toEqual(own ? [...new Set([own.top, own.repository])] : []);
        const [family, folder] = [true, false].map((widen) => scopeMatcher(spelled(cwd, spellCwd), widen));
        for (const name of names) {
          const isRelated = own ? homes.get(name)?.repository === own.repository && (isIn(name, own.top) || isIn(name, own.repository)) : false;
          const sees = [family, folder].map((matches) => matches(spelled(name, spellScope)));
          expect(sees, `${name} from ${cwd}`).toEqual([name === cwd || isRelated, name === cwd]);
        }
        expect(family(null)).toBe(false);
      }
      expect(waits).toEqual([]);
    } finally {
      Object.assign(path, { sep: '/' });
    }
  }, { runs: 400, timeout: 120_000 });

  forAll('see no more when nobody can look into one of them', [fc.array(anyPlace, { minLength: 3, maxLength: 9 }), fc.nat(40)], (seeds, n) => {
    const { folders, names } = build(seeds);
    const seen = (): boolean[] => {
      clearRepoRootCache();
      return names.flatMap((cwd) => names.map(scopeMatcher(cwd, true)));
    };
    const before = seen();
    const some = folders.flatMap((dir) => [dir, `${dir}/.git`]).filter((dir) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory());
    fs.chmodSync(some[n % some.length], 0);
    const locked = seen();
    fs.chmodSync(some[n % some.length], 0o755);
    expect(locked.filter((sees, i) => sees && !before[i])).toEqual([]);
  }, { runs: 150 });

  forAll('are not known by a path that is none, or leads up: it names itself and nothing else, wherever the process is',
    [fc.constantFrom('docs', '.', '..', '-w-repo', '', '~/repo', '%/../repo', '%/docs/..', '%/./../repo/docs'), fc.boolean()], (written, isCwd) => {
      const repository = `${fs.realpathSync(tempDir('world'))}/repo`;
      putFile(`${repository}/.git/HEAD`, GIT_HEAD);
      fs.mkdirSync(`${repository}/docs`);
      vi.spyOn(process, 'cwd').mockReturnValue(repository);
      const odd = written.replace('%', repository);
      expect(resolveRepoRoots(odd)).toEqual([]);
      for (const other of [repository, `${repository}/docs`, 'docs', odd]) {
        const sees = isCwd ? scopeMatcher(odd, true)(other) : scopeMatcher(other, true)(odd);
        expect(sees, `${odd} and ${other}`).toBe(other === odd || (isCwd && odd === '')); // without a project all are seen
      }
    });

  const step = fc.oneof(fc.constant('changes' as const), fc.integer({ min: -80, max: 80 }), fc.constant('others are asked for' as const));
  forAll('are what they were within the last minute, and what they are when 256 others were asked for since', [fc.array(step, { maxLength: 12 })], (steps) => {
    const root = fs.realpathSync(tempDir('world'));
    let now = 1e12;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let was = [{ at: now, is: false }];
    let others = 0;
    for (const what of [0, ...steps]) {
      if (what === 'changes') {
        if (was.at(-1)!.is) fs.rmSync(`${root}/.git/HEAD`); else putFile(`${root}/.git/HEAD`, GIT_HEAD);
      }
      if (typeof what === 'number') now += what * 1000;
      const is = fs.existsSync(`${root}/.git/HEAD`);
      if (what === 'others are asked for') {
        for (let i = 0; i < 256; i++) resolveRepoRoots(`${root}/${++others}`);
        was = [];
      }
      was = [...was, { at: now, is }].filter(({ at }) => Math.abs(now - at) < 60_000);
      expect(was.map((then) => then.is)).toContain(resolveRepoRoots(root).length > 0);
    }
  }, { runs: 100 });
});

describe('the name of a project', () => {
  const slugOf = (folder: string): string => folder.replace(/[^a-zA-Z0-9]/g, '-');
  const folder = fc.constantFrom('/w/a-b', '/w/a/b', '/w/a', '/w/가', '/w/나', '/w/my app', '/w/a.b/src', '/w/a_b');
  const turn = fc.record({ project: folder, below: fc.constantFrom('', '', '/src', '/src/deep', null) });
  forAll('as Claude Code writes it leads to the folder that has it when the turns name one, and to none of two; facts bear the folder from then on',
    [fc.array(turn, { maxLength: 6 }), folder, fc.array(folder, { maxLength: 3 }), fc.boolean()], (turns, project, others, wasElsewhere) => {
      const db = emptyDb();
      for (const { project: at, below } of turns) addTurn(db, { project: slugOf(at), ...(below !== null && { cwd: at + below }) });
      if (wasElsewhere) addTurn(db, { project: slugOf(project), cwd: '/somewhere/else' });
      const nameOf = (slug: string): string => {
        const known = new Set(turns.filter(({ project: at, below }) => slugOf(at) === slug && below !== null).map(({ project: at }) => at));
        return known.size === 1 ? [...known][0] : slug;
      };
      const slug = slugOf(project);
      for (const [given, name] of [[slug, nameOf(slug)], [nameOf(slug), nameOf(slug)], [project, project]]) expect(canonicalizeProject(db, given)).toBe(name);
      expect(exchangeProjectKeys(project)).toContain(slug);

      const scopes = [slug, project, ...others, ...others.map(slugOf)];
      const ids = scopes.map((_, i) => addFact(db, { fact: `fact ${i}`, at: day(i) }));
      scopes.forEach((scope, i) => db.prepare('UPDATE facts SET scope_project = ? WHERE id = ?').run(scope, ids[i])); // as an older version stored it
      autoHealScopeProjects(db);
      expect(db.prepare('SELECT scope_project, updated_at FROM facts ORDER BY rowid').raw().all())
        .toEqual(scopes.map((scope, i) => [scope.startsWith('-') ? nameOf(scope) : scope, day(i)]));
      for (const [given, name] of [[slug, nameOf(slug)], [project, project]]) expect(projectsSeenFrom(db, given, false)).toEqual([name]);
      expect(db.prepare('SELECT scope_project FROM facts WHERE id = ?').pluck().get(addFact(db, { fact: 'one more', project: slug }))).toBe(nameOf(slug));
    }, { runs: 300 });
});
