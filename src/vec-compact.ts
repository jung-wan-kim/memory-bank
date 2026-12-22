import type Database from 'better-sqlite3';
import { hasTable, pauseForOtherWriters, putRows } from './sql.js';
import { messageOf } from './text.js';
import { factVecTableDdl, putBytes, VEC_INT8_SCALE_TABLE, VEC_TABLES, type VecQuant } from './vectors.js';

/**
 * A vec0 table has its vectors in chunks of 1,024 slots, and a search reads every slot of every chunk. A deleted vector
 * leaves its slot empty, a changed one goes to the last chunk, and only a chunk that holds nothing at all is given back.
 */
const CHUNK_SLOTS = 1024;
export interface VecFill {
  table: string;
  rows: number;
  slots: number;
  chunks: number;
  /** rows / slots; 1 for an empty table. */
  ratio: number;
}

/** null when there is no such table. */
export function vecTableFill(db: Database.Database, table: string): VecFill | null {
  if (!hasTable(db, table)) return null;
  const { rows, slots, chunks } = db.prepare(
    `SELECT (SELECT count(*) FROM ${table}_rowids) AS rows, coalesce(sum(size), 0) AS slots, count(*) AS chunks FROM ${table}_chunks`,
  ).get() as { rows: number; slots: number; chunks: number };
  return { table, rows, slots, chunks, ratio: slots === 0 ? 1 : rows / slots };
}

export type CompactOutcome =
  | { table: string; action: 'compacted'; before: VecFill; after: VecFill }
  | { table: string; action: 'skipped'; reason: string; fill: VecFill | null }
  | { table: string; action: 'failed'; error: string };

/** Free the empty slots of the tables that are filled below `minRatio`. What fails for one table is told and leaves the others. */
export const compactSparseVecTables = (db: Database.Database, { minRatio = 0.8, pauseMs }: { minRatio?: number; pauseMs?: number } = {}): CompactOutcome[] =>
  VEC_TABLES.map((table) => {
    try {
      return compact(db, table, minRatio, pauseMs);
    } catch (error) {
      return { table, action: 'failed', error: messageOf(error) };
    }
  });

/** Every version of this program has made vector tables with these two columns. Any other would be lost in a copy. */
function assertPlain(db: Database.Database, table: string): void {
  const sql = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').pluck().get(table) as string;
  if (!/\(idTEXTPRIMARYKEY,embedding(int8|float)\[384\]\)$/i.test(sql.replace(/\s+/g, ''))) throw new Error(`${table}: unsupported vec0 schema — ${sql}`);
}

/** The vectors of the emptiest chunks go to the end, a chunk in each transaction, until no chunk could be spared any more. */
function compact(db: Database.Database, table: string, minRatio: number, pauseMs?: number): CompactOutcome {
  const fill = vecTableFill(db, table);
  const skipped = (reason: string): CompactOutcome => ({ table, action: 'skipped', reason, fill });
  if (!fill) return skipped('absent');
  if (fill.ratio >= minRatio) return skipped(`fill ${fill.ratio.toFixed(3)} ≥ ${minRatio}`);
  if (fill.slots - fill.rows < CHUNK_SLOTS) return skipped(`only ${fill.slots - fill.rows} free slots`);
  assertPlain(db, table);
  const emptiest = db.prepare(`SELECT chunk_id FROM ${table}_rowids GROUP BY chunk_id
    HAVING chunk_id < (SELECT max(chunk_id) FROM ${table}_chunks) ORDER BY count(*)`).pluck().all();
  const idsIn = db.prepare(`SELECT id FROM ${table}_rowids WHERE chunk_id = ?`).pluck();
  const bytesOf = db.prepare(`SELECT embedding FROM ${table} WHERE id = ?`).pluck();
  const isThere = db.prepare(`SELECT 1 FROM ${table}_chunks WHERE chunk_id = ?`);
  let after = fill;
  for (const chunk of emptiest) {
    db.transaction(() => {
      for (const id of idsIn.all(chunk) as string[]) putBytes(db, table, id, bytesOf.get(id) as Buffer);
      if (isThere.get(chunk)) throw new Error(`${table}: this sqlite-vec keeps empty chunks (0.1.9 gives them back)`);
    }).immediate();
    after = vecTableFill(db, table)!;
    if (after.slots - after.rows < CHUNK_SLOTS) break;
    pauseForOtherWriters(pauseMs);
  }
  return { table, action: 'compacted', before: fill, after };
}

/**
 * Give a table another format; `convert` says what the stored bytes of a vector become, which is worked out before the
 * write lock is taken. Under it the table is made anew with every vector it has then: vec0 numbers every write, so
 * those written in the meantime are known. Throws, and leaves the table as it was, when it does not hold what was
 * written. Returns the number of vectors.
 */
export function convertVecTable(db: Database.Database, table: string, to: VecQuant, convert: (bytes: Buffer, id: string) => Buffer): number {
  assertPlain(db, table);
  const writes = db.prepare(`SELECT rowid AS write, id FROM ${table}_rowids`);
  const bytesOf = db.prepare(`SELECT embedding FROM ${table} WHERE id = ?`).pluck();
  const converted = new Map<number, Buffer>();
  const convertAll = (): Array<[string, Buffer]> => (writes.all() as Array<{ write: number; id: string }>).map(({ write, id }) => {
    if (!converted.has(write)) converted.set(write, convert(bytesOf.get(id) as Buffer, id));
    return [id, converted.get(write)!];
  });
  convertAll();
  return db.transaction(() => {
    const vectors = convertAll();
    db.exec(`DROP TABLE ${table}; ${factVecTableDdl(table, to.dtype === 'int8' ? 'int8' : 'FLOAT')}`);
    db.prepare(`DELETE FROM ${VEC_INT8_SCALE_TABLE} WHERE table_name = ?`).run(table);
    if (to.dtype === 'int8') putRows(db, VEC_INT8_SCALE_TABLE, { table_name: table, scale: to.scale });
    for (const [id, bytes] of vectors) putBytes(db, table, id, bytes);
    const wrong = vectors.find(([id, bytes]) => !bytes.equals(bytesOf.get(id) as Buffer));
    if (wrong || writes.all().length !== vectors.length) throw new Error(`${table}: the converted table does not hold what was written`);
    return vectors.length;
  }).immediate();
}
