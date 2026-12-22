/** What is counted of the index: `memory-bank analyze`, `memory-bank stats` (src/analyze.ts, src/stats.ts), and the numbers of the benches. */
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { beforeEach, expect, vi } from 'vitest';
import { copyVectors } from '../bench/bench.mjs';
import { invisibleToVectorSearch } from '../bench-perf.mjs';
import { analyzeHistory, formatAnalysisMarkdown, mdCell } from '../src/analyze.js';
import { summaryPathFor } from '../src/archive-io.js';
import { EMBEDDING_VERSION } from '../src/embedding-version.js';
import { getExtractionConfig, pendingExtractionCoreQuery } from '../src/pending-extraction.js';
import { columnsOf } from '../src/sql.js';
import { formatStats, getIndexStats } from '../src/stats.js';
import { embeddingToVecBlob, factVecTableDdl, getVecQuant, nearest, putVector, storedVector } from '../src/vectors.js';
import { unit } from './kit/embeddings.js';
import { forAll } from './kit/property.js';
import { addFact, addTurn, day, vecAt } from './kit/rows.js';
import { emptyDb, tempDir } from './kit/world.js';

vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
const said: string[] = [];
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation((text) => { said.push(String(text)); }); });

const PROJECTS = ['-w-app', '-w-a|b', '-w-c\\', '-w-d\r\n# x', '-w----'];
const FOLDERS = ['/w/app', '/w/내 앱', null];
/** The name Claude Code gives the folder with the transcripts of a project. */
const slugOf = (folder: string): string => folder.replace(/[^a-zA-Z0-9]/g, '-');
const FILES = ['c1.jsonl', 'c2.jsonl', 'agent-7.jsonl', 'rollout-1.jsonl', 's/subagents/x.jsonl'];
const anyIndex = fc.record({
  turns: fc.array(fc.record({
    project: fc.nat(4), file: fc.nat(4), session: fc.option(fc.nat(3)), day: fc.option(fc.nat(70)), side: fc.boolean(),
  }), { maxLength: 14 }),
  summaries: fc.subarray(FILES),
  states: fc.array(fc.tuple(fc.nat(3), fc.constantFrom(-4, -2, -1, 0, 3), fc.nat(3)), { maxLength: 4 }),
  facts: fc.array(fc.record({ category: fc.constantFrom('decision', 'pattern', null), scope: fc.nat(2), active: fc.constantFrom(1, 1, 0, null), domain: fc.option(fc.nat(1)) }), { maxLength: 10 }),
});
const count = <T>(items: readonly T[], keyOf: (item: T) => string): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const item of items) counts[keyOf(item)] = (counts[keyOf(item)] ?? 0) + 1;
  return counts;
};
const distinct = (values: readonly unknown[]): number => new Set(values.filter((value) => value !== null)).size;

type Index = typeof anyIndex extends fc.Arbitrary<infer T> ? T : never;
/** A database with this in it, and the transcripts and summaries next to it. */
function make({ turns, summaries, states, facts }: Index): { db: Database.Database; archive: string; dbPath: string } {
  const [db, archive] = [emptyDb(), tempDir('archive')];
  for (const name of summaries) {
    const file = summaryPathFor(path.join(archive, name));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'A summary.');
  }
  turns.forEach(({ project, file, session, day: at, side }, n) => addTurn(db, {
    project: PROJECTS[project], archivePath: path.join(archive, FILES[file]), sessionId: session === null ? undefined : `s${session}`,
    timestamp: at === null ? '' : day(at), isSidechain: side, lineStart: n * 5 + 1, lineEnd: n * 5 + 3, cwd: '/w',
  }));
  for (const [session, state, saved] of states) {
    db.prepare('INSERT OR REPLACE INTO extraction_log (session_id, extracted, saved, processed_at) VALUES (?, ?, ?, ?)').run(`s${session}`, state, saved, day(0));
  }
  for (const domain of [0, 1]) {
    db.prepare('INSERT INTO ontology_domains (id, name, created_at) VALUES (?, ?, ?)').run(`d${domain}`, `Domain | ${domain}`, day(0));
    db.prepare('INSERT INTO ontology_categories (id, domain_id, name, created_at) VALUES (?, ?, ?, ?)').run(`c${domain}`, `d${domain}`, `C${domain}`, day(0));
  }
  facts.forEach(({ category, scope, active, domain }, n) => {
    const id = addFact(db, { fact: `fact ${n}`, project: FOLDERS[scope] });
    db.prepare('UPDATE facts SET category = ?, is_active = ?, ontology_category_id = ? WHERE id = ?').run(category, active, domain === null ? null : `c${domain}`, id);
  });
  return { db, archive, dbPath: path.join(archive, 'db.sqlite') };
}

