/**
 * Where things are kept, who can read them, and that no test gets near those of the person who runs it.
 * monotonicity-ok: the 38 examples that were here, in test-guard.test.ts and elsewhere are now properties over every such setting and folder.
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fc from 'fast-check';
import Database from 'better-sqlite3';
import { initDatabase } from '../src/db.js';
import { preparePrivateDbFile } from '../src/file-perms.js';
import {
  getAgentSources, getArchiveDir, getDbPath, getExcludedProjects, getIndexDir, getProjectsDir, isExcludedProject, LLM_WORKDIR_BASENAME, privateDir,
} from '../src/paths.js';
import { assertNotLiveDbUnderTest, TEST_GUARD_ENV, TEST_GUARD_EXTRA_ROOT_ENV } from '../src/test-guard.js';
import { forAll } from './kit/property.js';
import { machine, putFile, tempDir } from './kit/world.js';

const modeOf = (file: string): number => fs.lstatSync(file).mode & 0o777;
const said = (work: () => void): string[] => {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try { work(); return spy.mock.calls.map(([line]) => String(line)); } finally { spy.mockRestore(); }
};

describe('the folder of this plugin', () => {
  it('is what the first of the settings says that has a value, and so are the files in it (every combination)', () => {
    const top = tempDir('homes');
    const settings = ['MEMORY_BANK_CONFIG_DIR', 'PERSONAL_SUPERPOWERS_DIR', 'XDG_CONFIG_HOME', 'MEMORY_BANK_DB_PATH', 'TEST_DB_PATH', 'TEST_ARCHIVE_DIR', 'TEST_PROJECTS_DIR'];
    process.env.HOME = path.join(top, 'home');
    for (let i = 0; i < 3 ** settings.length; i++) {
      const [config, personal, xdg, db, testDb, archive, projects] = settings.map((name, at) => {
        const kind = Math.trunc(i / 3 ** at) % 3;
        if (kind === 0) delete process.env[name]; else process.env[name] = kind === 1 ? '' : path.join(top, name);
        return kind === 2 ? process.env[name] : undefined;
      });
      const folder = config ?? personal ?? path.join(xdg ?? path.join(top, 'home', '.config'), 'superpowers');
      expect([getDbPath(), getIndexDir(), getArchiveDir(), getProjectsDir()]).toEqual([
        db ?? testDb ?? path.join(folder, 'conversation-index', 'db.sqlite'), path.join(folder, 'conversation-index'), archive ?? path.join(folder, 'conversation-archive'),
        projects ?? path.join(top, 'home', '.claude', 'projects'),
      ]);
    }
    for (const name of settings) delete process.env[name];
  });

  it('is there when it is asked for, and for its owner alone, whatever the shell lets others do (every umask); else that is an error', () => {
    const before = process.umask();
    try {
      for (let umask = 0; umask <= 0o77; umask++) {
        process.umask(umask);
        const { dir } = machine();
        process.env.MEMORY_BANK_CONFIG_DIR = path.join(dir, 'a', 'b');
        for (const folder of [getIndexDir(), getArchiveDir(), path.dirname(getDbPath()), path.join(dir, 'a')]) expect([folder, modeOf(folder)]).toEqual([folder, 0o700]);
      }
    } finally {
      process.umask(before);
    }
    process.env.MEMORY_BANK_CONFIG_DIR = path.join(tempDir('taken'), 'file');
    fs.writeFileSync(process.env.MEMORY_BANK_CONFIG_DIR, '');
    for (const ask of [getIndexDir, getArchiveDir, getDbPath]) expect(ask).toThrow(/ENOTDIR|EEXIST/);
  });

  const anyMode = fc.constantFrom(0o644, 0o600, 0o666, 0o640, 0o755, 0o711);
  const anyFolder = fc.record({ kind: fc.constantFrom('folder', 'folder', 'link', 'none'), mode: fc.constantFrom(0o755, 0o700, 0o777), files: fc.array(anyMode, { maxLength: 3 }) });
  forAll('is closed to others once, with the files in it, also when older versions left it open: links lead out of it and are told of, programs stay programs', [
    fc.record({ index: anyFolder, sync: anyFolder, logs: anyFolder, archive: anyFolder }), fc.boolean(), fc.option(fc.nat(8)),
  ], (folders, isCopied, breaksAt) => {
    let { dir } = machine();
    const real = { index: 'conversation-index', sync: 'conversation-index/sync', logs: 'conversation-index/logs', archive: 'conversation-archive' };
    for (const [name, { kind, mode, files }] of Object.entries(folders) as Array<[keyof typeof real, typeof folders.index]>) {
      const place = path.join(dir, real[name]);
      if (kind === 'none' && name !== 'index') continue;
      const folder = kind === 'link' ? path.join(dir, 'elsewhere', name) : place;
      fs.mkdirSync(folder, { recursive: true });
      if (kind === 'link') fs.symlinkSync(folder, place);
      files.forEach((fileMode, i) => { putFile(path.join(folder, `f${i}`), `${name} ${i}`); fs.chmodSync(path.join(folder, `f${i}`), fileMode); });
      fs.chmodSync(folder, mode);
    }
    const db = (): string => path.join(dir, real.index, 'db.sqlite');
    const chmod = fs.chmodSync;
    let [changes, broken] = [0, false];
    const spy = vi.spyOn(fs, 'chmodSync').mockImplementation((file, mode) => {
      if (changes++ === breaksAt) { broken = true; throw new Error('not permitted'); }
      chmod(file, mode);
    });
    const lines = said(() => preparePrivateDbFile(db()));
    spy.mockRestore();
    const marker = path.join(dir, real.index, '.owner-only-v1');
    expect([fs.existsSync(marker), lines.some((line) => /could not make .* not permitted.* will retry/.test(line))]).toEqual([!broken, broken]);
    if (broken) said(() => preparePrivateDbFile(db()));

    const look = (isSecond: boolean): void => {
      for (const [name, { kind, mode, files }] of Object.entries(folders) as Array<[keyof typeof real, typeof folders.index]>) {
        if (kind === 'none' && name !== 'index') continue;
        const isOurs = name === 'index' || kind === 'folder';
        const folder = fs.realpathSync(path.join(dir, real[name]));
        expect([name, modeOf(folder)]).toEqual([name, isOurs ? 0o700 : mode]);
        files.forEach((fileMode, i) => {
          const isClosed = isOurs && name !== 'archive' && !(fileMode & 0o111);
          expect([name, modeOf(path.join(folder, `f${i}`)), fs.readFileSync(path.join(folder, `f${i}`), 'utf8')]).toEqual([name, isClosed ? 0o600 : fileMode, `${name} ${i}`]);
        });
        if (name !== 'index' && !isSecond && !broken) expect(lines.some((line) => line.includes('as they are') && line.includes(real[name].split('/').at(-1)!))).toBe(kind === 'link');
      }
      expect(modeOf(db())).toBe(0o600);
    };
    look(false);
    expect(fs.readFileSync(marker, 'utf8')).toMatch(/^\d+ \d{4}-\d\d-\d\dT\S+ changed=\d+ skipped_links=\d\n$/);

    const file = path.join(dir, real.index, 'opened-later');
    putFile(file, '');
    fs.chmodSync(file, 0o644);
    expect(said(() => preparePrivateDbFile(db()))).toEqual([]);
    expect(modeOf(file), 'what is opened later is the wish of its owner').toBe(0o644);
    if (!isCopied || folders.index.kind === 'link') return;
    const copy = path.join(tempDir('copy'), 'config'); // as it comes to another computer, where all of it is open
    fs.cpSync(dir, copy, { recursive: true, verbatimSymlinks: true });
    for (const name of ['', ...fs.readdirSync(path.join(copy, real.index))]) if (fs.lstatSync(path.join(copy, real.index, name)).isFile()) chmod(path.join(copy, real.index, name), 0o644);
    chmod(path.join(copy, real.index), 0o755);
    dir = copy;
    said(() => preparePrivateDbFile(db()));
    expect([modeOf(path.dirname(db())), modeOf(db())]).toEqual([0o700, 0o600]);
  }, { runs: 200 });

  it('of somebody else is not closed because a database in it was named; the database is, with what SQLite keeps beside it, when it is made', () => {
    const folder = tempDir('shared');
    const file = path.join(folder, 'db.sqlite');
    fs.chmodSync(folder, 0o755);
    preparePrivateDbFile(path.join(folder, 'new', 'db.sqlite'));
    preparePrivateDbFile(file);
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE t (n)');
    expect(['', 'new', 'db.sqlite', 'db.sqlite-wal', 'db.sqlite-shm'].map((name) => modeOf(path.join(folder, name)))).toEqual([0o755, 0o700, 0o600, 0o600, 0o600]);
    db.close();
    fs.chmodSync(file, 0o644);
    preparePrivateDbFile(file);
    expect([modeOf(file), fs.statSync(file).size > 0]).toEqual([0o644, true]);
  });
});

describe('the settings', () => {
  const name = fc.stringMatching(/^[\w가-힣][\w가-힣 .-]{0,8}$/).map((text) => text.trim());
  const gap = fc.constantFrom('', ' ', '  ', '\t');
  forAll('name the projects to leave out in a list or a file: as they are written, without gaps, empty places and notes', [
    fc.array(fc.tuple(gap, fc.oneof(name, fc.constant('')), gap), { maxLength: 6 }), fc.boolean(), name,
  ], (entries, inFile, other) => {
    machine();
    const names = entries.map(([, text]) => text).filter(Boolean);
    const written = entries.map((parts) => parts.join(''));
    delete process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS;
    if (inFile) putFile(path.join(getIndexDir(), 'exclude.txt'), ['# a note', ...written, '  # one more', ''].join('\n'));
    else process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS = written.join(',');
    expect(getExcludedProjects()).toEqual(names);
    expect([isExcludedProject(other), ...names.map((one) => isExcludedProject(one))]).toEqual([names.includes(other), ...names.map(() => true)]);
    delete process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS;
    // The folder in which this plugin asks a model is no project, wherever the system keeps temporary folders.
    expect([LLM_WORKDIR_BASENAME, `-${other}-${LLM_WORKDIR_BASENAME}`, `-${other}-${LLM_WORKDIR_BASENAME}-docs`, `-${other}-x${LLM_WORKDIR_BASENAME}`].map((folder) => isExcludedProject(folder, []))).toEqual([true, true, false, false]);
  }, { runs: 200 });

  const agent = fc.record({ name, sourceDir: name.map((text) => `/agents/${text}`) });
  const noAgent = fc.constantFrom({ name: 'no folder' }, { sourceDir: 7, name: 'x' }, { sourceDir: '/x' }, { sourceDir: '', name: 'x' }, { sourceDir: '~/x', name: 'x' }, null);
  let lists = 0;
  forAll('name more agents, beside Claude Code, whose conversations are indexed; what is no agent with a folder is left out and told of once', [
    fc.array(fc.oneof({ weight: 3, arbitrary: agent.map((one) => [one, one]) }, noAgent.map((one) => [one])), { maxLength: 4 }), fc.constantFrom('', '', '[', '{}'), fc.boolean(),
  ], (agents, broken, inFile) => {
    const { home } = machine();
    const text = broken ? `${broken}${' '.repeat(++lists)}` : JSON.stringify(agents.map(([written]) => written));
    if (inFile) putFile(path.join(getIndexDir(), 'agent-sources.json'), text);
    else process.env.MEMORY_BANK_AGENT_SOURCES = text;
    const more = broken ? [] : agents.flatMap(([, right]) => right ?? []);
    const lines = said(() => { for (let i = 0; i < 2; i++) expect(getAgentSources()).toEqual([{ name: 'claude-code', sourceDir: path.join(home, '.claude', 'projects') }, ...more]); });
    delete process.env.MEMORY_BANK_AGENT_SOURCES;
    if (!broken && more.length === agents.length) expect(lines).toEqual([]);
    else if (inFile) expect(lines).toEqual([expect.stringMatching(/agent-sources\.json should be a JSON list .* what is not that is left out/)]);
    else expect(lines.length).toBeLessThanOrEqual(1);
  });
});

describe('a test', () => {
  const ON = { [TEST_GUARD_ENV]: '1' };
  const live = path.join(os.userInfo().homedir, '.config', 'superpowers');

  type Way = 'as it is' | 'dots' | 'link to it' | 'link to a link' | 'link that is not there yet';
  forAll('opens no database in the real folder, by whatever way it gets there, and any other', [
    fc.constantFrom<Way>('as it is', 'dots', 'link to it', 'link to a link', 'link that is not there yet'), fc.constantFrom('real', 'real/x', 'real-not', '.', 'other'), fc.constantFrom('', 'conversation-index', 'a/b'), fc.boolean(), fc.boolean(),
  ], (way, folder, below, isRootLinked, isOn) => {
    const top = fs.realpathSync(tempDir('guard'));
    for (const name of ['real/x', 'real-not', 'other']) fs.mkdirSync(path.join(top, name), { recursive: true });
    fs.symlinkSync(path.join(top, 'real'), path.join(top, 'by-link'));
    let file = path.join(top, folder, below, 'db.sqlite');
    if (way === 'dots') file = `${top}/other/../${folder}/./${below}/db.sqlite`;
    else if (way !== 'as it is') {
      let target = path.join(top, folder);
      if (way === 'link that is not there yet') target = file;
      if (way === 'link to a link') { fs.symlinkSync(path.relative(top, target) || '.', path.join(top, 'first')); target = 'first'; }
      fs.symlinkSync(target, path.join(top, 'link'));
      file = way === 'link that is not there yet' ? path.join(top, 'link') : path.join(top, 'link', below, 'db.sqlite');
    }
    const check = (): void => assertNotLiveDbUnderTest(file, { ...(isOn && ON), [TEST_GUARD_EXTRA_ROOT_ENV]: path.join(top, isRootLinked ? 'by-link' : 'real') });
    if (isOn && /^real(\/|$)/.test(folder)) expect(check).toThrow(/test guard: refusing to open/); else expect(check).not.toThrow();
  }, { runs: 300 });

  it('means the folder of the account, whatever it takes for its home, and nothing is made in it', () => {
    machine();
    for (const name of ['conversation-index/db.sqlite', 'x/backup.sqlite']) {
      expect(() => assertNotLiveDbUnderTest(path.join(live, name), ON)).toThrow(/test guard/);
      for (const env of [{}, { [TEST_GUARD_ENV]: '0' }]) expect(() => assertNotLiveDbUnderTest(path.join(live, name), env)).not.toThrow();
    }
    expect(() => assertNotLiveDbUnderTest(path.join(process.env.HOME!, '.config', 'superpowers', 'db.sqlite'), ON)).not.toThrow();
    const protectedDir = path.join(tempDir('stand-in'), 'live');
    Object.assign(process.env, { [TEST_GUARD_EXTRA_ROOT_ENV]: protectedDir, MEMORY_BANK_DB_PATH: path.join(protectedDir, 'conversation-index', 'db.sqlite') });
    expect(() => initDatabase()).toThrow(/test guard/);
    delete process.env[TEST_GUARD_EXTRA_ROOT_ENV];
    delete process.env.MEMORY_BANK_DB_PATH;
    expect(fs.existsSync(protectedDir)).toBe(false);
  });

  const FOLDERS = ['MEMORY_BANK_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TEST_PROJECTS_DIR'];
  it.each(['once', 'again, after one that took them away'])('has folders of its own %s, and asks no model of the user', () => {
    for (const name of FOLDERS) expect(process.env[name]).toMatch(new RegExp(`^${process.env.MEMORY_BANK_TEST_ROOT}/`));
    expect([process.env[TEST_GUARD_ENV], process.env.ANTHROPIC_BASE_URL]).toEqual(['1', process.env.MEMORY_BANK_TEST_LLM_BASE_URL || 'http://127.0.0.1:9']);
    for (const name of FOLDERS) delete process.env[name];
  });
});

it('a folder that is there keeps the mode it has', () => {
  const folder = tempDir('there');
  fs.chmodSync(folder, 0o750);
  expect([privateDir(folder), modeOf(folder)]).toEqual([folder, 0o750]);
});
