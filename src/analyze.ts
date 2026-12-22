import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { summaryPathFor } from './archive-io.js';
import { getDbPath } from './paths.js';
import { EXTRACTION_STATE, getExtractionConfig, pendingExtractionCoreQuery } from './pending-extraction.js';
import { exchangeProjectKeys } from './project-canon.js';
import { columnsOf, hasTable } from './sql.js';
import { messageOf } from './text.js';

/** What is in the conversation index, counted without a model: `memory-bank analyze`, and what `stats` shares with it. */

/** Read the index as it is at one moment. A database that is not there, or has no conversations table, is an empty one. */
export function readIndex<T>(dbPath: string | undefined, read: (db: Database.Database) => T): T {
  const file = dbPath || getDbPath();
  let db = fs.existsSync(file) ? new Database(file, { readonly: true }) : undefined;
  try {
    db?.pragma('busy_timeout = 5000');
    if (!db || !hasTable(db, 'exchanges')) {
      db?.close();
      db = new Database(':memory:').exec('CREATE TABLE exchanges (id, project, timestamp, archive_path, session_id, cwd, is_sidechain)');
    }
    return db.transaction(read)(db);
  } finally {
    db?.close();
  }
}

/** Whether `memory-bank sync` writes a summary of a conversation: not of a sub-agent's transcript, nor of a session of Codex. */
export const isMainConversation = (file: string): boolean =>
  /^(?!agent-|rollout-).*\.jsonl(\.zst)?$/.test(path.basename(file)) && path.basename(path.dirname(file)) !== 'subagents';

/** What `analyze` and `stats` both tell. `main`: the conversations that get a summary; `summarized`: those of them that have it. */
export function totalsOf(db: Database.Database) {
  const files = (db.prepare('SELECT DISTINCT archive_path FROM exchanges').pluck().all() as Array<string | null>).filter((file) => file !== null);
  const main = files.filter(isMainConversation);
  const summaries = main.map(summaryPathFor).filter((file) => [file, `${file}.zst`].some((form) => fs.statSync(form, { throwIfNoEntry: false })?.isFile()));
  const turns = db.prepare(`
    SELECT COUNT(*) AS exchanges, COUNT(DISTINCT project) AS projects, MIN(timestamp) AS earliest, MAX(timestamp) AS latest FROM exchanges
  `).get() as { exchanges: number; projects: number; earliest: string | null; latest: string | null };
  const { earliest, latest } = turns;
  return {
    ...turns, conversations: files.length, main: main.length, summarized: summaries.length,
    dateRange: earliest && latest ? { earliest, latest } : undefined,
  };
}

/** The name of the folder Claude Code keeps the conversations of a project in, which `exchanges.project` has. */
export const projectSlug = (project: string): string => (project.startsWith('/') ? exchangeProjectKeys(project)[0] : project);

/**
 * How many active facts there are for each value of these columns: all of them less the few that are not active. Both
 * are counted in an index, while "active" next to another column is read from every row, behind the vector it carries.
 */
const activeFactsBy = (columns: string): string => `
  SELECT ${columns}, SUM(n) AS count FROM (
    SELECT ${columns}, COUNT(*) AS n FROM facts GROUP BY ${columns}
    UNION ALL SELECT ${columns}, -COUNT(*) FROM facts WHERE is_active = 0 OR is_active IS NULL GROUP BY ${columns}
  ) GROUP BY ${columns} HAVING count > 0 ORDER BY count DESC`;

export type AnalysisReport = Awaited<ReturnType<typeof analyzeHistory>>;

