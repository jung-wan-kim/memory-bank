import type Database from 'better-sqlite3';
import { ensureArchiveProgressTable, FORGET_PROGRESS } from './archive-progress.js';
import { ensureColumns, hasTable } from './sql.js';
import { factVecTableDdl, VEC_INT8_SCALE_TABLE, VEC_TABLES } from './vectors.js';

/**
 * What the database holds (docs/SCHEMA.md says what each part is for), and how one of an older version gets it. Older
 * versions that share it never look at the number, and create only what has no table, index or trigger of its name.
 */

/** Raise it when anything below changes. */
const SCHEMA_VERSION = 1;
/** Columns by table. One that an older database lacks is added, so a new one needs a constant default or none. */
const TABLES: Record<string, Record<string, string>> = {
  exchanges: {
    id: 'TEXT PRIMARY KEY', project: 'TEXT NOT NULL', timestamp: 'TEXT NOT NULL',
    user_message: 'TEXT NOT NULL', assistant_message: 'TEXT NOT NULL',
    archive_path: 'TEXT NOT NULL', line_start: 'INTEGER NOT NULL', line_end: 'INTEGER NOT NULL',
    embedding: 'BLOB', last_indexed: 'INTEGER', parent_uuid: 'TEXT', is_sidechain: 'BOOLEAN DEFAULT 0',
    session_id: 'TEXT', cwd: 'TEXT', git_branch: 'TEXT', claude_version: 'TEXT',
    thinking_level: 'TEXT', thinking_disabled: 'BOOLEAN', thinking_triggers: 'TEXT',
    coding_agent: "TEXT DEFAULT 'claude-code'", embedding_version: 'INTEGER NOT NULL DEFAULT 0',
  },
  tool_calls: {
    id: 'TEXT PRIMARY KEY', exchange_id: 'TEXT NOT NULL REFERENCES exchanges(id)', tool_name: 'TEXT NOT NULL',
    tool_input: 'TEXT', tool_result: 'TEXT', is_error: 'BOOLEAN DEFAULT 0', timestamp: 'TEXT NOT NULL',
  },
  exchange_repoints: {
    from_id: 'TEXT PRIMARY KEY', to_id: 'TEXT NOT NULL', session_id: 'TEXT', queued_at: 'INTEGER NOT NULL',
  },
  fts_meta: { key: 'TEXT PRIMARY KEY', value: 'TEXT' },
  facts: {
    id: 'TEXT PRIMARY KEY', fact: 'TEXT NOT NULL', category: 'TEXT',
    scope_type: "TEXT NOT NULL DEFAULT 'project'", scope_project: 'TEXT', source_exchange_ids: 'TEXT', embedding: 'BLOB',
    created_at: 'TEXT NOT NULL', updated_at: 'TEXT NOT NULL',
    consolidated_count: 'INTEGER DEFAULT 1', is_active: 'INTEGER DEFAULT 1',
    ontology_category_id: 'TEXT', fact_kr: 'TEXT', coding_agent: "TEXT DEFAULT 'claude-code'",
    embedding_version: 'INTEGER NOT NULL DEFAULT 1', ontology_attempts: 'INTEGER NOT NULL DEFAULT 0',
    consolidation_attempts: 'INTEGER NOT NULL DEFAULT 0', ontology_last_attempt_at: 'TEXT', tags: 'TEXT',
    content_at: 'TEXT', statement_window: 'TEXT', review_history: 'TEXT',
  },
  fact_origins: { fact_id: 'TEXT PRIMARY KEY', origin: 'TEXT NOT NULL', recorded_at: 'TEXT NOT NULL' },
  fact_revisions: {
    id: 'TEXT PRIMARY KEY', fact_id: 'TEXT NOT NULL REFERENCES facts(id)', previous_fact: 'TEXT NOT NULL',
    new_fact: 'TEXT NOT NULL', reason: 'TEXT', source_exchange_id: 'TEXT', created_at: 'TEXT NOT NULL',
  },
  ontology_domains: {
    id: 'TEXT PRIMARY KEY', name: 'TEXT NOT NULL', description: 'TEXT', created_at: "TEXT NOT NULL DEFAULT (datetime('now'))",
  },
  ontology_categories: {
    id: 'TEXT PRIMARY KEY', domain_id: 'TEXT NOT NULL REFERENCES ontology_domains(id)', name: 'TEXT NOT NULL',
    description: 'TEXT', created_at: "TEXT NOT NULL DEFAULT (datetime('now'))", name_key: 'TEXT',
  },
  ontology_relations: {
    id: 'TEXT PRIMARY KEY', source_fact_id: 'TEXT NOT NULL REFERENCES facts(id)',
    relation_type: "TEXT NOT NULL CHECK(relation_type IN ('INFLUENCES','SUPERSEDES','SUPPORTS','CONTRADICTS'))",
    target_fact_id: 'TEXT NOT NULL REFERENCES facts(id)', reasoning: 'TEXT',
    created_at: "TEXT NOT NULL DEFAULT (datetime('now'))",
  },
  extraction_log: {
    session_id: 'TEXT PRIMARY KEY', processed_at: 'TEXT NOT NULL', extracted: 'INTEGER NOT NULL DEFAULT 0',
    saved: 'INTEGER NOT NULL DEFAULT 0', dropped_batches: 'INTEGER NOT NULL DEFAULT 0', claim_owner: 'TEXT',
  },
  [VEC_INT8_SCALE_TABLE]: { table_name: 'TEXT PRIMARY KEY', scale: 'REAL NOT NULL' },
};

