import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../src/db.js';
import { insertFact, searchFactsFiltered, setFactKorean } from '../src/fact-db.js';
import { searchFactsForQuery } from '../src/fact-ranking.js';
import { formatFactSearch } from '../src/facts-tool.js';
import { QUERY_VECTOR, vecAt } from './helpers/search-seed.js';

const PROJECT = '/work/project-a';
let dir: string;
let db: Database.Database;
const before = process.env.MEMORY_BANK_DB_PATH;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-fact-ranking-'));
  process.env.MEMORY_BANK_DB_PATH = path.join(dir, 'db.sqlite');
  db = initDatabase();
});
afterEach(() => {
  db.close();
  if (before === undefined) delete process.env.MEMORY_BANK_DB_PATH; else process.env.MEMORY_BANK_DB_PATH = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

let axis = 0;
const fact = (text: string, theta: number, project = PROJECT): string => insertFact(db, {
  fact: text, category: 'knowledge', scope_type: 'project', scope_project: project, source_exchange_ids: [],
  embedding: vecAt(theta, 1 + (axis++ % 300)),
});
const search = (query: string, over = {}) => searchFactsForQuery(db, query, QUERY_VECTOR, { project: PROJECT, limit: 3, ...over });
const idsOf = ({ results }: ReturnType<typeof search>) => results.map((r) => r.fact.id);

describe('facts for a query someone wrote', () => {
  it('among facts about equally near, the one with the words of the query comes first', () => {
    const near = [0, 1, 2, 3].map((i) => fact(`A deploy rule number ${i}`, 0.2 + i / 100));
    const named = fact('The quokka tunnel listens on port 3100', 0.3);
    expect(searchFactsFiltered(db, QUERY_VECTOR, { project: PROJECT, limit: 3 }).results.map((r) => r.fact.id)).toEqual(near.slice(0, 3));
    expect(idsOf(search('quokka port'))).toEqual([named, near[0], near[1]]);
  });

  it('without a word in common the order is the one of the distance', () => {
    const near = [0, 1, 2].map((i) => fact(`A deploy rule number ${i}`, 0.2 + i / 100));
    expect(idsOf(search('전혀 다른 말'))).toEqual(near);
  });

  it('a word does not lift a fact over one that is much nearer', () => {
    const nearest = fact('The release goes out on Mondays', 0.05);
    const far = fact('A quokka was seen near the office', 1.1);
    expect(idsOf(search('quokka release day', { threshold: 0.3 }))).toEqual([nearest, far]);
  });

  it('the Korean sentence of a fact counts too', () => {
    fact('Deploys need an approval', 0.2);
    const korean = fact('Settings are checked by the hook', 0.25);
    setFactKorean(db, korean, '권한설정은 훅이 검사한다', vecAt(0.26, 299));
    expect(idsOf(search('권한 설정을'))[0]).toBe(korean);
  });

  it('returns no more than the limit, with the copies of a sentence folded', () => {
    const first = fact('The quokka check runs nightly', 0.2);
    const copy = fact('The quokka check  runs nightly', 0.21);
    for (let i = 0; i < 30; i++) fact(`Other rule ${i}`, 0.25 + i / 1000);
    const { results } = search('quokka check', { foldSameText: true });
    expect(results).toHaveLength(3);
    expect(results[0].fact.id).toBe(first);
    expect(results[0].duplicateIds).toEqual([copy]);
  });

  it('hits beyond the limit do not make a filled answer count as cut short', () => {
    for (let i = 0; i < 5; i++) fact(`Local rule ${i}`, 0.1 + i / 100);
    db.transaction(() => { for (let i = 0; i < 300; i++) fact(`Elsewhere ${i}`, 0.2 + i / 10_000, '/work/project-b'); })();
    expect(search('rule')).toMatchObject({ truncated: false });
    expect(formatFactSearch(db, QUERY_VECTOR, { query: 'rule', project: PROJECT, limit: 3 })).toMatch(/Results: 3\n/);
  });

  it('an empty store gives an empty answer', () => {
    expect(search('anything').results).toEqual([]);
  });
});
