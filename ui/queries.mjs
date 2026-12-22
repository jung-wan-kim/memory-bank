import { projectsSeenFrom } from '../dist/project-canon.js';
import { containing } from '../dist/sql.js';
import { whileUnchanged } from '../dist/unchanged.js';
import { HttpError, pageOf } from './access.mjs';

/**
 * What the dashboard asks of the index. The server does nothing else while a statement runs, so none may cost more than
 * one walk over an index: rows of `exchanges` and `tool_calls` are wide, and are read only where their text is shown.
 */

/** Turns whose user message is of such a length and none of what programs write. Its size is known without reading it. */
const saidIn = (min, max, ...patterns) => [
  `octet_length(user_message) < ${4 * max}`, `length(user_message) BETWEEN ${min} AND ${max - 1}`, ...patterns.map((pattern) => `user_message NOT LIKE '${pattern}'`),
].join(' AND ');
const OBSERVED = ['%<observed_from_primary_session>%', '%<what_happened>%'];
const COMMANDS = ['%<system-reminder>%', '%<command-%', '%<local-command-%', 'Warmup%'];
const PROMPT = saidIn(2, 5000, ...OBSERVED);
const RECENT = saidIn(6, 2000, ...COMMANDS);
const LAST = saidIn(3, 2000, ...OBSERVED, ...COMMANDS, '%<task-notification>%', '%<teammate-message%', 'PROGRESS SUMMARY%', 'cd %', '# /%', '[Image:%');

export const stats = (db) => whileUnchanged(db, 'dashboard stats', () => db.prepare(`
  SELECT (SELECT COUNT(*) FROM exchanges) AS total, (SELECT COUNT(DISTINCT project) FROM exchanges) AS projects, (SELECT COUNT(*) FROM tool_calls) AS tools,
         (SELECT MIN(timestamp) FROM exchanges) AS first, (SELECT MAX(timestamp) FROM exchanges) AS last`).get());

/** Every project once. SQLite takes a column beside MAX() from the row that has the greatest value. */
export const projects = (db) => whileUnchanged(db, 'dashboard projects', () => db.prepare(`
  SELECT p.project, p.count, p.first_seen, p.last_seen, l.user_message AS last_prompt, p.real_path
  FROM (SELECT project, COUNT(*) AS count, MIN(timestamp) AS first_seen, MAX(timestamp) AS last_seen, MIN(CASE WHEN length(cwd) > 1 THEN cwd END) AS real_path
        FROM exchanges GROUP BY project) p
  LEFT JOIN (SELECT project, user_message, MAX(timestamp) FROM exchanges WHERE ${LAST} GROUP BY project) l USING (project)
  ORDER BY p.last_seen DESC`).all());

/** One page of the rows that hold the words `q`, as they are written, in one of `texts`. */
function page(db, params, { table, columns, texts, time, where = [] }) {
  const { limit, offset } = pageOf(params);
  const [q, project] = [params.get('q'), params.get('project')];
  const wanted = [...where, ...(q ? [`(${texts.map((text) => `${text} LIKE @q ESCAPE '\\'`).join(' OR ')})`] : []), ...(project ? ['project = @project'] : [])];
  const from = `FROM ${table} ${wanted.length > 0 ? `WHERE ${wanted.join(' AND ')}` : ''}`;
  const values = { ...(q ? { q: containing(q) } : {}), ...(project ? { project } : {}) };
  const total = db.prepare(`SELECT COUNT(*) ${from}`).pluck().get(values);
  const results = db.prepare(`SELECT ${columns} ${from} ORDER BY ${time} DESC LIMIT @limit OFFSET @offset`).all({ ...values, limit, offset });
  return { total, offset, limit, results };
}
const FACTS = {
  table: `(SELECT id, scope_project AS project, COALESCE(content_at, created_at) AS timestamp, fact, fact_kr, category, scope_type FROM facts WHERE is_active = 1)`,
  columns: '*', texts: ['fact', 'fact_kr'], time: 'timestamp',
};
const TURNS = {
  table: 'exchanges', columns: 'id, project, timestamp, user_message, assistant_message, session_id, cwd, git_branch', texts: ['user_message', 'assistant_message'], time: 'timestamp',
};
export const search = (db, params) => page(db, params, params.get('type') === 'facts' ? FACTS : TURNS);
export const prompts = (db, params) => page(db, params, {
  table: 'exchanges', columns: 'id, project, timestamp, user_message, session_id', texts: ['user_message'], time: 'timestamp', where: [PROMPT],
});

const needed = (params, name) => params.get(name) || (() => { throw new HttpError(400, { error: `${name} required` }); })();

export const exchange = (db, params) => ({
  exchange: db.prepare('SELECT * FROM exchanges WHERE id = ?').get(needed(params, 'id')),
  tools: db.prepare('SELECT * FROM tool_calls WHERE exchange_id = ? ORDER BY timestamp').all(params.get('id')),
});

/** Facts bear the path of their project, turns a slug of it. */
const factsOf = (db, project) => db.prepare(`
  SELECT fact, fact_kr, category, scope_type FROM facts
  WHERE is_active = 1 AND (scope_type = 'global' OR scope_project IN (SELECT value FROM json_each(?)))
  ORDER BY scope_type = 'global', consolidated_count DESC LIMIT 20`).all(JSON.stringify(projectsSeenFrom(db, project)));