/** The words of the turns. Not the text, which is read from `exchanges`, nor where a word is in it, which takes six times the room. */
const TEXT_INDEX = `CREATE VIRTUAL TABLE exchanges_fts USING fts5(user_message, assistant_message,
  content='exchanges', content_rowid='rowid', tokenize='porter unicode61', detail=column)`;
/** Made when they are not there. One of an older format stays until its migration is run (scripts/). */
const VIRTUAL_TABLES: Record<string, string> = {
  exchanges_fts: TEXT_INDEX,
  ...Object.fromEntries(VEC_TABLES.map((table) => [table, factVecTableDdl(table, 'int8')])),
};
/** The passage index (passages.ts). The backfill can fill it again, so it is made anew when any part of it is missing or different. */
const PASSAGE_TABLES: Record<string, string> = {
  passage_owners: `CREATE TABLE passage_owners (
    n INTEGER PRIMARY KEY, exchange_id TEXT NOT NULL UNIQUE, version INTEGER NOT NULL, answers TEXT)`,
  passages: `CREATE TABLE passages (
    owner INTEGER NOT NULL, seq INTEGER NOT NULL, role INTEGER NOT NULL, char_start INTEGER NOT NULL, char_end INTEGER NOT NULL,
    text_id INTEGER NOT NULL, PRIMARY KEY (owner, seq)) WITHOUT ROWID`,
  // A number is never given again: what still names a text that was lost would get another one.
  passage_texts: 'CREATE TABLE passage_texts (id INTEGER PRIMARY KEY AUTOINCREMENT, hash BLOB NOT NULL UNIQUE)',
  passages_fts: `CREATE VIRTUAL TABLE passages_fts USING fts5(terms, content='', contentless_delete=1, tokenize='unicode61')`,
};

const RELATIONS_ONCE = 'idx_ontology_relations_triple';
/** What is counted over all facts is counted in an index: the table is large, with a vector in every row. */
const INDEXES: Record<string, string> = Object.fromEntries(Object.entries({
  idx_timestamp: 'exchanges(timestamp DESC)',
  idx_session_id: 'exchanges(session_id)',
  idx_project: 'exchanges(project)',
  idx_sidechain: 'exchanges(is_sidechain)',
  idx_archive_path: 'exchanges(archive_path)',
  idx_git_branch: 'exchanges(git_branch)',
  idx_coding_agent: 'exchanges(coding_agent)',
  idx_tool_name: 'tool_calls(tool_name)',
  idx_tool_exchange: 'tool_calls(exchange_id)',
  idx_facts_scope: 'facts(scope_type, scope_project)',
  idx_facts_category: 'facts(category, is_active)',
  idx_facts_ontology: 'facts(ontology_category_id, is_active)',
  idx_facts_tags: 'facts(tags, is_active, scope_type, scope_project) WHERE tags IS NOT NULL',
  idx_facts_coding_agent: 'facts(coding_agent)',
  idx_facts_active_created_id: 'facts(is_active, created_at, id)',
  idx_revisions_fact: 'fact_revisions(fact_id)',
  [RELATIONS_ONCE]: 'ontology_relations(source_fact_id, relation_type, target_fact_id)',
  idx_relations_source: 'ontology_relations(source_fact_id)',
  idx_relations_target: 'ontology_relations(target_fact_id)',
  idx_relations_type: 'ontology_relations(relation_type)',
  idx_ontology_categories_domain: 'ontology_categories(domain_id)',
  idx_passages_text: 'passages(text_id)',
}).map(([name, on]) => [name, `CREATE ${name === RELATIONS_ONCE ? 'UNIQUE ' : ''}INDEX ${name} ON ${on}`]));

