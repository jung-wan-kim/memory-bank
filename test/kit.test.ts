import { describe, it, expect, vi } from 'vitest';
import * as fc from 'fast-check';
import fs from 'node:fs';
import Database from 'better-sqlite3';
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
import * as embeddings from '../src/embeddings.js';
import { emptyDb, machine, runNode } from './kit/world.js';
import { forAll } from './kit/property.js';
import { anyTranscript, SESSION, turn } from './kit/transcript.js';
import { EMBEDDING_VERSION } from '../src/embedding-version.js';
import { parseConversation } from '../src/parser.js';

/** The tools of the tests do what the tests take for granted. */
describe('test kit', () => {
  it('an empty database has the schema and is a new one every time', () => {
    const a = emptyDb();
    a.prepare("INSERT INTO facts (id, fact, scope_type, created_at, updated_at) VALUES ('a', 'b', 'global', 'x', 'x')").run();
    expect(emptyDb().prepare('SELECT count(*) FROM facts').pluck().get()).toBe(0);
    expect(a.prepare('SELECT count(*) FROM facts').pluck().get()).toBe(1);
  });

  it('the stand-in for the model offers everything the real module does', async () => {
    const real = await vi.importActual<object>('../src/embeddings.js');
    expect(Object.keys(await import('./kit/embeddings.js'))).toEqual(expect.arrayContaining(Object.keys(real)));
    const [q, near, far] = await Promise.all(['배포 설정', '배포 설정 변경', 'weather'].map((t) => embeddings.generateEmbedding(t)));
    const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);
    expect(cosine(q, near)).toBeGreaterThan(cosine(q, far));
  });

  it('a program runs on a machine of its own, with stand-ins for the models', () => {
    const m = machine();
    fs.mkdirSync(`${m.projects}/-p`);
    fs.writeFileSync(`${m.projects}/-p/${SESSION}.jsonl`, turn('question', 'an answer that is worth a summary') + turn('another one', 'and its answer, long enough too'));
    const r = runNode('dist/sync-cli.js', [], { answer: '<summary>short</summary>' });
    expect(r.err + r.out).toContain('Copied: 1');
    expect(r.asked).toHaveLength(1);
    expect(fs.readFileSync(`${m.archive}/-p/${SESSION}-summary.txt`, 'utf8')).toBe('short');
    const db = new Database(m.dbFile);
    expect(db.prepare('SELECT user_message, embedding_version FROM exchanges').all()).toEqual(
      ['question', 'another one'].map((user_message) => ({ user_message, embedding_version: EMBEDDING_VERSION })));
    db.close();
    const failed = runNode('dist/sync-cli.js', [], { failure: 'no login', env: { HOME: m.home } });
    expect(failed.status).toBe(0); // there is a summary already: it does not ask again
  });

  forAll('transcripts come in all sizes and are read without an error', [anyTranscript], async (lines) => {
    const file = `${machine().dir}/t.jsonl`;
    fs.writeFileSync(file, lines.join(''));
    const exchanges = await parseConversation(file, 'p', file);
    fc.pre(exchanges.length > 0);
    expect(exchanges.every((e) => e.lineStart <= e.lineEnd)).toBe(true);
  });
});
