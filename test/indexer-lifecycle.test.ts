import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { indexConversations, indexSession, indexUnprocessed } from '../src/indexer.js';

const close = vi.hoisted(() => vi.fn());
vi.mock('../src/db.js', () => ({ initDatabase: () => ({ close }) }));
vi.mock('../src/embeddings.js', () => ({ initEmbeddings: async () => { throw new Error('model unavailable'); } }));
vi.mock('../src/index-exchanges.js', () => ({ indexExchanges: vi.fn() }));

it('closes every indexer connection even when the model cannot load', async () => {
  const dir = path.join(process.env.TEST_PROJECTS_DIR!, 'demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'example.jsonl'), '{}');
  for (const run of [() => indexConversations(), () => indexSession('example'), () => indexUnprocessed()]) {
    close.mockClear();
    await expect(run()).rejects.toThrow('model unavailable');
    expect(close).toHaveBeenCalledOnce();
  }
});