forAll('the numbers of the report are those of the index', [anyIndex], async (index) => {
  const { turns, summaries, states, facts } = index;
  const { db, dbPath } = make(index);
  fs.writeFileSync(dbPath, db.serialize());
  const report = await analyzeHistory({ dbPath, topProjects: 3 });
  const { coverage } = report;
  const files = [...new Set(turns.map(({ file }) => FILES[file]))];
  const main = files.filter((file) => /^c\d/.test(file));
  const times = turns.flatMap(({ day: at }) => (at === null ? [] : [day(at)])).sort();
  const summarized = main.filter((file) => summaries.includes(file)).length;
  expect([coverage.totalConversations, coverage.mainConversations, coverage.agentTranscripts]).toEqual([files.length, main.length, files.length - main.length]);
  expect([coverage.totalExchanges, coverage.projectCount, coverage.totalSessions]).toEqual([turns.length, distinct(turns.map(({ project }) => project)), distinct(turns.map(({ session }) => session))]);
  expect(coverage.summaries).toEqual({ withSummary: summarized, withoutSummary: main.length - summarized });
  const { sql, params } = pendingExtractionCoreQuery(getExtractionConfig()); // what the backfill takes its sessions by
  const last = new Map(states.map(([session, state]) => [session, state]));
  const inState = (test: (state: number) => boolean): number => [...last.values()].filter(test).length;
  expect(coverage.extraction).toEqual({
    pending: db.prepare(sql).all(...params).length, processed: inState((state) => state >= 0), seeded: inState((state) => state === -1),
    errors: inState((state) => state === -2), retrying: inState((state) => state === -4),
  });
  const active = facts.filter((fact) => fact.active === 1);
  expect([report.facts.active, report.facts.inactive]).toEqual([active.length, facts.filter((fact) => fact.active === 0).length]);
  expect(Object.fromEntries(report.facts.byCategory.map((row) => [row.category, row.count]))).toEqual(count(active, ({ category }) => category ?? 'uncategorized'));
  expect(Object.fromEntries(report.facts.byScope.map((row) => [row.scope, row.count]))).toEqual(count(active, ({ scope }) => (FOLDERS[scope] ? 'project' : 'global')));
  expect(Object.fromEntries(report.domains.map((row) => [row.domain, row.facts]))).toEqual(count(active.filter(({ domain }) => domain !== null), ({ domain }) => `Domain | ${domain}`));
  for (const row of report.projects) {
    const own = turns.filter(({ project }) => PROJECTS[project] === row.project);
    expect([row.exchanges, row.conversations, row.sessions]).toEqual([own.length, distinct(own.map(({ file }) => file)), distinct(own.map(({ session }) => session))]);
    expect(row.facts).toBe(active.filter(({ scope }) => FOLDERS[scope] !== null && slugOf(FOLDERS[scope]!) === row.project).length);
  }
  expect(report.projects.length).toBe(Math.min(3, coverage.projectCount));
  expect(Object.fromEntries(report.timeline.map((row) => [row.month, row.exchanges]))).toEqual(count(times, (time) => time.slice(0, 7)));
  expect(said.splice(0)).toEqual([]);

  const text = formatAnalysisMarkdown(report);
  const cells = text.split('\n').filter((line) => line.startsWith('|')).map((line) => line.replace(/\\./g, '').split('|').length);
  const heads = text.split('\n').flatMap((line, i, all) => (all[i + 1]?.startsWith('|--') ? [line.split('|').length] : []));
  expect(new Set(cells)).toEqual(new Set(heads)); // no name ends a cell or a row
  expect(text.match(/^#+ /gm)).toHaveLength(4 + Number(report.domains.length > 0) + Number(turns.length > 0) + Number(times.length > 0));
  if (coverage.totalExchanges > 0 && coverage.extraction.pending + coverage.extraction.errors + coverage.summaries.withoutSummary === 0) expect(text).toContain('coverage is complete');
  else expect(text).not.toContain('coverage is complete');

  const stats = await getIndexStats(dbPath);
  expect(stats).toMatchObject({
    totalConversations: files.length, totalExchanges: turns.length, projectCount: coverage.projectCount, conversationsWithSummaries: summarized, conversationsWithoutSummaries: main.length - summarized,
  });
  expect(formatStats(stats)).toContain(`Total Exchanges: ${turns.length}\n`);
}, { runs: 150 });

const OPTIONAL = { exchanges: ['session_id', 'cwd', 'is_sidechain'], extraction_log: ['saved', 'processed_at', 'seen_exchanges'], facts: ['is_active', 'category', 'scope_project', 'ontology_category_id'] };
const lacking = fc.record(Object.fromEntries(Object.entries(OPTIONAL).map(([table, columns]) => [table, fc.option(fc.subarray(columns), { freq: 3 })]))) as fc.Arbitrary<Record<string, string[] | null>>;
forAll('a database of an older version is counted as far as it goes, and what cannot be counted is said and not called 0', [anyIndex, lacking], async (index, without) => {
  const { db, dbPath } = make(index);
  for (const [table, columns] of Object.entries(without)) {
    const kept = columnsOf(db, table).filter((column) => !columns?.includes(column));
    db.exec(columns === null ? `DROP TABLE ${table}` : `CREATE TABLE older AS SELECT ${kept} FROM ${table}; DROP TABLE ${table}; ALTER TABLE older RENAME TO ${table}`);
  }
  fs.writeFileSync(dbPath, db.serialize());
  const report = await analyzeHistory({ dbPath });
  await getIndexStats(dbPath);
  const notes = said.splice(0).join('\n');
  const { coverage, facts } = report;
  expect(coverage.totalExchanges).toBe(without.exchanges === null ? 0 : index.turns.length);
  if (without.exchanges === null) return;
  if (without.exchanges.includes('session_id')) {
    expect(coverage.totalSessions).toBe(coverage.totalConversations);
    expect(notes).toMatch(/sessions cannot be counted in this database/);
  }
  const uncounted = /the sessions that wait for extraction cannot be counted/.test(notes);
  if (uncounted) expect(coverage.extraction.pending).toBe(coverage.totalSessions);
  if (without.extraction_log !== null && without.exchanges.length > 0) expect(uncounted).toBe(true);
  if (without.facts?.includes('is_active')) {
    expect(facts.active).toBe(0);
    expect(notes).toMatch(/facts by state cannot be counted/);
  }
}, { runs: 150 });

forAll('a cell holds its value on one line and nothing in it ends the cell', [fc.string({ unit: fc.constantFrom('a', '|', '\\', '\n', '\r', ' ', 'b'), maxLength: 12 })], (value) => {
  const cell = mdCell(value);
  expect(cell).not.toMatch(/[\r\n]/);
  expect(`x | ${cell} | y`.replace(/\\[|\\]/g, '').split('|')).toHaveLength(3);
  expect(cell.replace(/\\([|\\])/g, '$1')).toBe(value.replace(/[\r\n]+/g, ' '));
}, { runs: 400 });

forAll('the bench counts the turns no vector search can return, and copies a vector as the numbers it is', [
  fc.array(fc.tuple(fc.constantFrom(1, 0, EMBEDDING_VERSION), fc.boolean()), { maxLength: 8 }), fc.nat(),
  fc.constantFrom('int8' as const, 'FLOAT' as const), fc.constantFrom('int8' as const, 'FLOAT' as const),
], (turns, seed, format, other) => {
  const [db, copy] = [emptyDb(), emptyDb()];
  turns.forEach(([version, hasVector], n) => {
    const id = addTurn(db, { id: `t${n}`, vector: vecAt(n / 10) });
    db.prepare('UPDATE exchanges SET embedding_version = ? WHERE id = ?').run(version, id);
    if (!hasVector) db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run(id);
  });
  const found = nearest(db, 'vec_exchanges', vecAt(0), 50).filter(({ id }) => db.prepare('SELECT embedding_version FROM exchanges WHERE id = ?').pluck().get(id) === EMBEDDING_VERSION);
  expect(invisibleToVectorSearch(db, EMBEDDING_VERSION)).toBe(turns.length - found.length);
  for (const [at, as] of [[db, format], [copy, other]] as const) at.exec(`DROP TABLE vec_exchanges; ${factVecTableDdl('vec_exchanges', as)}`);
  putVector(db, 'vec_exchanges', 'one', unit(Array.from({ length: 384 }, (_, i) => Math.sin(seed * 31 + i))));
  copyVectors(db, copy, ['one', 'none']);
  expect(getVecQuant(copy, 'vec_exchanges').dtype).toBe(other === 'int8' ? 'int8' : 'float32');
  expect(Buffer.from(embeddingToVecBlob(storedVector(copy, 'vec_exchanges', 'one')!, getVecQuant(copy, 'vec_exchanges')))
    .equals(Buffer.from(embeddingToVecBlob(storedVector(db, 'vec_exchanges', 'one')!, getVecQuant(copy, 'vec_exchanges'))))).toBe(true);
}, { runs: 60 });
