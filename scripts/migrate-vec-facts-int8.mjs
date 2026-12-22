#!/usr/bin/env node
// Stores the vectors of the facts (vec_facts, vec_facts_kr, vec_categories) of a database from before 1.3.4 as bytes
// at a scale of their own instead of floats - or makes floats of them again (--restore).
//   node scripts/migrate-vec-facts-int8.mjs [--db PATH] [--backup-dir DIR] [--dry-run]
//   node scripts/migrate-vec-facts-int8.mjs --restore BACKUP.jsonl.gz [--db PATH] [--allow-other-db]
// Code before 1.7.7 cannot read that scale, so nothing is changed (exit 2) while a process or an installed plugin with
// such code is around (src/vec-migrate-guard.ts). Going back to such a version needs --restore first. The floats go
// into a backup that is read back before anything is changed. Each table is changed in a transaction of its own: when
// one fails, those before it are done, and running it again does the rest. Tables of bytes at scale 127 stay: what
// they have lost of the floats does not come back.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { getIndexDir, privateDir } from '../dist/paths.js';
import { ensureSchema } from '../dist/schema.js';
import { hasTable } from '../dist/sql.js';
import { convertVecTable, vecTableFill } from '../dist/vec-compact.js';
import { findOldCode, VEC_SCALE_MIN_VERSION } from '../dist/vec-migrate-guard.js';
import { embeddingToVecBlob, FACT_VEC_INT8_SCALE, FACT_VEC_TABLES, floatsOf, getVecQuant } from '../dist/vectors.js';
import { lockVectorTables } from '../dist/worker.js';
import { repairArgs, withRepairDb } from './lib/repair.mjs';

const BYTES = { dtype: 'int8', scale: FACT_VEC_INT8_SCALE };
const FLOATS = { dtype: 'float32', scale: 1 };
const BACKUP_FORMAT = 'memory-bank-vec-backup/1';

const args = repairArgs(
  { values: ['--db', '--backup-dir', '--restore'], flags: ['--dry-run', '--allow-other-db'] },
  [{ flag: '--restore', allow: ['--allow-other-db'] }, { label: 'a migration', allow: ['--backup-dir', '--dry-run'] }],
);
const dryRun = args.flags.has('--dry-run');
const digestOf = (lines) => crypto.createHash('sha256').update(lines.map((line) => `${line}\n`).join('')).digest('hex');

/** The header of a backup and its vectors by table and id. Throws when it is not whole. */
function readBackup(file) {
  const [first, ...lines] = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean);
  const header = JSON.parse(first);
  if (header.format !== BACKUP_FORMAT) throw new Error(`${file}: not a ${BACKUP_FORMAT} file`);
  if (digestOf(lines) !== header.sha256) throw new Error(`${file}: sha256 mismatch — backup is damaged`);
  const vectors = new Map(Object.keys(header.tables).map((table) => [table, new Map()]));
  for (const { t, id, b } of lines.map((line) => JSON.parse(line))) vectors.get(t)?.set(id, Buffer.from(b, 'base64'));
  for (const [table, { rows }] of Object.entries(header.tables)) {
    if (vectors.get(table).size !== rows) throw new Error(`${file}: ${table} has ${vectors.get(table).size} rows, header says ${rows}`);
  }
  return { header, vectors };
}

function writeBackup(db, tables, dir) {
  const counts = {};
  const lines = db.transaction(() => tables.flatMap((table) => { // one state of the database, whatever others write
    counts[table] = { dtype: 'float32', rows: vecTableFill(db, table).rows };
    return db.prepare(`SELECT id, embedding FROM ${table}`).all().map(({ id, embedding }) => JSON.stringify({ t: table, id, b: embedding.toString('base64') }));
  }))();
  const at = new Date().toISOString();
  const header = { format: BACKUP_FORMAT, created_at: at, db: fs.realpathSync(db.name), tables: counts, sha256: digestOf(lines) };
  const file = path.join(dir, `vec-facts-float32-${at.replace(/[:.]/g, '-')}.jsonl.gz`);
  privateDir(dir);
  fs.writeFileSync(file, zlib.gzipSync(`${[JSON.stringify(header), ...lines].join('\n')}\n`), { flag: 'wx', mode: 0o600 });
  readBackup(file);
  console.log(`backup: ${file} (verified)`);
}

