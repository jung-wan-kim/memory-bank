import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Which folders belong together. A fact is kept under the folder of its project; a session in a sub-folder of a
 * repository, or in a linked worktree of it, sees the facts of the repository, and the repository those of its
 * sub-folders and of the worktrees inside it.
 *
 * All of it is read from the disk, without git: a hook that has no time to start a process asks too. What cannot be
 * told is not of the family. The facts of another repository would be read as decisions of this one, so a folder that
 * is gone, cannot be read or is reached through a link belongs to nothing: it may have been, or become, any repository.
 */

/** Where worktrees are put inside a repository. */
export const WORKTREE_CONTAINERS: readonly string[] = Object.freeze(['/.auto-issue-worktrees/', '/.claude/worktrees/', '/.worktrees/']);

/** Names that differ in the form of their letters are one name, and on these systems also those that differ in case. */
const fold = (name: string): string => (['darwin', 'win32'].includes(process.platform) ? name.toLowerCase() : name).normalize('NFC');
const isBelow = (folder: string, root: string): boolean => fold(`${folder}/`).startsWith(fold(root === '/' ? '/' : `${root}/`));

function isFolder(file: string): boolean {
  try {
    return fs.lstatSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** What a folder that holds a repository has in it. */
function isGitFolder(folder: string): boolean {
  try {
    const head = fs.lstatSync(path.join(folder, 'HEAD'));
    return isFolder(folder) && (head.isFile() || head.isSymbolicLink());
  } catch {
    return false;
  }
}

/** The text of a file, null when it is none: to read a pipe would be to wait for a writer. */
function textOf(file: string): string | null {
  try {
    return fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}

/** Whether two paths lead to one folder. */
function leadToOne(a: string, b: string): boolean {
  try {
    const [here, there] = [a, b].map((folder) => fs.statSync(folder, { bigint: true }));
    return here.ino === there.ino && here.dev === there.dev;
  } catch {
    return false;
  }
}

/** The file system, a home folder and the folders above it would make a family of everything. */
function isTooBroad(folder: string): boolean {
  const homes = [os.homedir()];
  try {
    homes.push(os.userInfo().homedir);
  } catch { /* a user without an account */ }
  return homes.some((home) => isBelow(path.resolve('/', home), folder));
}

/**
 * The folder of the repository a `.git` file belongs to: for a linked worktree the one it was made from, if that knows
 * of it (else any folder could make itself part of any repository), and else `folder` itself, as for a submodule.
 */
function repositoryBehind(folder: string): string | null {
  const named = /^gitdir:\s*(.+?)\s*$/m.exec(textOf(path.join(folder, '.git')) ?? '')?.[1];
  if (!named) return null;
  const admin = path.resolve(folder, named);
  if (!isGitFolder(admin)) return null;
  const main = /^(.*)\/\.git\/worktrees\/[^/]+$/.exec(admin)?.[1];
  if (!main || !isFolder(main) || !isGitFolder(path.join(main, '.git'))) return folder;
  const back = path.resolve(admin, textOf(path.join(admin, 'gitdir'))?.trim() ?? '');
  return path.basename(back) === '.git' && leadToOne(path.dirname(back), folder) ? main : folder; // git writes real paths, a session need not
}

/** The work tree a folder is in, and the folder of its repository, which for a linked worktree is another one. */
interface Home { top: string; repository: string }
function findHome(folder: string): Home | null {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    if (!isFolder(dir)) return null;
    let git: fs.Stats | null = null;
    try {
      git = fs.lstatSync(path.join(dir, '.git'));
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code!)) return null;
    }
    if (git) {
      const repository = git.isDirectory() ? isGitFolder(path.join(dir, '.git')) && dir : repositoryBehind(dir);
      if (!repository || isTooBroad(dir)) return null;
      // Where worktrees are put, a folder that is none holds those of another repository.
      const containers = WORKTREE_CONTAINERS.map((container) => dir + container);
      if (containers.some((container) => folder.length >= container.length && fold(folder).startsWith(fold(container)))) return null;
      return { top: dir, repository: isTooBroad(repository) ? dir : repository };
    }
    if (dir === '/') return null;
  }
}

const KEPT_MS = 60_000; // configurable-ok: a server outlives a folder, whose path can become another repository
const KEPT = 256; // configurable-ok
const homes = new Map<string, { home: Home | null; at: number }>();
function homeOf(folder: string): Home | null {
  if (path.sep !== '/' || !path.isAbsolute(folder) || folder.split('/').includes('..')) return null;
  const known = homes.get(folder);
  if (known && Math.abs(Date.now() - known.at) < KEPT_MS) return known.home;
  const home = findHome(path.resolve('/', folder));
  if (homes.size >= KEPT) homes.clear();
  homes.set(folder, { home, at: Date.now() });
  return home;
}
/** For tests: what is known of folders is kept for a minute. */
export const clearRepoRootCache = (): void => homes.clear();

/** The work tree `cwd` is in, then the repository it was made from if that is another folder; none without a repository. */
export function resolveRepoRoots(cwd: string): string[] {
  const home = homeOf(cwd);
  return home ? [...new Set([home.top, home.repository])] : [];
}

/** A path without what does not change the folder it names. `..` stays: behind a link it leads elsewhere. */
function plain(folder: string): string {
  const steps = folder.normalize('NFC').split('/');
  return !folder.startsWith('/') || steps.includes('..') ? folder : `/${steps.filter((step) => step !== '' && step !== '.').join('/')}`;
}
function isSameFolder(a: string, b: string): boolean {
  const [x, y] = [plain(a), plain(b)];
  return x === y || (fold(x) === fold(y) && leadToOne(a, b));
}

/**
 * Whether a session in `project` sees the facts of another project: those of the same folder, however its path is
 * written, and with `family` those of folders in the same repository that are below its work tree or its repository.
 * Without a project every fact is seen.
 */
export function scopeMatcher(project: string | null, family: boolean): (scopeProject: string | null) => boolean {
  if (!project) return () => true;
  const home = family ? homeOf(project) : null;
  const isRelated = (scope: string, { top, repository }: Home): boolean =>
    [top, repository].some((root) => isBelow(plain(scope), plain(root))) && isSameFolder(homeOf(scope)?.repository ?? '', repository);
  return (scope) => scope !== null && (isSameFolder(scope, project) || (home !== null && isRelated(scope, home)));
}