export function project(db, params) {
  const name = needed(params, 'project');
  const all = (sql) => db.prepare(sql).all(name);
  return {
    project: name,
    info: all(`SELECT COUNT(*) AS exchanges, COUNT(DISTINCT session_id) AS sessions, MIN(timestamp) AS first_seen, MAX(timestamp) AS last_seen,
      COUNT(DISTINCT git_branch) AS branches FROM exchanges WHERE project = ?`)[0],
    toolUsage: all(`SELECT tool_name, COUNT(*) AS cnt FROM tool_calls t JOIN exchanges e ON t.exchange_id = e.id WHERE e.project = ?
      GROUP BY tool_name ORDER BY cnt DESC LIMIT 20`),
    activity: all('SELECT date(timestamp) AS day, COUNT(*) AS cnt FROM exchanges WHERE project = ? GROUP BY day ORDER BY day DESC LIMIT 60'),
    recentPrompts: all(`SELECT user_message, timestamp FROM exchanges WHERE project = ? AND ${RECENT} ORDER BY timestamp DESC LIMIT 10`),
    facts: factsOf(db, name),
    sessions: all(`SELECT session_id, MIN(timestamp) AS started, MAX(timestamp) AS ended, COUNT(*) AS exchanges FROM exchanges
      WHERE project = ? AND session_id IS NOT NULL GROUP BY session_id ORDER BY started DESC LIMIT 15`),
  };
}

/**
 * The numbers of the first page. Each column has an index of its own, so none of them reads a table: a temporary one says
 * which turn is of which project, and the indexes are walked in the order that CROSS JOIN keeps. The connections of two
 * projects are the pairs of turns they have in the sessions they share: per session, those of the one times those of the
 * other. To join the turns with each other instead took 4.5 billion pairs of rows.
 */
export const graph = (db) => whileUnchanged(db, 'dashboard graph', db.transaction(() => {
  const all = (sql) => db.prepare(sql).all();
  const computedAt = new Date().toISOString();
  const TURN = 'exchanges e CROSS JOIN temp.turn ON turn.at = e.rowid';
  db.exec('CREATE TEMP TABLE turn (at INTEGER PRIMARY KEY, project TEXT)');
  db.exec('INSERT INTO temp.turn SELECT rowid, project FROM exchanges');
  db.exec(`CREATE TEMP TABLE share AS SELECT session_id, turn.project, COUNT(*) AS n FROM ${TURN} WHERE session_id IS NOT NULL GROUP BY 1, 2`);
  const numbers = {
    projects: all(`
      SELECT p.project, p.exchanges, COALESCE(s.n, 0) AS sessions, p.first_seen, p.last_seen, COALESCE(b.n, 0) AS branches,
             (SELECT cwd FROM exchanges WHERE project = p.project AND length(cwd) > 1 LIMIT 1) AS real_path
      FROM (SELECT turn.project, COUNT(*) AS exchanges, MIN(timestamp) AS first_seen, MAX(timestamp) AS last_seen FROM ${TURN} GROUP BY 1) p
      LEFT JOIN (SELECT project, COUNT(*) AS n FROM temp.share GROUP BY project) s USING (project)
      LEFT JOIN (SELECT project, COUNT(*) AS n FROM (SELECT DISTINCT turn.project, git_branch FROM ${TURN} WHERE git_branch IS NOT NULL) GROUP BY project) b USING (project)
      ORDER BY p.exchanges DESC`),
    toolUsage: all(`
      WITH call AS MATERIALIZED (SELECT t.rowid AS id, e.rowid AS turn FROM tool_calls t JOIN exchanges e ON e.id = t.exchange_id),
           used AS MATERIALIZED (SELECT call.turn, t.tool_name, COUNT(*) AS n FROM tool_calls t CROSS JOIN call ON call.id = t.rowid GROUP BY 1, 2)
      SELECT turn.project, tool_name, SUM(n) AS cnt FROM used CROSS JOIN temp.turn ON turn.at = used.turn GROUP BY 1, 2 ORDER BY cnt DESC`),
    connections: all(`
      SELECT a.project AS source, b.project AS target, SUM(a.n * b.n) AS strength
      FROM temp.share a JOIN temp.share b ON a.session_id = b.session_id AND a.project < b.project GROUP BY 1, 2 HAVING strength > 2`),
    timeline: [],
    allTools: all('SELECT tool_name, COUNT(*) AS cnt FROM tool_calls GROUP BY tool_name ORDER BY cnt DESC LIMIT 50'),
    facts: all('SELECT id, fact, fact_kr, category, scope_type, scope_project FROM facts WHERE is_active = 1 LIMIT 200'),
    domains: all('SELECT id, name, description FROM ontology_domains'),
    relations: all('SELECT source_fact_id, relation_type, target_fact_id FROM ontology_relations LIMIT 500'),
    computedAt,
  };
  db.exec('DROP TABLE temp.turn; DROP TABLE temp.share');
  return numbers;
}));
