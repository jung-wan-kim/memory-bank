/** How the questions to the database are answered: by which index, and how many of the rows with the texts are read. */
import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { pendingFacts } from '../src/consolidate-health.js';
import { initDatabase } from '../src/db.js';
import { findFactsByTags, listTags } from '../src/fact-tags.js';
import { formatCrossProjectInsights, formatFactSearch, formatFactTrace, formatGraphExploration, formatGraphStats } from '../src/facts-tool.js';
import { selectInjectFacts } from '../src/inject-select.js';
import { ontologyTree } from '../src/ontology-db.js';
import { getSearchDb, searchConversationsDetailed, searchMultipleConcepts, type SearchOptions } from '../src/search.js';
import { getTopFacts } from '../src/top-facts.js';
import { placed } from './kit/embeddings.js';
import { addFact, addTurn, day, vecAt } from './kit/rows.js';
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
/** The plan does not depend on the values, only there have to be as many, or of those names. */
function planOf(db: Database.Database, sql: string): string[] {
  const named = Object.fromEntries([...sql.matchAll(/:([a-z]\w*)/gi)].map(([, name]) => [name, null]));
  const values = Object.keys(named).length > 0 ? [named] : new Array<null>(sql.split('?').length - 1).fill(null);
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as Array<{ detail: string }>).map(({ detail }) => detail);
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

it.each(['without statistics', 'with them', 'with some from before there were these indexes'])('what is asked of the facts finds them in an index, also when an older version has put its own back, %s', async (state) => {
  machine();
  const db = initDatabase();
  db.transaction(() => {
    for (let n = 0; n < 1500; n++) addFact(db, { fact: `rule ${n}`, project: n % 5 > 0 ? `/w/${n % 40}` : null, near: vecAt(n / 1500, 1 + (n % 380)), at: day(n % 60) });
  })();
  db.exec(`UPDATE facts SET tags = '["a"]' WHERE rowid % 9 = 0; CREATE INDEX IF NOT EXISTS idx_facts_active ON facts(is_active)`);
  if (state !== 'without statistics') db.exec('ANALYZE');
  // An analysis with a limit takes the active facts for a few.
  if (/before/.test(state)) db.exec(`UPDATE sqlite_stat1 SET stat = '1500 40 5 1' WHERE idx = 'idx_facts_active_created_id'; UPDATE sqlite_stat1 SET stat = '1500 40' WHERE idx = 'idx_facts_active';
    DELETE FROM sqlite_stat1 WHERE idx IN ('idx_facts_tags', 'idx_facts_category', 'idx_facts_ontology')`);
  const [query, project, near] = ['rule', '/w/3', vecAt(0)];
  const WAYS: Record<string, (db: Database.Database) => unknown> = {
    search_facts: (db) => formatFactSearch(db, near, { query, project, limit: 5 }), trace_fact: (db) => formatFactTrace(db, near, { query, project, limit: 5 }),
    explore_graph: (db) => formatGraphExploration(db, near, { query, project, hops: 2 }), graph_stats: formatGraphStats, search_ontology: ontologyTree,
    cross_project_insights: (db) => formatCrossProjectInsights(db, near, { query, currentProject: project, limit: 5 }), 'a prompt': (db) => selectInjectFacts(db, near, 0, project),
    'the beginning of a session': (db) => getTopFacts(db, project), list_tags: (db) => listTags(db, { project }), 'a tag': (db) => findFactsByTags(db, ['a'], { project }),
    'what is to be compared': (db) => pendingFacts(db, 5),
  };
  for (const [name, way] of Object.entries(WAYS)) {
    const asked = (await askedBy(async () => way(getSearchDb()))).filter(({ sql }) => /\bfacts\b/.test(sql));
    expect(asked.length, name).toBeGreaterThan(0);
    for (const { sql, plan } of asked) {
      const where = `${name}: ${sql}`;
      const readAll = plan.filter((step) => /^SCAN (facts|f)\b(?!.* COVERING INDEX)|^SEARCH (facts|f) USING INDEX \w+ \(is_active=\?\)/.test(step));
      expect(readAll, where).toEqual([]);
      if (name === 'what is to be compared') expect(plan.join(), where).not.toContain('TEMP B-TREE');
    }
  }
});
