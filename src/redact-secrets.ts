import type Database from 'better-sqlite3';
import { backupTableName, checkBackupName, insertRow, putVectorBytes, vectorBytes, vectorFormat } from './cleanup-backup.js';
import { IN_LIST } from './row-backup.js';
import { secretRejectReason } from './secret-scan.js';
import { hasTable } from './sql.js';
import type { Fact } from './types.js';
import { readUndoFile, withUndoFile } from './undo-file.js';
import { dropVector } from './vectors.js';

/** Stored facts that carry a credential. Their text is never printed nor written anywhere. */
export function findSecretFacts(db: Database.Database) {
  const hits: Array<{ id: string; reason: string; field: 'fact' | 'fact_kr'; active: boolean; updatedAt: string }> = [];
  let scanned = 0;
  type Stored = Pick<Fact, 'id' | 'fact' | 'is_active' | 'updated_at'> & { fact_kr: string | null };
  for (const fact of db.prepare('SELECT id, is_active, updated_at, fact, fact_kr FROM facts').iterate() as IterableIterator<Stored>) {
    scanned++;
    const inFact = secretRejectReason(fact.fact);
    const reason = inFact ?? secretRejectReason(fact.fact_kr);
    if (reason) hits.push({ id: fact.id, reason, field: inFact ? 'fact' : 'fact_kr', active: Boolean(fact.is_active), updatedAt: fact.updated_at });
  }
  return { scanned, hits };
}

const BACKUP = 'redact_secret_backup_';
const UNDO_KIND = 'redact-secret-facts-undo';

interface RedactOptions { undoFile: string; dbPath: string; now?: Date; onFound?(found: ReturnType<typeof findSecretFacts>): void }

/**
 * Switch the active ones off and take their vectors out of the index. The undo file says which they were, and a table of
 * the run keeps the vectors. The look at the facts is in the transaction, so that the file says exactly what was changed.
 */
export function deactivateSecretFacts(db: Database.Database, { undoFile, dbPath, now = new Date(), onFound }: RedactOptions) {
  return withUndoFile(undoFile, (write) => db.transaction(() => {
    const found = findSecretFacts(db);
    onFound?.(found);
    const targets = found.hits.filter((hit) => hit.active);
    if (targets.length === 0) return { deactivated: 0, vectorsRemoved: 0, backupTable: null };
    const tables = ['vec_facts', 'vec_facts_kr'].filter((table) => hasTable(db, table));
    const backupTable = tables.length > 0 ? backupTableName(BACKUP, now) : null;
    const appliedAt = now.toISOString();
    // Files of version 1 are from before the vectors were taken out, and name no table.
    const header = { kind: UNDO_KIND, version: 2, db: dbPath, applied_at: appliedAt, count: targets.length, vec_backup_table: backupTable };
    write(header, targets.map(({ id, updatedAt, reason }) => ({ id, is_active: 1, updated_at: updatedAt, reason })));
    if (backupTable) {
      db.exec(`CREATE TABLE ${backupTable} (
        fact_id TEXT NOT NULL, vec_table TEXT NOT NULL, embedding BLOB NOT NULL, quant TEXT NOT NULL, PRIMARY KEY (fact_id, vec_table))`);
    }
    let vectorsRemoved = 0;
    for (const { id } of targets) {
      db.prepare('UPDATE facts SET is_active = 0, updated_at = ? WHERE id = ?').run(appliedAt, id);
      for (const table of tables) {
        const embedding = vectorBytes(db, table, id);
        if (!embedding) continue;
        insertRow(db, backupTable!, { fact_id: id, vec_table: table, embedding, quant: vectorFormat(db, table) });
        dropVector(db, table, id);
        vectorsRemoved++;
      }
    }
    return { deactivated: targets.length, vectorsRemoved, backupTable };
  }).immediate());
}

/**
 * Undo a run from its file. A fact that is not as the run left it stays as it is, and as long as there is one so does
 * the table of the run, which is the only place that has its vectors.
 */
export function restoreSecretFacts(db: Database.Database, undoFile: string) {
  const { header, rows } = readUndoFile<{ id: string; is_active: number; updated_at: string }>(undoFile, UNDO_KIND, [1, 2], (row) =>
    typeof row.id === 'string' && row.is_active === 1 && typeof row.updated_at === 'string');
  const backupTable = (header.vec_backup_table ?? null) as string | null;
  if (backupTable !== null) checkBackupName(BACKUP, backupTable);
  return db.transaction(() => {
    const isBack = db.prepare('SELECT 1 FROM facts WHERE id = ? AND is_active = 1 AND updated_at = ?');
    const switchOn = db.prepare('UPDATE facts SET is_active = 1, updated_at = ? WHERE id = ? AND is_active = 0 AND updated_at = ?');
    const already = rows.filter((row) => isBack.get(row.id, row.updated_at)).length;
    const back = rows.filter((row) => switchOn.run(row.updated_at, row.id, header.applied_at).changes > 0);
    const hadBackup = backupTable !== null && hasTable(db, backupTable);
    if (backupTable !== null && !hadBackup && back.length > 0) {
      throw new Error(`vector backup table ${backupTable} is gone — the facts would come back without their vectors`);
    }
    const kept = hadBackup ? db.prepare(`SELECT fact_id, vec_table, embedding, quant FROM ${backupTable} WHERE fact_id ${IN_LIST}`).raw()
      .all(JSON.stringify(back.map((row) => row.id))) as Array<[string, string, Buffer, string]> : [];
    for (const [id, table, bytes, format] of kept) putVectorBytes(db, table, id, bytes, format);
    const changedSince = rows.length - back.length - already;
    if (hadBackup && changedSince === 0) db.exec(`DROP TABLE ${backupTable}`);
    return { of: rows.length, restored: back.length, already, changedSince, vectorsRestored: kept.length, backupTable, hadBackup };
  }).immediate();
}
