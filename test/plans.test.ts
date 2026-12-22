/** How the questions to the database are answered: by which index, and how many of the rows with the texts are read. */
import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { initDatabase } from '../src/db.js';
import { getSearchDb, searchConversationsDetailed, searchMultipleConcepts, type SearchOptions } from '../src/search.js';
import { placed } from './kit/embeddings.js';
import { addTurn, day, vecAt } from './kit/rows.js';
import { machine } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));

interface Asked { sql: string; calls: number; plan: string[] }
/** The statements `run` asks the shared connection, how often each is asked, and how SQLite goes about it. */
async function askedBy(run: () => Promise<unknown>): Promise<Asked[]> {
  getSearchDb().close(); // a new connection prepares every statement again
  const db = getSearchDb();
  const prepare = db.prepare.bind(db);
  const calls = new Map<string, number>();
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    calls.set(sql, calls.get(sql) ?? 0);
    for (const method of ['get', 'all', 'iterate', 'run'] as const) {
      const ask = (statement[method] as (...values: unknown[]) => unknown).bind(statement);
      Object.assign(statement, { [method]: (...values: unknown[]) => { calls.set(sql, calls.get(sql)! + 1); return ask(...values); } });
    }
    return statement;
  }) as typeof db.prepare;
  expect(JSON.stringify(await run())).not.toContain('like-scan');
  db.prepare = prepare as typeof db.prepare;
  return [...calls].filter(([sql]) => /^\s*(SELECT|WITH)/i.test(sql)).map(([sql, n]) => ({ sql, calls: n, plan: planOf(db, sql) }));
}
/** The plan does not depend on the values, only their number has to be right. */
function planOf(db: Database.Database, sql: string): string[] {
  for (let n = 0; n < 20; n++) {
    try {
      return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...new Array<null>(n).fill(null)) as Array<{ detail: string }>).map(({ detail }) => detail);
    } catch (error) {
      if (!/Too (few|many) parameter values/.test(String(error))) throw error;
    }
  }
  throw new Error(`could not bind: ${sql}`);
}

describe('a search', () => {
  machine();
  const db = initDatabase();
  db.transaction(() => {
    for (let n = 0; n < 5000; n++) {
      addTurn(db, {
        id: `t${n}`, project: `-w-${n % 7}`, archivePath: `/archive/-w-${n % 7}/${n % 90}.jsonl`, lineStart: n * 10 + 1, lineEnd: n * 10 + 5, timestamp: day(n % 60),
        codingAgent: n < 10 ? 'antigravity' : n % 50 === 0 ? 'codex' : 'claude-code', userMessage: `common ${'and other '.repeat(n % 23)}words of turn ${n}`, assistantMessage: n % 100 === 0 ? 'zebra crossing' : 'nothing else',
        vector: vecAt((n % 1500) / 1000),
      });
    }
  })();
  const filters: SearchOptions[] = [{}, { coding_agent: 'claude-code' }, { coding_agent: 'codex' }, { after: '2026-04-01' }, { include_noise: true }];
  const searches = (options: SearchOptions): Record<string, () => Promise<unknown>> => ({
    ...Object.fromEntries((['both', 'text', 'vector'] as const).flatMap((mode) =>
      ['common words zebra', 'common words'].map((query) => [`${mode} ${query}`, () => searchConversationsDetailed(query, { ...options, mode })]))),
    concepts: () => searchMultipleConcepts(['common words', 'zebra'], options),
  });
  it.each(['without statistics', 'with them'])('goes from the words and the vectors to the turns, never through all turns, %s', async (state) => {
    if (state === 'with them') db.exec('ANALYZE');
    for (const options of filters) {
      for (const [name, search] of Object.entries(searches(options))) {
        const asked = await askedBy(search);
        const what = `${name} ${JSON.stringify(options)}`;
        for (const { sql, calls, plan } of asked) {
          const scans = plan.filter((step) => /^SCAN (?!sqlite_master|passage_texts|.*(VIRTUAL TABLE|CONSTANT ROW|COVERING INDEX))/.test(step)); // narrow tables
          expect(scans, `${what}: ${sql}`).toEqual([]);
          // What has a word or is near a vector is where a statement begins. Behind another table it would be looked for once for every row of that.
          expect(plan.findIndex((step) => /VIRTUAL TABLE INDEX 0:(M|3\{)/.test(step)), `${what}: ${sql}`).toBeLessThan(1);
          if (/MATCH/.test(sql)) expect(calls, `${what}: ${sql}`).toBeLessThanOrEqual(12);
          if (/CAST\(user_message/.test(sql)) expect(calls, `${what}: turns read`).toBeLessThanOrEqual(120);
        }
      }
    }
  }, 120_000);
  it('finds the few turns that pass behind more that do not than it ever looks at', async () => {
    placed.set('common words', vecAt(1.4)); // the ten are the farthest from it
    const { results } = await searchConversationsDetailed('common words', { coding_agent: 'antigravity', limit: 20 });
    expect(results.map(({ exchange }) => exchange.id).sort()).toEqual(Array.from({ length: 10 }, (_, n) => `t${n}`));
  });
  it('that no turn can answer looks for none', async () => {
    for (const search of Object.values(searches({ coding_agent: 'nobody' }))) {
      for (const { sql, calls } of await askedBy(search)) if (/MATCH/.test(sql)) expect(calls, sql).toBe(0);
    }
  });
});