/** FTS5 calls the database corrupt when it is told to forget a text it never had, which is any text until the index is built. */
const FORGET_OLD_TEXT = `INSERT INTO exchanges_fts(exchanges_fts, rowid, user_message, assistant_message)
  SELECT 'delete', old.rowid, old.user_message, old.assistant_message WHERE EXISTS (SELECT 1 FROM exchanges_fts_docsize WHERE id = old.rowid);`;
const INDEX_NEW_TEXT = `INSERT INTO exchanges_fts(rowid, user_message, assistant_message) VALUES (new.rowid, new.user_message, new.assistant_message);`;
const trigger = (name: string, event: string, body: string, on = 'exchanges'): string => `CREATE TRIGGER ${name} AFTER ${event} ON ${on} BEGIN ${body} END`;
/** Exported for a job that deletes rows without telling the text index of each (rebuild.ts). */
export const EXCHANGES_FTS_AD_DDL = trigger('exchanges_fts_ad', 'DELETE', FORGET_OLD_TEXT);
/** They keep what is derived from a row true for every program that writes it, whether it knows of that or not. */
const TRIGGERS: Record<string, string> = {
  exchanges_fts_ai: trigger('exchanges_fts_ai', 'INSERT', INDEX_NEW_TEXT),
  exchanges_fts_ad: EXCHANGES_FTS_AD_DDL,
  exchanges_fts_au: trigger('exchanges_fts_au', 'UPDATE OF user_message, assistant_message', FORGET_OLD_TEXT + INDEX_NEW_TEXT),
  exchanges_passages_ad: trigger('exchanges_passages_ad', 'DELETE', `
    DELETE FROM passages WHERE owner IN (SELECT n FROM passage_owners WHERE exchange_id = old.id);
    DELETE FROM passage_owners WHERE exchange_id = old.id;`),
  archive_progress_ad: trigger('archive_progress_ad', 'DELETE', FORGET_PROGRESS),
  // When the old sentence was said is nothing about a new one: who knows when that was says so with it, or afterwards.
  facts_reworded_au: trigger('facts_reworded_au', 'UPDATE OF fact', `
    UPDATE facts SET content_at = NULL, statement_window = NULL
    WHERE id = new.id AND new.fact <> old.fact AND new.content_at IS old.content_at AND new.statement_window IS old.statement_window;`, 'facts'),
};

const ALL_NAMES = [TABLES, VIRTUAL_TABLES, PASSAGE_TABLES, INDEXES, TRIGGERS].flatMap(Object.keys).concat('archive_progress');
function isCurrent(db: Database.Database): boolean {
  const there = new Set(db.prepare('SELECT name FROM sqlite_master').pluck().all());
  return (db.pragma('user_version', { simple: true }) as number) >= SCHEMA_VERSION && ALL_NAMES.every((name) => there.has(name));
}

/**
 * Give a database everything above. One that has it is only read, so opening it never waits for a writer; else all of
 * it is one transaction, and processes that open an old database at the same moment find it done or do it themselves.
 */
export function ensureSchema(db: Database.Database): void {
  if (isCurrent(db)) return;
  // The indexes are made from all of the facts. From the disk those take seconds to read, so that is done before others have to wait.
  if (hasTable(db, 'facts')) db.prepare('SELECT max(updated_at) FROM facts NOT INDEXED').get();
  db.transaction(() => {
    if (!isCurrent(db)) upgrade(db);
  }).immediate();
}

const withoutSpace = (sql: string): string => sql.replace(/\s+/g, '');
function upgrade(db: Database.Database): void {
  const sqlOf = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').pluck();
  const differs = ([name, sql]: [string, string]): boolean => withoutSpace((sqlOf.get(name) as string | undefined) ?? '') !== withoutSpace(sql);
  for (const [table, columns] of Object.entries(TABLES)) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${Object.entries(columns).map((column) => column.join(' ')).join(', ')})`);
    ensureColumns(db, table, columns);
  }
  for (const [table, sql] of Object.entries(VIRTUAL_TABLES)) if (!sqlOf.get(table)) db.exec(sql);
  ensureArchiveProgressTable(db);
  if (Object.entries(PASSAGE_TABLES).some(differs)) {
    for (const [table, sql] of Object.entries(PASSAGE_TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}; ${sql}`);
  }
  // Before there was an index against it, a retry could write a relation twice: the first one stays.
  if (!sqlOf.get(RELATIONS_ONCE)) {
    db.exec(`DELETE FROM ontology_relations WHERE rowid NOT IN (
      SELECT MIN(rowid) FROM ontology_relations GROUP BY source_fact_id, relation_type, target_fact_id)`);
  }
  for (const index of Object.entries(INDEXES).filter(differs)) db.exec(`DROP INDEX IF EXISTS ${index[0]}; ${index[1]}`);
  for (const made of Object.entries(TRIGGERS).filter(differs)) db.exec(`DROP TRIGGER IF EXISTS ${made[0]}; ${made[1]}`);
  ensureExchangeTurnIndex(db);
  recordTextIndexState(db);
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
}

