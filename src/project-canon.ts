import path from 'node:path';
import type Database from 'better-sqlite3';
import { scopeMatcher } from './project-family.js';
import { hasTable } from './sql.js';

/**
 * A project is the path of its folder. Claude Code names the folder of its transcripts by a slug of that path, and so
 * do the turns in the index; a fact written by an older version or on another device can bear one too.
 */
export const isSlugProject = (project: string | null | undefined): boolean => typeof project === 'string' && project.startsWith('-');

/** As Claude Code makes it from a path, and as versions up to 1.7 thought it does. */
const slugsOf = (folder: string): string[] => [folder.replace(/[^a-zA-Z0-9]/g, '-'), folder.replace(/[/._]/g, '-')];

/** What `exchanges.project` can be for a project that is given as a path or as a slug. */
export function exchangeProjectKeys(project: string): string[] {
  if (!project) return [];
  return isSlugProject(project) ? [project] : [...new Set([...slugsOf(project), project])];
}

/**
 * The path a slug stands for, as far as the turns tell: a session is somewhere in the folder of its project. When no
 * turn tells, or the slug is that of two folders, it stays a slug, for a fact must not go to another project.
 */
export function canonicalizeProject(db: Database.Database, project: string): string {
  if (!isSlugProject(project) || !hasTable(db, 'exchanges')) return project;
  const folders = new Set<string>();
  for (const cwd of db.prepare('SELECT DISTINCT cwd FROM exchanges WHERE project = ? AND cwd IS NOT NULL').pluck().all(project) as string[]) {
    for (let folder = cwd; folder !== path.dirname(folder); folder = path.dirname(folder)) {
      if (slugsOf(folder).includes(project)) folders.add(folder);
    }
  }
  return folders.size === 1 ? [...folders][0] : project;
}

/** The projects that facts are kept under. Each is looked up in the index, which is faster than to walk over all facts. */
const projectsOfFacts = (db: Database.Database): string[] => db.prepare(`
  WITH RECURSIVE known (project) AS (
    SELECT min(scope_project) FROM facts WHERE scope_type = 'project'
    UNION ALL SELECT (SELECT min(scope_project) FROM facts WHERE scope_type = 'project' AND scope_project > known.project) FROM known WHERE project IS NOT NULL
  ) SELECT project FROM known WHERE project IS NOT NULL`).pluck().all() as string[];

/** Those whose facts a session in `project` sees. With `family`, of its whole repository (project-family.ts). */
export function projectsSeenFrom(db: Database.Database, project: string, family = true): string[] {
  return projectsOfFacts(db).filter(scopeMatcher(canonicalizeProject(db, project), family));
}

/** Give the facts that bear a slug the path it stands for. */
export function autoHealScopeProjects(db: Database.Database): void {
  const heal = db.prepare(`UPDATE facts SET scope_project = ? WHERE scope_type = 'project' AND scope_project = ?`);
  for (const slug of projectsOfFacts(db).filter(isSlugProject)) {
    const folder = canonicalizeProject(db, slug);
    if (folder !== slug) heal.run(folder, slug);
  }
}
