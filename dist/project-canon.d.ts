import type Database from 'better-sqlite3';
/**
 * A project is the path of its folder. Claude Code names the folder of its transcripts by a slug of that path, and so
 * do the turns in the index; a fact written by an older version or on another device can bear one too.
 */
export declare const isSlugProject: (project: string | null | undefined) => boolean;
/** What `exchanges.project` can be for a project that is given as a path or as a slug. */
export declare function exchangeProjectKeys(project: string): string[];
/**
 * The path a slug stands for, as far as the turns tell: a session is somewhere in the folder of its project. When no
 * turn tells, or the slug is that of two folders, it stays a slug, for a fact must not go to another project.
 */
export declare function canonicalizeProject(db: Database.Database, project: string): string;
/** Those whose facts a session in `project` sees. With `family`, of its whole repository (project-family.ts). */
export declare function projectsSeenFrom(db: Database.Database, project: string, family?: boolean): string[];
/** Give the facts that bear a slug the path it stands for. */
export declare function autoHealScopeProjects(db: Database.Database): void;