const TEXT_INDEX_BUILT = 'exchanges_fts_built';
const setMeta = (db: Database.Database, key: string, value: string): void => {
  db.prepare('INSERT OR REPLACE INTO fts_meta(key, value) VALUES (?, ?)').run(key, value);
};
const metaOf = (db: Database.Database, key: string): string | undefined =>
  db.prepare('SELECT value FROM fts_meta WHERE key = ?').pluck().get(key) as string | undefined;

/**
 * The search trusts the text index only when it is marked as built: right after it is made it is empty, however many
 * turns there are. One that lacks turns can be about others too (a database restored from a dump numbers its rows
 * anew), so it is emptied until backfill-fts.mjs builds it.
 */
function recordTextIndexState(db: Database.Database): void {
  const incomplete = db.prepare(
    'SELECT 1 FROM exchanges e WHERE NOT EXISTS (SELECT 1 FROM exchanges_fts_docsize d WHERE d.id = e.rowid) LIMIT 1',
  ).get() !== undefined;
  const mark = metaOf(db, TEXT_INDEX_BUILT);
  if (incomplete) db.exec(`INSERT INTO exchanges_fts(exchanges_fts) VALUES('delete-all')`);
  if (mark === undefined || incomplete) setMeta(db, TEXT_INDEX_BUILT, incomplete ? '0' : '1');
}

/** Build the text index of the turns from their text, in today's format. Returns how many turns it holds. */
export function rebuildTextIndex(db: Database.Database): number {
  return db.transaction(() => {
    const made = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'exchanges_fts'`).pluck().get() as string | undefined;
    if (!/detail\s*=\s*column/i.test(made ?? '')) db.exec(`DROP TABLE IF EXISTS exchanges_fts; ${TEXT_INDEX}`);
    db.exec(`INSERT INTO exchanges_fts(exchanges_fts) VALUES('rebuild')`);
    setMeta(db, TEXT_INDEX_BUILT, '1');
    return db.prepare('SELECT count(*) FROM exchanges_fts_docsize').pluck().get() as number;
  }).immediate();
}

/** One turn of one file: what insertExchange looks up to remove older snapshots of a turn. */
export const EXCHANGE_TURN_INDEX = 'idx_exchanges_path_line';
export function createExchangeTurnIndex(db: Database.Database): void {
  db.exec(`CREATE INDEX IF NOT EXISTS ${EXCHANGE_TURN_INDEX} ON exchanges(archive_path, line_start)`);
}
/** Only while there are no turns: later it takes minutes under the write lock (scripts/dedupe-exchange-snapshots.mjs --create-index). */
export function ensureExchangeTurnIndex(db: Database.Database): void {
  if (!db.prepare('SELECT 1 FROM exchanges LIMIT 1').get()) createExchangeTurnIndex(db);
}

/**
 * An index on a column of two values, which the planner picks where there are better ones. 1.7.x makes it at every
 * open, reading all facts under the write lock: while both versions run it is dropped once in this time only, and a
 * statement that says `+is_active` does not take it.
 */
export const FACTS_ACTIVE_INDEX_REDROP_MS = 6 * 60 * 60 * 1000; // configurable-ok
const DROPPED_AT = 'idx_facts_active_dropped_at';
export function dropFactsActiveIndex(db: Database.Database): void {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'idx_facts_active'`).get()) return;
  const droppedLately = (): boolean => {
    const since = Date.now() - Number(metaOf(db, DROPPED_AT));
    return since >= 0 && since < FACTS_ACTIVE_INDEX_REDROP_MS; // false for no record, one that is no number, and one from the future
  };
  if (droppedLately()) return;
  db.transaction(() => {
    if (droppedLately()) return;
    db.exec('DROP INDEX IF EXISTS idx_facts_active');
    setMeta(db, DROPPED_AT, String(Date.now()));
  }).immediate();
}
