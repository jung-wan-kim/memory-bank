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
}

/**
 * The conversation files under a root - the projects folder of an agent, or the archive, which has the same shape:
 * `<project>/<name>.jsonl`, and at any depth under `<project>/<session>/subagents/` the ones of its sub-agents. The
 * `journal.jsonl` a workflow keeps next to its agents' files is no conversation.
 *
 * Everything that looks for conversations looks here, so that what is archived, indexed, verified and rebuilt is the
 * same set of files. A root that does not exist holds nothing.
 */
export function listConversations(root: string, excludedProjects: readonly string[] = getExcludedProjects()): ConversationListing {
  const listing: ConversationListing = { files: [], unreadable: [], excluded: [] };
  const entries = (dir: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch (error) {
      listing.unreadable.push({ path: dir, error: messageOf(error) });
      return [];
    }
  };
  const list = (project: string, dir: string, within: 'project' | 'session' | 'subagents'): void => {
    const names = new Set<string>();
    for (const entry of entries(dir)) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (within !== 'session') list(project, file, within === 'project' ? 'session' : 'subagents');
        else if (entry.name === 'subagents') list(project, file, 'subagents');
      } else if (within !== 'session' && /\.jsonl(\.zst)?$/.test(entry.name) && !(within === 'subagents' && entry.name.startsWith('journal.'))) {
        names.add(canonicalArchiveName(entry.name));
      }
    }
    for (const name of names) listing.files.push({ project, path: path.join(dir, name) });
  };
  if (!fs.existsSync(root)) return listing;
  for (const { name } of entries(root)) {
    const dir = path.join(root, name);
    if (!mayBeFolder(dir)) continue;
    if (isExcludedProject(name, [...excludedProjects])) listing.excluded.push(name);
    else list(name, dir, 'project');
  }
  return listing;
}

/** A project folder may be a link to another disk. What cannot be looked at (the disk is not there) is reported by the look into it. */
function mayBeFolder(dir: string): boolean {
  try { return fs.statSync(dir).isDirectory(); } catch { return true; }
}