export async function analyzeHistory(options: { dbPath?: string; topProjects?: number; timelineMonths?: number } = {}) {
  const { dbPath, topProjects = 15, timelineMonths = 12 } = options;
  return readIndex(dbPath, (db) => {
    const rows = <T>(sql: string, ...params: unknown[]): T[] => db.prepare(sql).all(...params) as T[];
    /** A database of an older version is read as it is, so a column can be missing: that is said, and never counted as 0. */
    const counted = <T>(what: string, count: () => T, instead: string, otherwise: T): T => {
      try {
        return count();
      } catch (error) {
        console.error(`analyze: ${what} cannot be counted in this database, probably of an older version: ${instead} (${messageOf(error)})`);
        return otherwise;
      }
    };
    const totals = totalsOf(db);
    const distinctOf = (column: string): number => db.prepare(`SELECT COUNT(DISTINCT ${column}) FROM exchanges`).pluck().get() as number;
    const sessions = counted('sessions', () => distinctOf('session_id'), 'conversations are counted', totals.conversations);
    const session = columnsOf(db, 'exchanges').includes('session_id') ? 'session_id' : 'archive_path';

    const extraction = { processed: 0, seeded: 0, errors: 0, retrying: 0, pending: sessions };
    if (hasTable(db, 'extraction_log')) {
      Object.assign(extraction, db.prepare(`
        SELECT COUNT(*) FILTER (WHERE extracted >= 0) AS processed, COUNT(*) FILTER (WHERE extracted = ${EXTRACTION_STATE.SEED}) AS seeded,
          COUNT(*) FILTER (WHERE extracted = ${EXTRACTION_STATE.PERMANENT}) AS errors,
          COUNT(*) FILTER (WHERE extracted = ${EXTRACTION_STATE.RETRIABLE_INTERNAL}) AS retrying FROM extraction_log
      `).get());
      const { sql, params } = pendingExtractionCoreQuery(getExtractionConfig()); // what the backfill worker takes its sessions by
      extraction.pending = counted('the sessions that wait for extraction', () =>
        db.prepare(`SELECT COUNT(*) FROM (${sql})`).pluck().get(...params) as number, 'all are shown as pending', sessions);
    }

    const factsBy = <T>(what: string, sql: string): T[] =>
      (hasTable(db, 'facts') ? counted(`facts by ${what}`, () => rows<T>(sql), 'they are left out', []) : []);
    const states = factsBy<{ is_active: number; count: number }>('state', 'SELECT is_active, COUNT(*) AS count FROM facts GROUP BY is_active');
    const scopes = factsBy<{ scope_type: string; scope_project: string | null; count: number }>('scope', activeFactsBy('scope_type, scope_project'));
    const byScope = new Map<string, number>();
    const byProject = new Map<string, number>();
    const add = (to: Map<string, number>, key: string, count: number): unknown => to.set(key, (to.get(key) ?? 0) + count);
    for (const { scope_type, scope_project, count } of scopes) {
      add(byScope, scope_type, count);
      if (scope_project !== null) add(byProject, projectSlug(scope_project), count);
    }

    const withoutSummary = totals.main - totals.summarized;
    const recommendations = [
      extraction.pending > 0
        && `${extraction.pending} sessions have no extracted facts yet — run scripts/backfill-extract-worker.js (requires ANTHROPIC_API_KEY).`,
      withoutSummary > 0 && `${withoutSummary} conversations are missing summaries — run "memory-bank sync" (generates up to 10 per run).`,
      extraction.errors > 0 && `${extraction.errors} sessions failed extraction — check backfill-extract.log in the index directory.`,
    ].filter((line) => line !== false);
    if (recommendations.length === 0 && totals.exchanges > 0) recommendations.push('Analysis coverage is complete — no backfill needed.');

    return {
      generatedAt: new Date().toISOString(),
      coverage: {
        totalConversations: totals.conversations,
        mainConversations: totals.main,
        agentTranscripts: totals.conversations - totals.main,
        totalSessions: sessions,
        totalExchanges: totals.exchanges,
        projectCount: totals.projects,
        dateRange: totals.dateRange ?? null,
        extraction,
        summaries: { withSummary: totals.summarized, withoutSummary },
      },
      facts: {
        active: states.find((state) => state.is_active === 1)?.count ?? 0,
        inactive: states.find((state) => state.is_active === 0)?.count ?? 0,
        byCategory: factsBy<{ category: string | null; count: number }>('category', activeFactsBy('category'))
          .map(({ category, count }) => ({ category: category ?? 'uncategorized', count })),
        byScope: [...byScope].map(([scope, count]) => ({ scope, count })).sort((a, b) => b.count - a.count),
      },
      domains: hasTable(db, 'ontology_domains') && hasTable(db, 'ontology_categories') ? factsBy<{ domain: string; facts: number }>('domain', `
        SELECT d.name AS domain, SUM(f.count) AS facts FROM ontology_domains d JOIN ontology_categories c ON c.domain_id = d.id
        JOIN (${activeFactsBy('ontology_category_id')}) f ON f.ontology_category_id = c.id GROUP BY d.id ORDER BY facts DESC LIMIT 10
      `) : [],
      projects: rows<Record<'conversations' | 'sessions' | 'exchanges', number> & Record<'firstActivity' | 'lastActivity', string | null> & { project: string }>(`
        SELECT project, COUNT(DISTINCT archive_path) AS conversations, COUNT(DISTINCT ${session}) AS sessions, COUNT(*) AS exchanges,
          MIN(timestamp) AS firstActivity, MAX(timestamp) AS lastActivity
        FROM exchanges GROUP BY project ORDER BY exchanges DESC LIMIT ?
      `, topProjects).map((project) => ({ ...project, facts: byProject.get(project.project) ?? 0 })),
      timeline: rows<{ month: string; exchanges: number; sessions: number }>(`
        SELECT substr(timestamp, 1, 7) AS month, COUNT(*) AS exchanges, COUNT(DISTINCT ${session}) AS sessions
        FROM exchanges WHERE timestamp <> '' GROUP BY month ORDER BY month DESC LIMIT ?
      `, timelineMonths).reverse(),
      recommendations,
    };
  });
}