/** How much old code is around, after a line on each program that was looked at. */
function countOldCode(db) {
  const { processes, installs, lines } = findOldCode(db.name);
  for (const line of lines) console.log(line);
  return { processes, installs };
}
function refused({ processes, installs }) {
  if (processes + installs === 0) return false;
  console.error(`refused: ${processes} process(es) and ${installs} installed plugin dir(s) do not run ≥${VEC_SCALE_MIN_VERSION} code — `
    + 'they would decode (or write) the new tables at scale 127. Wait for live-apply to rotate them (or restart those sessions) and re-run.');
  process.exitCode = 2;
  return true;
}

function migrate(db) {
  const waiting = FACT_VEC_TABLES.filter((table) => {
    const rows = vecTableFill(db, table)?.rows;
    const { dtype, scale } = getVecQuant(db, table);
    if (rows === undefined) console.log(`${table}: absent — skip`);
    else if (dtype === 'float32') console.log(`${table}: float32, ${rows} rows → int8@${BYTES.scale}`);
    else if (scale === BYTES.scale) console.log(`${table}: already int8@${scale} — skip`);
    else console.log(`${table}: int8@${scale} — kept (requantizing int8 cannot restore precision)`);
    return dtype === 'float32';
  });
  const around = countOldCode(db);
  if (dryRun) {
    return console.log(`dry-run: ${waiting.length} table(s) would change, ${around.processes} blocking process(es), ${around.installs} stale install dir(s)`);
  }
  if (waiting.length === 0) return console.log('nothing to migrate.');
  if (refused(around)) return undefined;
  writeBackup(db, waiting, args.values['--backup-dir'] || path.join(getIndexDir(), 'backups'));
  if (refused(countOldCode(db))) return undefined; // a session can have begun during the backup
  for (const table of waiting) {
    const rows = convertVecTable(db, table, BYTES, (bytes) => embeddingToVecBlob(floatsOf(bytes), BYTES));
    console.log(`${table}: ✅ ${rows} rows → int8@${BYTES.scale}`);
  }
  return console.log('done.');
}

function restore(db, file) {
  const { header, vectors } = readBackup(file);
  console.log(`backup ${file}: ${Object.entries(header.tables).map(([table, { rows }]) => `${table}=${rows}`).join(' ')} (verified)`);
  if (header.db !== fs.realpathSync(db.name) && !args.flags.has('--allow-other-db')) {
    console.error(`refused: backup was taken from ${header.db}, not ${db.name} (--allow-other-db to restore it here anyway)`);
    process.exitCode = 2;
    return;
  }
  for (const table of Object.keys(header.tables)) {
    const now = getVecQuant(db, table);
    const saved = vectors.get(table);
    /** By id: a vector that is still the saved one gets its exact numbers back, and one that is not what its bytes say. */
    const origin = new Map();
    const rows = convertVecTable(db, table, FLOATS, (bytes, id) => {
      const exact = saved.get(id);
      const same = exact && embeddingToVecBlob(floatsOf(exact), now).equals(bytes);
      origin.set(id, exact ? (same ? 'saved' : 'rewritten') : 'added');
      if (same) return exact;
      return now.dtype === 'float32' ? bytes : Buffer.from(Float32Array.from(new Int8Array(new Uint8Array(bytes).buffer), (x) => x / now.scale).buffer);
    });
    const count = (what) => [...origin.values()].filter((it) => it === what).length;
    console.log(`${table}: ✅ float32 ${rows} rows (from backup ${count('saved')}, rewritten since ${count('rewritten')} `
      + `and added since ${count('added')} dequantized, ${saved.size - count('saved') - count('rewritten')} deleted since not restored)`);
  }
}

await withRepairDb('migrate-vec-facts-int8', args, { write: !dryRun }, (db) => {
  if (!dryRun) {
    process.on('exit', lockVectorTables());
    ensureSchema(db);
  }
  if (args.mode) restore(db, args.values['--restore']);
  else migrate(db);
});
