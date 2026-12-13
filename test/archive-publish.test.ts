import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import * as zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { copyArchiveIfNewer, finishArchiveIndex, prepareArchiveIndex, resolveArchiveFile, summaryPathFor, writeSummary } from '../src/archive-io.js';
import { getIndexStats } from '../src/stats.js';
import { syncConversations } from '../src/sync.js';

describe('archive snapshot publication', () => {
  let root: string, src: string, dest: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'local.jsonl-project-'));
    src = path.join(root, 'source.jsonl');
    dest = path.join(root, 'copy.jsonl');
    fs.writeFileSync(src, 'latest');
    fs.writeFileSync(dest, 'old');
    fs.utimesSync(dest, 1, 1);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('only rewrites the final conversation suffix and counts compressed summaries once', async () => {
    const dbPath = path.join(root, 'stats.db');
    const db = new Database(dbPath);
    try {
      db.exec('CREATE TABLE exchanges (project TEXT, timestamp TEXT, archive_path TEXT)');
      const insert = db.prepare('INSERT INTO exchanges VALUES (?, ?, ?)');
      for (const p of [dest, dest, src]) insert.run('demo', '2026-01-01', p);
    } finally { db.close(); }
    fs.writeFileSync(path.join(root, 'copy-summary.txt.zst'), 'exists');
    fs.mkdirSync(path.join(root, 'source-summary.txt'));
    expect(await getIndexStats(dbPath)).toMatchObject({
      totalExchanges: 3, totalConversations: 2, conversationsWithSummaries: 1, conversationsWithoutSummaries: 1,
    });
    expect(summaryPathFor(dest + '.zst')).toBe(path.join(root, 'copy-summary.txt'));
  });

  it('keeps the prior archive on a failed pre-publication handoff', () => {
    expect(() => copyArchiveIfNewer(src, dest, () => { throw Error('cannot queue'); })).toThrow('cannot queue');
    expect(fs.readFileSync(dest, 'utf8')).toBe('old');
    expect(fs.readdirSync(root).sort()).toEqual(['copy.jsonl','source.jsonl']);
  });

  it('does not publish an out-of-date source snapshot', () => {
    const copy = fs.copyFileSync;
    vi.spyOn(fs, 'copyFileSync').mockImplementationOnce((a,b,mode) => {
      copy(a,b,mode);
      fs.appendFileSync(src, ' appended');
    });
    expect(() => copyArchiveIfNewer(src, dest)).toThrow(/changed/i);
    expect(fs.readFileSync(dest, 'utf8')).toBe('old');
  });

  it('publishes private files once and skips unchanged input', () => {
    const notify = vi.fn();
    fs.writeFileSync(src, 'old + new');
    fs.utimesSync(src, 1, 1);
    expect(copyArchiveIfNewer(src, dest, notify)).toBe(true);
    expect(copyArchiveIfNewer(src, dest, notify)).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    const summary = summaryPathFor(dest);
    writeSummary(summary, 'hello');
    expect(fs.readFileSync(summary, 'utf8')).toBe('hello');
    if (process.platform !== 'win32') for (const file of [dest, summary]) {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it.each(['ol', 'new', 'wrong prefix'])('preserves the archive on a timestamp collision with %s', text => {
    fs.writeFileSync(src, text);
    fs.utimesSync(src, 1, 1);
    expect(() => copyArchiveIfNewer(src, dest)).toThrow(/conflict/i);
    expect(fs.readFileSync(dest, 'utf8')).toBe('old');
  });

  const compress = (zlib as { zstdCompressSync?: (data: Buffer) => Buffer }).zstdCompressSync;
  describe('equal timestamps with the compressed archive selected', () => {
    const line = '{"message":"이전"}\n';
    function setup(content: string, bytes = compress!(Buffer.from(line))): void {
      fs.writeFileSync(src, content);
      fs.writeFileSync(dest + '.zst', bytes);
      for (const f of [src, dest + '.zst']) fs.utimesSync(f, 2, 2);
      expect(resolveArchiveFile(dest)).toBe(dest + '.zst');
    }
    it('publishes the extension and indexes that exact variant once', () => {
      const longer = line + '{"message":"추가"}\n';
      setup(longer);
      const work = prepareArchiveIndex(src, dest);
      expect(work.copied).toBe(true);
      expect(work.generations).toHaveLength(1);
      expect(resolveArchiveFile(dest)).toBe(dest);
      expect(fs.readFileSync(dest, 'utf8')).toBe(longer);
      finishArchiveIndex(work);
      expect(prepareArchiveIndex(src, dest)).toMatchObject({ copied:false, generations:[] });
    });
    it('skips an exact match without replacing either file', () => {
      setup(line);
      expect(prepareArchiveIndex(src, dest)).toMatchObject({ copied:false, generations:[] });
      expect(fs.readFileSync(dest, 'utf8')).toBe('old');
    });
    it.each(['',line.replace('이전','이후'),line.replace('이전','이후')+line])('rejects conflicts: %j', value => {
      setup(value);
      expect(() => prepareArchiveIndex(src, dest)).toThrow(/conflict/i);
      expect(fs.readFileSync(dest, 'utf8')).toBe('old');
    });
    it('reports corrupt frames and enforces the decompression limit', () => {
      setup(line, Buffer.from('corrupt'));
      expect(() => prepareArchiveIndex(src, dest)).toThrow();
      setup(line);
      vi.stubEnv('MEMORY_BANK_MAX_DECOMPRESSED_BYTES','8');
      try { expect(() => prepareArchiveIndex(src, dest)).toThrow(); }
      finally { vi.unstubAllEnvs(); }
    });
  });

  it('checks for replacement during the pre-publication callback', () => {
    expect(() => copyArchiveIfNewer(src, dest, () => fs.writeFileSync(dest, 'concurrent writer'))).toThrow(/changed/i);
    expect(fs.readFileSync(dest, 'utf8')).toBe('concurrent writer');
  });

  it('a second process cannot publish between the final comparison and rename', () => {
    const newer = path.join(root, 'newer.jsonl');
    fs.writeFileSync(newer, 'latest + append');
    // Both source snapshots predate publication. The time of the copy
    // must not hide a newer source on the retry.
    fs.utimesSync(src, 2, 2);
    fs.utimesSync(newer, 3, 3);
    const rename = fs.renameSync;
    let otherStatus: number | null = null;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === dest) {
        const other = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
          import { copyArchiveIfNewer } from './src/archive-io.ts';
          try { copyArchiveIfNewer(process.argv[1], process.argv[2]); }
          catch (e) { if (/busy/.test(e.message)) process.exit(73); throw e; }
        `, newer, dest], { env: { ...process.env, HOME: root }, timeout: 10000 });
        otherStatus = other.status;
      }
      rename(from, to);
    });
    copyArchiveIfNewer(src, dest);
    expect(otherStatus).toBe(73);
    vi.restoreAllMocks();
    expect(copyArchiveIfNewer(newer, dest)).toBe(true);
    expect(fs.readFileSync(dest, 'utf8')).toBe('latest + append');
  });

  it('compares two consecutive revisions using source time even for same-size edits', () => {
    fs.utimesSync(src, 2, 2);
    expect(copyArchiveIfNewer(src, dest)).toBe(true);
    fs.writeFileSync(src, 'edited');
    fs.utimesSync(src, 3, 3);
    expect(copyArchiveIfNewer(src, dest)).toBe(true);
    expect(fs.readFileSync(dest, 'utf8')).toBe('edited');
    expect(copyArchiveIfNewer(src, dest)).toBe(false);
  });

  it('recovers an interrupted writer after its generation was marked but before rename', () => {
    const stopped = spawnSync(process.execPath, ['--import','tsx','--input-type=module','-e', `
      import fs from 'node:fs';
      import { prepareArchiveIndex } from './src/archive-io.ts';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === process.argv[2]) process.exit(77);
        rename(from, to);
      };
      prepareArchiveIndex(process.argv[1],process.argv[2]);
    `, src, dest], { env: { ...process.env, HOME: root }, timeout: 10000, encoding:'utf8' });
    expect(stopped.status, stopped.stderr).toBe(77);
    expect(fs.readFileSync(dest,'utf8')).toBe('old');
    const retry = prepareArchiveIndex(src, dest);
    expect(retry.copied).toBe(true);
    finishArchiveIndex(retry);
    expect(prepareArchiveIndex(src, dest).generations).toEqual([]);
    expect(fs.existsSync(dest + '.index-pending.d')).toBe(false);
  });

  it('migrates the earlier empty retry marker exactly once', () => {
    fs.utimesSync(src, 0, 0);
    fs.writeFileSync(dest + '.index-pending','');
    const work = prepareArchiveIndex(src, dest);
    expect(work.generations).toHaveLength(1);
    finishArchiveIndex(work);
    expect(prepareArchiveIndex(src, dest).generations).toEqual([]);
  });

  it('only removes its own generations if publication races the final unlink', () => {
    const work = prepareArchiveIndex(src, dest);
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(file => {
      fs.writeFileSync(src, 'later');
      fs.utimesSync(src, new Date(), new Date(Date.now() + 10000));
      prepareArchiveIndex(src, dest);
      unlink(file);
    });
    expect(() => finishArchiveIndex(work)).toThrow(/changed/i);
    fs.utimesSync(src, 1, 1);
    const retry = prepareArchiveIndex(src, dest);
    expect(retry.generations).toHaveLength(1);
    finishArchiveIndex(retry);
    expect(prepareArchiveIndex(src,dest).generations).toEqual([]);
  });

  it('does not read current archive contents on a regular no-op', () => {
    fs.utimesSync(src, 0, 0);
    const read = vi.spyOn(fs,'readSync');
    expect(prepareArchiveIndex(src, dest)).toMatchObject({ copied:false, generations:[] });
    expect(read).not.toHaveBeenCalled();
  });

  it('reuses a verified pair only while the two identities still match', async () => {
    const source = path.join(root, 'input');
    const archive = path.join(root, 'archive');
    const file = path.join(source, 'demo', 'chat.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'hello');
    fs.utimesSync(file, 2, 2);
    const sync = () => syncConversations(source, archive, { skipIndex: true, skipSummaries: true });
    expect((await sync()).copied).toBe(1);
    expect((await sync()).skipped).toBe(1);
    const read = vi.spyOn(fs,'readSync');
    expect((await sync()).skipped).toBe(1);
    expect(read).not.toHaveBeenCalled();
    fs.writeFileSync(file, 'other');
    fs.utimesSync(file, 2, 2);
    expect((await sync()).errors[0]?.error).toMatch(/conflict/i);
    expect(fs.readFileSync(path.join(archive,'demo','chat.jsonl'),'utf8')).toBe('hello');
  });

  it('does not overwrite a newer archive made by another writer', () => {
    const copy = fs.copyFileSync;
    vi.spyOn(fs, 'copyFileSync').mockImplementationOnce((a,b,mode) => {
      copy(a,b,mode);
      fs.writeFileSync(dest, 'another writer');
    });
    expect(() => copyArchiveIfNewer(src, dest)).toThrow(/changed/i);
    expect(fs.readFileSync(dest, 'utf8')).toBe('another writer');
  });
});
