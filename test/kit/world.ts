import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { initDatabase } from '../../src/db.js';
import { databases } from './property.js';

export const REPO = path.resolve(__dirname, '..', '..');

/** A new folder, gone after the test file (test/setup.ts). */
export const tempDir = (name = 'dir'): string => fs.mkdtempSync(path.join(process.env.MEMORY_BANK_TEST_ROOT!, `${name}-`));

export function putFile(file: string, text: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
export const GIT_HEAD = 'ref: refs/heads/main\n';
let worktrees = 0;
/** As `git worktree add` leaves it: the folder names one in the repository (`by`: another path of that), which names the folder (`back`). */
export function makeWorktree(dir: string, repository: string, { back = dir, by = repository } = {}): string {
  const admin = `/.git/worktrees/w${++worktrees}`;
  putFile(`${repository}${admin}/HEAD`, GIT_HEAD);
  putFile(`${repository}${admin}/gitdir`, `${back}/.git\n`);
  putFile(`${dir}/.git`, `gitdir: ${by}${admin}\n`);
  return repository + admin;
}

export interface Machine {
  /** The config dir; the index and the archive are in it. */
  dir: string;
  index: string;
  archive: string;
  /** Where Claude Code keeps its transcripts, and the home folder they are in. */
  projects: string;
  home: string;
  dbFile: string;
}

/** A computer nobody has used yet: from here on this process and what it starts live there. */
export function machine(): Machine {
  const dir = tempDir('machine');
  const home = path.join(dir, 'home');
  const m: Machine = {
    dir, home,
    index: path.join(dir, 'conversation-index'),
    archive: path.join(dir, 'conversation-archive'),
    projects: path.join(home, '.claude', 'projects'),
    dbFile: path.join(dir, 'conversation-index', 'db.sqlite'),
  };
  fs.mkdirSync(m.projects, { recursive: true });
  for (const name of ['MEMORY_BANK_DB_PATH', 'TEST_DB_PATH', 'TEST_ARCHIVE_DIR', 'PERSONAL_SUPERPOWERS_DIR', 'XDG_CONFIG_HOME']) delete process.env[name];
  Object.assign(process.env, { HOME: home, MEMORY_BANK_CONFIG_DIR: dir, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), TEST_PROJECTS_DIR: m.projects });
  return m;
}

let blank: Buffer | undefined;
/** An empty database with the whole schema, in memory: making one takes 2 ms, so every run of a property can have its own. */
export function emptyDb(): Database.Database {
  if (!blank) {
    const before = process.env.MEMORY_BANK_DB_PATH;
    process.env.MEMORY_BANK_DB_PATH = path.join(tempDir('blank'), 'db.sqlite');
    const db = initDatabase();
    blank = db.serialize();
    db.close();
    if (before === undefined) delete process.env.MEMORY_BANK_DB_PATH; else process.env.MEMORY_BANK_DB_PATH = before;
    blank[18] = blank[19] = 1; // a database in memory has no write-ahead log
  }
  const db = new Database(blank);
  databases.push(db);
  sqliteVec.load(db);
  return db;
}

export interface Ran {
  status: number | null;
  out: string;
  err: string;
  /** What it asked the model. */
  asked: Array<{ prompt: string; options: Record<string, unknown> }>;
}
/**
 * Run a program of the repository (in scripts/, cli/ or dist/: build first) the way a session does, with stand-ins
 * for the models (test/kit/child.mjs). The model says `answer` to everything, or fails with `failure`.
 */
export function runNode(script: string, args: string[] = [], { env = {}, input = '', answer = '', failure = '' }: { env?: NodeJS.ProcessEnv; input?: string; answer?: string; failure?: string } = {}): Ran {
  const asked = path.join(tempDir('model'), 'asked.jsonl');
  const r = spawnSync(process.execPath, ['--import', path.join(REPO, 'test/kit/child.mjs'), path.join(REPO, script), ...args], {
    encoding: 'utf8', input, timeout: 60_000,
    env: { ...process.env, MB_TEST_ASKED: asked, MB_TEST_ANSWER: answer, MB_TEST_FAILURE: failure, ...env },
  });
  return { status: r.status, out: r.stdout, err: r.stderr, asked: jsonLines(asked) as Ran['asked'] };
}

/** The lines of a JSONL file, [] when there is none. */
export function jsonLines(file: string): Array<Record<string, unknown>> {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}
