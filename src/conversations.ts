import fs from 'node:fs';
import path from 'node:path';
import { canonicalArchiveName } from './archive-io.js';
import { getExcludedProjects, isExcludedProject } from './paths.js';
import { messageOf } from './text.js';

export interface ConversationListing {
  /** The project is the folder directly under the root. A compressed file is listed under its plain name. */
  files: Array<{ project: string; path: string }>;
  /** Folders that could not be looked into: what is in them is not known, which is not the same as gone. */
  unreadable: Array<{ path: string; error: string }>;
  excluded: string[];
  /** Temporary files and folders in the archive; those of a program that was killed stay. */
  temporary: string[];
}

type Entry = Pick<fs.Dirent, 'name' | 'isDirectory' | 'isSymbolicLink'>;
/** The names that this version gives them, and versions up to 1.10. */
const isTemporary = (entry: Entry): boolean =>
  (entry.isDirectory() ? /^\.mb-stage-/ : /\.jsonl\.tmp$|-summary\.txt\.[-\w]+\.tmp$/).test(entry.name);

/**
 * The conversation files under a root - the projects folder of an agent, or the archive, which has the same shape:
 * `<project>/<name>.jsonl`, and at any depth under `<project>/<session>/subagents/` the ones of its sub-agents, which
 * come after it. The `journal.jsonl` a workflow keeps next to its agents' files is no conversation.
 *
 * Everything that looks for conversations looks here, so that what is archived, indexed, verified and rebuilt is the
 * same set of files. A root that does not exist holds nothing. `only`: look for this one file, and not into other folders.
 */
export function listConversations(root: string, excludedProjects: readonly string[] = getExcludedProjects(), only?: string): ConversationListing {
  const listing: ConversationListing = { files: [], unreadable: [], excluded: [], temporary: [] };
  /** What `look` finds, or `nothing` when it fails, which is reported. */
  const reported = <T>(dir: string, nothing: T, look: () => T): T => {
    try {
      return look();
    } catch (error) {
      listing.unreadable.push({ path: dir, error: messageOf(error) });
      return nothing;
    }
  };
  const entriesOf = (dir: string): Entry[] => reported(dir, [], () => {
    if (only === undefined) return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    const [name] = path.relative(dir, only).split(path.sep);
    const entry = name === '..' ? undefined : fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
    return entry ? [Object.assign(entry, { name })] : [];
  });
  const isFolder = (dir: string, mayBeAbsent: boolean): boolean => reported(dir, false, () =>
    fs.statSync(dir, { throwIfNoEntry: !mayBeAbsent })?.isDirectory() ?? false);

  const list = (project: string, dir: string, ofSubagents: boolean): void => {
    const entries = entriesOf(dir);
    const names = entries.filter(({ name }) => /\.jsonl(\.zst)?$/.test(name) && !(ofSubagents && name.startsWith('journal.')));
    const files = names.filter((entry) => !entry.isDirectory()).map((entry) => path.join(dir, canonicalArchiveName(entry.name)));
    for (const file of new Set(files)) listing.files.push({ project, path: file });
    for (const entry of entries) {
      const folder = path.join(dir, entry.name);
      if (isTemporary(entry)) listing.temporary.push(folder);
      if (!entry.isDirectory()) continue;
      if (ofSubagents) list(project, folder, true);
      else if (isFolder(path.join(folder, 'subagents'), true)) list(project, path.join(folder, 'subagents'), true);
    }
  };

  for (const entry of fs.existsSync(root) ? entriesOf(root) : []) {
    const { name } = entry;
    const dir = path.join(root, name);
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    // A link may lead to another disk. When that is not there, the link is still a project that cannot be read.
    if (isExcludedProject(name, [...excludedProjects])) listing.excluded.push(name);
    else if (entry.isDirectory() || isFolder(dir, false)) list(name, dir, false);
  }
  return listing;
}
