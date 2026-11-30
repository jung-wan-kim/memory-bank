import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../src/embeddings.js', async (io) => ({
  ...(await io<typeof import('../src/embeddings.js')>()),
  initEmbeddings: async () => {},
  generateEmbedding: async () => new Array(384).fill(0.01),
  generateExchangeEmbedding: async () => new Array(384).fill(0.01),
}));

const SID = '8e2a4c10-5b91-4d3e-a712-9f01bc34de56';
const SLUG = '-tmp-codex-multi-agent';

function buildTranscript(sessionId: string): string {
  const base = Date.now() - 3_600_000;
  const meta = { isSidechain: false, sessionId, cwd: '/tmp/codex-multi-agent', version: '2.1.0', gitBranch: 'main' };
  return [
    JSON.stringify({
      ...meta,
      type: 'user',
      uuid: 'u-0',
      parentUuid: null,
      timestamp: new Date(base).toISOString(),
      message: { role: 'user', content: '보조 에이전트 세션 트랜스크립트 인덱싱 경로를 점검해 주세요.' },
    }),
    JSON.stringify({
      ...meta,
      type: 'assistant',
      uuid: 'a-0',
      parentUuid: 'u-0',
      timestamp: new Date(base + 10_000).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'MEMORY_BANK_AGENT_SOURCES 의 모든 루트를 순회해 색인하고 ENOENT 는 안전하게 건너뜁니다.' }],
      },
    }),
  ].join('\n') + '\n';
}

describe('multi-agent session preindex & ENOENT resilience (TC-AGENT-001, H-002)', () => {
  let tmp: string;
  let savedHome: string | undefined;
  let savedTestProjectsDir: string | undefined;
  let savedAgentSources: string | undefined;
  let savedTestDbPath: string | undefined;
  let savedTestArchiveDir: string | undefined;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-agent-preindex-'));
    savedHome = process.env.HOME;
    savedTestProjectsDir = process.env.TEST_PROJECTS_DIR;
    savedAgentSources = process.env.MEMORY_BANK_AGENT_SOURCES;
    savedTestDbPath = process.env.TEST_DB_PATH;
    savedTestArchiveDir = process.env.TEST_ARCHIVE_DIR;
    savedConfigDir = process.env.MEMORY_BANK_CONFIG_DIR;

    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    delete process.env.TEST_PROJECTS_DIR;
    process.env.MEMORY_BANK_CONFIG_DIR = path.join(tmp, 'config');
    process.env.TEST_ARCHIVE_DIR = path.join(tmp, 'archive');
    process.env.TEST_DB_PATH = path.join(tmp, 'db.sqlite');
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedTestProjectsDir === undefined) delete process.env.TEST_PROJECTS_DIR;
    else process.env.TEST_PROJECTS_DIR = savedTestProjectsDir;
    if (savedAgentSources === undefined) delete process.env.MEMORY_BANK_AGENT_SOURCES;
    else process.env.MEMORY_BANK_AGENT_SOURCES = savedAgentSources;
    if (savedTestDbPath === undefined) delete process.env.TEST_DB_PATH;
    else process.env.TEST_DB_PATH = savedTestDbPath;
    if (savedTestArchiveDir === undefined) delete process.env.TEST_ARCHIVE_DIR;
    else process.env.TEST_ARCHIVE_DIR = savedTestArchiveDir;
    if (savedConfigDir === undefined) delete process.env.MEMORY_BANK_CONFIG_DIR;
    else process.env.MEMORY_BANK_CONFIG_DIR = savedConfigDir;

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('TC-AGENT-001 & H-002: skips missing agent roots (ENOENT) and discovers + preindexes transcripts from secondary MEMORY_BANK_AGENT_SOURCES', async () => {
    const missingRoot = path.join(tmp, 'missing-agent-root');
    const codexRoot = path.join(tmp, 'codex-projects');
    const projectDir = path.join(codexRoot, SLUG);
    fs.mkdirSync(projectDir, { recursive: true });
    const transcriptFile = path.join(projectDir, `${SID}.jsonl`);
    fs.writeFileSync(transcriptFile, buildTranscript(SID));

    process.env.MEMORY_BANK_AGENT_SOURCES = JSON.stringify([
      { name: 'ghost-agent', sourceDir: missingRoot },
      { name: 'codex', sourceDir: codexRoot },
    ]);

    const { findSessionTranscript, preindexSession } = await import('../src/session-preindex.js');
    const { initDatabase } = await import('../src/db.js');

    expect(findSessionTranscript(SID)).toBe(transcriptFile);
    expect(await preindexSession(SID)).toEqual({ status: 'indexed' });

    const db = initDatabase();
    try {
      const rows = db
        .prepare('SELECT session_id, coding_agent FROM exchanges WHERE session_id = ?')
        .all(SID) as Array<{ session_id: string; coding_agent: string }>;
      expect(rows).toEqual([{ session_id: SID, coding_agent: 'codex' }]);
    } finally {
      db.close();
    }
  });
});
