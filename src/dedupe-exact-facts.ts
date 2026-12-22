import type Database from 'better-sqlite3';
import { backupTableName, checkBackupTable, FACT_VECTOR_COLUMNS, factVectors, insertRow, putFactVectors, type FactVectors } from './cleanup-backup.js';
import { orderFacts, saveStatementWindow } from './fact-chronology.js';
import { ensureFactContentAtColumn, raiseFactContentTime, rowToFact } from './fact-db.js';
import { sourceList } from './fact-sources.js';
import { columnsOf } from './sql.js';
import { sentenceKey } from './text.js';
import type { Fact } from './types.js';
import { dropVector } from './vectors.js';

/**
 * Merge the active facts of one scope that say the same sentence, without asking a model. As in a consolidation, the
 * oldest one stays and takes the sources of the others, which are switched off. Whether it takes their confirmations too
 * is up to the caller: the largest groups are boilerplate, and summed counts would put those first at a session start.
 */
const BACKUP = 'dedupe_exact_backup_';

type Member = Pick<Fact, 'id' | 'fact' | 'scope_type' | 'scope_project'>;

/** The groups, oldest fact first. */
export function findExactDuplicateGroups(db: Database.Database): Member[][] {
  const groups = new Map<string, Member[]>();
  for (const fact of db.prepare('SELECT id, fact, scope_type, scope_project FROM facts WHERE is_active = 1 ORDER BY created_at, id').all() as Member[]) {
    const key = JSON.stringify([fact.scope_type, fact.scope_project, sentenceKey(fact.fact)]);
    groups.set(key, [...(groups.get(key) ?? []), fact]);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

type StoredFact = Omit<Fact, 'source_exchange_ids'> & { source_exchange_ids: string | null };
const storedFact = (db: Database.Database, id: string) => db.prepare('SELECT * FROM facts WHERE id = ?').get(id) as StoredFact | undefined;
const clockOf = (fact: StoredFact): string => JSON.stringify([fact.content_at ?? null, fact.statement_window ?? null]);

/**
 * The sentence was said as late as the latest of its facts says, and a contradiction goes by that. When none of them is
 * the latest for certain, the window the survivor may have goes: its sources, united, are the evidence then.
 */
function carryLatestTime(db: Database.Database, facts: Fact[]): void {
  const [survivor] = facts;
  const latest = facts.reduce((newest, fact) => orderFacts(db, newest, fact).newer);
  const orders = facts.filter((fact) => fact !== latest).map((fact) => orderFacts(db, latest, fact));
  const window = orders.some((order) => order.uncertain) ? null : orders[0].window;
  if (window) return saveStatementWindow(db, survivor.id, window);
  if (survivor.statement_window) db.prepare('UPDATE facts SET statement_window = NULL WHERE id = ?').run(survivor.id);
  raiseFactContentTime(db, survivor.id, facts.map((fact) => fact.content_at ?? fact.created_at).sort().at(-1)!);
}

/** Merge the groups in one transaction, with a copy of what it changes in a new table. */
export function applyExactDedupe(db: Database.Database, groups: Member[][], { counts, now = new Date() }: { counts: 'sum' | 'keep'; now?: Date }) {
  const result = { groups: 0, deactivated: 0, groupsChangedSinceCheck: 0, backupTable: null as string | null };
  const table = backupTableName(BACKUP, now);
  ensureFactContentAtColumn(db);
  db.transaction(() => {
    db.exec(`CREATE TABLE ${table} (
      id TEXT PRIMARY KEY, role TEXT NOT NULL, survivor_id TEXT NOT NULL, consolidated_count INTEGER, source_exchange_ids TEXT, updated_at TEXT,
      count_added INTEGER NOT NULL DEFAULT 0, sources_after TEXT, clock TEXT, clock_after TEXT, restore_done INTEGER NOT NULL DEFAULT 0,
      ${FACT_VECTOR_COLUMNS})`);
    const asFound = new Set(findExactDuplicateGroups(db).map((group) => JSON.stringify(group)));
    for (const group of groups) {
      if (!asFound.has(JSON.stringify(group))) {
        result.groupsChangedSinceCheck++;
        continue;
      }
      const facts = group.map(({ id }) => storedFact(db, id)!);
      const [survivor, ...removed] = facts;
      const sources = JSON.stringify([...new Set(facts.flatMap((fact) => sourceList(fact.source_exchange_ids)))]);
      const added = counts === 'sum' ? removed.reduce((sum, fact) => sum + Math.max(1, fact.consolidated_count ?? 1), 0) : 0;
      carryLatestTime(db, facts.map((fact) => rowToFact({ ...fact })));
      db.prepare('UPDATE facts SET consolidated_count = consolidated_count + ?, source_exchange_ids = ? WHERE id = ?').run(added, sources, survivor.id);

      const copy = ({ id, consolidated_count, source_exchange_ids, updated_at }: StoredFact, more: Record<string, unknown>): unknown =>
        insertRow(db, table, { id, survivor_id: survivor.id, consolidated_count, source_exchange_ids, updated_at, ...factVectors(db, id), ...more });
      const clocks = { clock: clockOf(survivor), clock_after: clockOf(storedFact(db, survivor.id)!) };
      copy(survivor, { role: 'survivor', count_added: added, sources_after: sources, ...clocks });
      for (const fact of removed) {
        copy(fact, { role: 'removed' });
        db.prepare('UPDATE facts SET is_active = 0, updated_at = ? WHERE id = ?').run(now.toISOString(), fact.id);
        for (const vectors of ['vec_facts', 'vec_facts_kr']) dropVector(db, vectors, fact.id);
        result.deactivated++;
      }
      result.groups++;
    }
    if (result.groups === 0) db.exec(`DROP TABLE ${table}`);
    else result.backupTable = table;
  }).immediate();
  return result;
}

type KeptFact = StoredFact & FactVectors & { role: string; count_added: number; sources_after: string; clock?: string; clock_after?: string };

/**
 * Undo a run from its table: the facts it switched off come back, and the survivor gives back the count, the sources and
 * the time, all unless changed since. Each group is undone once: again would undo what a later clean-up did.
 */
export function restoreExactDedupe(db: Database.Database, table: string) {
  checkBackupTable(db, BACKUP, table);
  const time = table.slice(-14);
  const result = { reactivated: 0, survivorsRestored: 0, skippedChanged: 0 };
  db.transaction(() => {
    if (!columnsOf(db, table).includes('restore_done')) {
      // Older versions left no record of an undo. A group none of whose facts bears the time of the run any more has been undone.
      db.exec(`ALTER TABLE ${table} ADD COLUMN restore_done INTEGER NOT NULL DEFAULT 0`);
      result.skippedChanged = db.prepare(`UPDATE ${table} SET restore_done = 1 WHERE survivor_id NOT IN (
        SELECT b.survivor_id FROM ${table} b JOIN facts f ON f.id = b.id
        WHERE b.role = 'removed' AND f.is_active = 0 AND strftime('%Y%m%d%H%M%S', f.updated_at) = ?)`).run(time).changes;
    }
    const isAsLeft = db.prepare(`SELECT 1 FROM facts WHERE id = ? AND is_active = 0 AND strftime('%Y%m%d%H%M%S', updated_at) = ?`);
    const pending = `survivor_id IN (SELECT id FROM ${table} WHERE role = 'survivor' AND restore_done = 0)`;
    for (const row of db.prepare(`SELECT * FROM ${table} WHERE ${pending}`).all() as KeptFact[]) {
      const fact = storedFact(db, row.id);
      if (!fact || (row.role === 'removed' && !isAsLeft.get(row.id, time))) result.skippedChanged++;
      else if (row.role === 'removed') {
        db.prepare('UPDATE facts SET is_active = 1, updated_at = ? WHERE id = ?').run(row.updated_at, row.id);
        putFactVectors(db, row.id, row);
        result.reactivated++;
      } else {
        db.prepare('UPDATE facts SET consolidated_count = MAX(1, consolidated_count - ?) WHERE id = ?').run(row.count_added, row.id);
        db.prepare('UPDATE facts SET source_exchange_ids = ? WHERE id = ? AND source_exchange_ids = ?').run(row.source_exchange_ids, row.id, row.sources_after);
        if (row.clock && row.clock !== row.clock_after && clockOf(fact) === row.clock_after) {
          const [contentAt, window] = JSON.parse(row.clock);
          db.prepare('UPDATE facts SET content_at = ? WHERE id = ?').run(contentAt, row.id);
          if ('statement_window' in fact) db.prepare('UPDATE facts SET statement_window = ? WHERE id = ?').run(window, row.id);
        }
        result.survivorsRestored++;
      }
    }
    db.exec(`UPDATE ${table} SET restore_done = 1 WHERE role = 'survivor' AND restore_done = 0`);
  }).immediate();
  return result;
}