/** A value from the database as the cell of a table: it must not end the cell or the row. The escape itself goes first. */
export const mdCell = (value: string): string => value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');

function table(head: string[], rows: ReadonlyArray<ReadonlyArray<string | number>>): string[] {
  const line = (cells: ReadonlyArray<string | number>): string =>
    `| ${cells.map((cell) => (typeof cell === 'number' ? cell.toLocaleString() : mdCell(cell))).join(' | ')} |`;
  return [line(head), `|${head.map((name) => '-'.repeat(name.length + 2)).join('|')}|`, ...rows.map(line), ''];
}

export function formatAnalysisMarkdown({ generatedAt, coverage, facts, domains, projects, timeline, recommendations }: AnalysisReport): string {
  const day = (time: string | null): string => time?.slice(0, 10) || '-';
  const percent = (part: number, total: number): string => `${(total === 0 ? 0 : (part / total) * 100).toFixed(1)}%`;
  const { extraction, summaries, dateRange } = coverage;
  const extracted = extraction.processed + extraction.seeded;
  const notExtracted = extraction.pending + extraction.errors; // a failed session is not covered
  const section = (title: string, rows: readonly unknown[], lines: () => string[]): string[] => (rows.length > 0 ? [`## ${title}`, '', ...lines()] : []);
  return [
    '# Conversation History Analysis', '', `Generated: ${generatedAt}`, '',
    '## Coverage', '',
    `- Conversations: ${coverage.totalConversations.toLocaleString()} (main sessions ${coverage.mainConversations.toLocaleString()}, `
      + `agent transcripts ${coverage.agentTranscripts.toLocaleString()})`,
    `- Sessions: ${coverage.totalSessions.toLocaleString()}`,
    `- Exchanges: ${coverage.totalExchanges.toLocaleString()}`,
    `- Projects: ${coverage.projectCount.toLocaleString()}`,
    ...(dateRange ? [`- Date range: ${day(dateRange.earliest)} ~ ${day(dateRange.latest)}`] : []), '',
    ...table(['Pipeline', 'Done', 'Pending', 'Coverage'], [
      ['Fact extraction', extracted, notExtracted, percent(extracted, extracted + notExtracted)],
      ['Summaries (main sessions)', summaries.withSummary, summaries.withoutSummary, percent(summaries.withSummary, coverage.mainConversations)],
    ]),
    '## Facts', '', `- Active: ${facts.active.toLocaleString()} / Inactive: ${facts.inactive.toLocaleString()}`, '',
    ...(facts.byCategory.length > 0 ? table(['Category', 'Count'], facts.byCategory.map(({ category, count }) => [category, count])) : []),
    ...(facts.byScope.length > 0 ? table(['Scope', 'Count'], facts.byScope.map(({ scope, count }) => [scope, count])) : []),
    ...section('Top Knowledge Domains', domains, () => table(['Domain', 'Facts'], domains.map((row) => [row.domain, row.facts]))),
    ...section('Top Projects', projects, () => table(['Project', 'Conversations', 'Sessions', 'Exchanges', 'Facts', 'First', 'Last'], projects.map((row) =>
      [row.project, row.conversations, row.sessions, row.exchanges, row.facts, day(row.firstActivity), day(row.lastActivity)]))),
    ...section('Monthly Activity', timeline, () => table(['Month', 'Sessions', 'Exchanges'], timeline.map((row) => [row.month, row.sessions, row.exchanges]))),
    '## Recommendations', '', ...recommendations.map((line) => `- ${line}`), '',
  ].join('\n');
}
