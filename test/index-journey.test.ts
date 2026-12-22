/** From transcripts to an answer with the real embedding model; every other test has a stand-in for it. */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { readArchiveLineRange } from '../src/archive-io.js';
import { generateEmbedding, generateExchangeEmbedding } from '../src/embeddings.js';
import { indexSession } from '../src/indexer.js';
import { searchConversations } from '../src/search.js';
import { readConversationRange } from '../src/show.js';
import { conversationSources, syncConversations } from '../src/sync.js';
import { line, turn } from './kit/transcript.js';
import { machine, REPO } from './kit/world.js';

const similarity = (a: number[], b: number[]): number => a.reduce((sum, x, i) => sum + x * b[i], 0);

describe('with the real model', () => {
  it('a vector has 384 numbers and the length one, whatever the text; near texts have near vectors', async () => {
    for (const text of ['', 'x', '배포 설정을 바꿨습니다', 'word '.repeat(5000)]) {
      const vector = await generateEmbedding(text);
      expect(vector).toHaveLength(384);
      expect(similarity(vector, vector)).toBeCloseTo(1, 4);
    }
    const asked = await generateEmbedding('TypeScript programming language', 'query');
    const [near, far] = [await generateEmbedding('TypeScript coding language'), await generateEmbedding('cooking pasta recipe')];
    expect(similarity(asked, near)).toBeGreaterThan(similarity(asked, far) + 0.05);
    const [plain, same] = [await generateExchangeEmbedding('q', 'a'), await generateExchangeEmbedding('q', 'a', [])];
    const withTools = await generateExchangeEmbedding('q', 'a', ['Read']);
    expect(similarity(plain, same)).toBeCloseTo(1, 5);
    expect(similarity(plain, withTools)).toBeLessThan(0.9999);
  }, 120_000);

  it('the stand-in that every other test has offers all that the real module does', async () => {
    expect(Object.keys(await import('./kit/embeddings.js'))).toEqual(expect.arrayContaining(Object.keys(await import('../src/embeddings.js'))));
  });

  it('what was said is found by its own words, by others and in another language, and read at the lines the search names', async () => {
    const m = machine();
    const id = (n: number): string => `0000000${n}-0000-4000-8000-000000000000`;
    const file = (n: number): string => path.join(m.projects, '-app', `${id(n)}.jsonl`);
    fs.mkdirSync(path.dirname(file(1)));
    fs.writeFileSync(file(1), turn('어제 배포가 왜 실패했지?', '인증 토큰이 만료돼서 배포가 멈췄습니다. 토큰을 새로 발급하고 다시 배포했습니다.'));
    fs.writeFileSync(file(2), turn('파스타는 얼마나 삶아?', '소금을 넣은 물에 8분 삶고 면수를 조금 남겨 두세요.'));
    fs.copyFileSync(path.join(REPO, 'test/fixtures/short-conversation.jsonl'), file(3));
    expect((await syncConversations(conversationSources())).errors).toEqual([]);
    fs.appendFileSync(file(2), line('user', '소스는 어떻게 만들어?') + line('assistant', '마늘을 올리브유에 볶고 토마토를 넣어 20분 끓입니다.'));
    await indexSession(id(2), 1, true);

    const questions: Array<[string, 'both' | 'vector' | 'text', number, string]> = [
      ['토큰 만료', 'text', 1, '배포가 멈췄습니다'], ['why did the release break yesterday', 'vector', 1, '배포가 멈췄습니다'], ['배포 실패 원인', 'both', 1, '배포가 멈췄습니다'],
      ['토마토 소스 끓이는 시간', 'both', 2, '토마토를 넣어 20분'], ['how to cook tomato sauce', 'vector', 2, '토마토를 넣어 20분'],
    ];
    for (const [question, mode, n, said] of questions) {
      const [{ exchange }] = await searchConversations(question, { mode, limit: 3 });
      expect(path.basename(exchange.archivePath), question).toBe(`${id(n)}.jsonl`);
      const { archivePath, lineStart: startLine, lineEnd: endLine } = exchange;
      expect((await readArchiveLineRange(archivePath, { startLine, endLine })).lines.map(({ text }) => text).join('\n'), question).toContain(said);
      expect(await readConversationRange(archivePath, { startLine, endLine }), question).toContain(said);
    }
    const db = new Database(m.dbFile, { readonly: true });
    expect(db.prepare('SELECT count(*) = (SELECT count(*) FROM vec_exchanges_rowids) FROM exchanges WHERE archive_path LIKE ?').pluck().get('%')).toBe(1);
    db.close();
  }, 120_000);
});
