import { describe, it, expect } from 'vitest';
import {
  compareVersions,
  syncHolderMustEnd,
  staleWorkerVersion,
} from '../src/version-guard.js';

const CACHE = '/Users/u/.claude/plugins/cache/memory-bank-dev/memory-bank';

describe('compareVersions', () => {
  it('orders numerically, not lexically', () => {
    expect(compareVersions('1.3.3', '1.4.3')).toBe(-1);
    expect(compareVersions('1.4.3', '1.3.3')).toBe(1);
    expect(compareVersions('1.4.3', '1.4.3')).toBe(0);
    expect(compareVersions('1.10.0', '1.9.9')).toBe(1); // lexical sort would say 1.10 < 1.9
  });

  it('treats missing parts as 0', () => {
    expect(compareVersions('1.4', '1.4.0')).toBe(0);
    expect(compareVersions('1.4', '1.4.1')).toBe(-1);
  });
});

describe('syncHolderMustEnd', () => {
  const HOUR = 60 * 60 * 1000;
  const held = (version: string) => JSON.stringify({ pid: 9, version, startedAt: 0 });

  it('ends a holder that runs an older version (a lock without one was made before there were versions in it)', () => {
    expect(syncHolderMustEnd(held('1.3.3'), 0, '1.4.4')).toMatch(/1\.3\.3/);
    expect(syncHolderMustEnd('36387\n', 0, '1.4.4')).toBeTruthy();
  });

  it('leaves the same or a newer version alone until it has run for hours', () => {
    for (const version of ['1.4.4', '1.5.0']) {
      expect(syncHolderMustEnd(held(version), HOUR, '1.4.4')).toBeNull();
      expect(syncHolderMustEnd(held(version), 23 * HOUR, '1.4.4')).toBeTruthy();
    }
  });
});

describe('staleWorkerVersion', () => {
  it('matches older-version detached workers', () => {
    expect(staleWorkerVersion(`node ${CACHE}/1.3.3/dist/sync-cli.js`, '1.4.4')).toBe('1.3.3');
    expect(staleWorkerVersion(`node ${CACHE}/1.3.3/scripts/backfill-extract-worker.js`, '1.4.4')).toBe('1.3.3');
    expect(staleWorkerVersion(`node ${CACHE}/1.4.0/scripts/fact-consolidate-worker.js`, '1.4.4')).toBe('1.4.0');
    expect(staleWorkerVersion(`node ${CACHE}/1.2.2/scripts/reembed-worker.js`, '1.4.4')).toBe('1.2.2');
  });

  it('never matches same or newer versions', () => {
    expect(staleWorkerVersion(`node ${CACHE}/1.4.4/dist/sync-cli.js`, '1.4.4')).toBeNull();
    expect(staleWorkerVersion(`node ${CACHE}/1.5.0/dist/sync-cli.js`, '1.4.4')).toBeNull();
  });

  it('never matches MCP servers or wrappers (owned by live sessions)', () => {
    expect(staleWorkerVersion(`node ${CACHE}/1.3.3/dist/mcp-server.js`, '1.4.4')).toBeNull();
    expect(staleWorkerVersion(`node ${CACHE}/1.3.3/cli/mcp-server-wrapper.js`, '1.4.4')).toBeNull();
  });

  it('never matches unrelated processes or dev checkouts', () => {
    expect(staleWorkerVersion('node /Users/u/Project/Claude/memory-bank/dist/sync-cli.js', '1.4.4')).toBeNull();
    expect(staleWorkerVersion('node /some/other/app/sync-cli.js', '1.4.4')).toBeNull();
    expect(staleWorkerVersion('grep memory-bank', '1.4.4')).toBeNull();
  });
});
