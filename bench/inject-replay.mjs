#!/usr/bin/env node
// Injection replay bench: the sample, the snapshot and the replay (docs/plans/2026-10-19-memorilla-applicability.md).
//
//   node bench/inject-replay.mjs --build               prompts that are in the log of the hook and in the index, and a snapshot of the facts
//   node bench/inject-replay.mjs --replay              what each variant would have shown for them: lines-<variant>.jsonl
//   node bench/inject-replay.mjs --check-determinism   two more replays, which have to make the same files
//
// The live database is only read. Prompts and facts stay in .bench-out/, which git ignores; inject-judge.mjs --report tells
// numbers. Run `npm run build` first: the selection is the compiled code the hook runs.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { initDatabase } from '../dist/db.js';
import { EMBEDDING_MODEL } from '../dist/embedding-version.js';
import { generateEmbedding, initEmbeddings, queryBaseline } from '../dist/embeddings.js';
import { formatInjectBlock, selectInjectFacts } from '../dist/inject-select.js';
import { getDbPath } from '../dist/paths.js';
import { resolveRepoRoots, scopeMatcher } from '../dist/project-family.js';
import { injectionQuery } from '../dist/prompt-gate.js';
import { columnsOf } from '../dist/sql.js';
import { getVecQuant, vecParamSql } from '../dist/vectors.js';
import {
  alignWindow, benchArgs, buildFactIndex, codeDigest, differing, extractIdentifiers, fileSha, foldSample, gitState, inputDigests, kwLines, makeAsOf,
  REL_VARIANTS, REPO, searchedLogRows, sha256, VARIANTS,
} from './inject-bench-lib.mjs';

const { mode, values, out: OUT } = benchArgs('inject-replay', process.argv.slice(2), {
  '--build': ['--out', '--db', '--log'], '--replay': ['--out', '--suffix', '--variants'], '--check-determinism': ['--out'],
});
const LIVE_INDEX = path.join(os.homedir(), '.config/superpowers/conversation-index');
const LIVE_DB = values['--db'] ?? path.join(LIVE_INDEX, 'db.sqlite');
const LOG = values['--log'] ?? path.join(LIVE_INDEX, 'logs/inject-context.jsonl');
const SNAPSHOT = path.join(OUT, 'snapshot.sqlite');
const fail = (msg) => { console.error(`inject-replay: ${msg}`); process.exit(1); };
const linesFile = (variant, suffix = '') => path.join(OUT, `lines-${variant}${suffix}.jsonl`);
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(OUT, name), 'utf8'));
const writeJson = (name, value) => fs.writeFileSync(path.join(OUT, name), `${JSON.stringify(value, null, 1)}\n`);
const stamp = (file) => { const { mtimeMs, size } = fs.statSync(file); return { mtimeMs, size }; };

// ------------------------------------------------------------------ build

/** A new database with the facts of the live one, their relations, changes and vectors, and the sessions each was said in. */
function makeSnapshot(live) {
  process.env.MEMORY_BANK_DB_PATH = SNAPSHOT;   // initDatabase makes and changes whatever this says
  if (path.resolve(getDbPath()) !== SNAPSHOT) fail('the snapshot would be another database — refusing');
  for (const end of ['', '-wal', '-shm']) fs.rmSync(SNAPSHOT + end, { force: true });
  const snap = initDatabase();
  const copied = {};
  const fill = (table, columns, rows, valueOf = (column) => `@${column}`) => {
    const insert = snap.prepare(`INSERT INTO ${table} (${columns}) VALUES (${columns.map(valueOf)})`);
    copied[table] = 0;
    snap.transaction(() => { for (const row of live.prepare(rows).iterate()) copied[table] += insert.run(row).changes; })();
  };
  for (const table of ['facts', 'ontology_relations', 'fact_revisions']) {
    const known = columnsOf(snap, table);
    const columns = columnsOf(live, table).filter((column) => known.includes(column) && !(table === 'facts' && column === 'embedding'));
    fill(table, columns, `SELECT ${columns} FROM ${table}`);
  }
  for (const table of ['vec_facts', 'vec_facts_kr']) {
    // In the format they are stored in there, whatever a new database would use.
    const ddl = live.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).pluck().get(table) ?? fail(`live DB has no ${table}`);
    const quant = getVecQuant(live, table);
    snap.exec(`DROP TABLE IF EXISTS ${table}; ${ddl}; DELETE FROM vec_int8_scale WHERE table_name = '${table}'`);
    if (quant.dtype === 'int8') snap.prepare('INSERT INTO vec_int8_scale (table_name, scale) VALUES (?, ?)').run(table, quant.scale);
    fill(table, ['id', 'embedding'], `SELECT id, embedding FROM ${table}`, (column) => (column === 'id' ? '@id' : vecParamSql(quant).replace('?', '@embedding')));
  }
  snap.exec('CREATE TABLE bench_fact_sessions (fact_id TEXT NOT NULL, session_id TEXT NOT NULL)');
  const isList = `json_valid(source_exchange_ids) AND json_type(source_exchange_ids) = 'array'`;
  fill('bench_fact_sessions', ['fact_id', 'session_id'], `SELECT DISTINCT f.id AS fact_id, e.session_id FROM facts f
    JOIN json_each(CASE WHEN ${isList} THEN source_exchange_ids ELSE '[]' END) s JOIN exchanges e ON e.id = s.value WHERE e.session_id <> ''`);
  snap.close();
  return { ...copied, bad_source_exchange_ids: live.prepare(`SELECT count(*) FROM facts WHERE source_exchange_ids <> '' AND NOT (${isList})`).pluck().get() };
}

async function build() {
  if (!fs.existsSync(LIVE_DB)) fail(`no database at ${LIVE_DB}`);
  fs.mkdirSync(OUT, { recursive: true });
  if (fs.existsSync(SNAPSHOT) && fs.realpathSync(LIVE_DB) === fs.realpathSync(SNAPSHOT)) fail('the snapshot would replace the database it is made from — refusing');
  const before = stamp(LIVE_DB);
  const logRows = [`${LOG}.old`, LOG].filter((file) => fs.existsSync(file)).flatMap((file) => fs.readFileSync(file, 'utf8').split('\n'))
    .flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  const searched = searchedLogRows(logRows);

  const live = new Database(LIVE_DB, { readonly: true, fileMustExist: true });
  sqliteVec.load(live);
  live.exec('BEGIN');   // everything is read as it is at one moment
  const turnOf = live.prepare(`
    SELECT id AS exchangeId, session_id AS sessionId, timestamp AS ts, user_message AS message FROM exchanges
    WHERE timestamp BETWEEN ? AND ? AND cwd = ? AND length(user_message) = ? ORDER BY timestamp, id LIMIT 1`);
  const aligned = searched.flatMap(({ ts, project, prompt_len }) => {
    const turn = turnOf.get(...alignWindow(ts), project, prompt_len);
    return turn ? [{ project, ...turn }] : [];
  });
  const { sample, dropped } = foldSample(aligned, injectionQuery);
  if (sample.length === 0) fail(`no log row aligned with an indexed prompt (log rows ${logRows.length}, searched ${searched.length})`);
  const snapshot = makeSnapshot(live);
  live.exec('COMMIT');
  live.close();
  writeJson('sample.json', sample);
  const after = stamp(LIVE_DB);
  const about = {
    live_unchanged: before.mtimeMs === after.mtimeMs && before.size === after.size, handle_readonly: live.readonly,
    distinct_prompts: sample.length, train: sample.filter((p) => p.split === 'train').length, heldout: sample.filter((p) => p.split === 'heldout').length,
    projects: new Set(sample.map((p) => p.project)).size,
  };
  writeJson('build.json', {
    generatedAt: new Date().toISOString(), live: { path: LIVE_DB, before, after }, log: { rows: logRows.length, searched: searched.length },
    aligned: aligned.length, dropped, sample: about, snapshot: { path: SNAPSHOT, ...snapshot },
  });
  console.log(JSON.stringify({ ...about, snapshot }));
}

// ------------------------------------------------------------------ replay

async function replay() {
  const missing = ['build.json', 'sample.json', 'snapshot.sqlite'].find((name) => !fs.existsSync(path.join(OUT, name)));
  if (missing) fail(`missing ${path.join(OUT, missing)} — run --build first`);
  const variants = values['--variants']?.split(',') ?? VARIANTS;
  const unknown = variants.filter((v) => !VARIANTS.includes(v));
  if (unknown.length) fail(`unknown variant(s): ${unknown.join(', ')}`);
  const suffix = values['--suffix'] ?? '';
  if (!/^[\w.-]*$/.test(suffix)) fail('bad --suffix');
  // What this run is made with, looked at before anything is read and again at the end: a build may come in between.
  const digests = () => ({ inputs: inputDigests(OUT), code: { ...gitState(REPO), files: codeDigest(REPO, EMBEDDING_MODEL) } });
  const bound = digests();

  const sample = readJson('sample.json');
  const db = new Database(SNAPSHOT, { readonly: true, fileMustExist: true });
  sqliteVec.load(db);
  const index = buildFactIndex(db);
  const scan = db.prepare('SELECT * FROM facts WHERE is_active = 1 AND instr(lower(fact), ?) > 0');
  const found = new Map();
  const factsWith = (identifier) => found.get(identifier) ?? found.set(identifier, scan.all(identifier)).get(identifier);
  // C2: for each folder its roots as they are now, by which the report puts it into a repository, and the facts only the wider scope takes in.
  const ofProjects = db.prepare(`SELECT id, scope_project FROM facts WHERE is_active = 1 AND scope_type = 'project'`).all();
  const roots = {};
  const widened = {};
  for (const project of new Set(sample.map((p) => p.project))) {
    const inFamily = scopeMatcher(project, true);
    roots[project] = [...resolveRepoRoots(project)];
    widened[project] = roots[project].length ? ofProjects.filter((f) => f.scope_project !== project && inFamily(f.scope_project)).map((f) => f.id) : [];
  }

  await initEmbeddings();
  const rows = Object.fromEntries(variants.map((v) => [v, []]));
  const meta = { prompts: sample.length, hard: [], affectedRegistered: [], affectedAsOf: [], kw: { identifiers: 0, picked: 0, bypassSkipped: 0 } };
  for (const p of sample) {
    const embedding = await generateEmbedding(p.query, 'query');
    const baseline = await queryBaseline(embedding);
    const asOf = makeAsOf(index, p);
    const select = (options) => selectInjectFacts(db, embedding, baseline, p.project, { relMargin: null, scopeFamily: false, ...asOf, ...options });
    const v0 = select({});
    for (const v of variants) {
      const selection = v in REL_VARIANTS ? select({ relMargin: REL_VARIANTS[v] }) : v === 'family' ? select({ scopeFamily: true }) : v0;
      const items = [...selection.lines];
      if (v === 'kw') {
        const identifiers = extractIdentifiers(p.query, p.project);
        const inScope = scopeMatcher(p.project, false);
        const isThere = (f) => asOf.visibleFactId(f.id) && (f.scope_type !== 'project' || inScope(f.scope_project));
        const { picked, bypassSkipped } = kwLines(identifiers, new Map(identifiers.map((word) => [word, factsWith(word).filter(isThere)])), items.map((l) => l.fact.id));
        items.push(...picked.map((fact) => ({ fact, note: '[kw]', origin: 'kw', margin: null })));
        for (const [what, n] of Object.entries({ identifiers: identifiers.length, picked: picked.length, bypassSkipped })) meta.kw[what] += n;
      }
      const lines = items.slice(0, formatInjectBlock(items).shown)
        .map(({ fact, origin, note, margin }) => ({ id: fact.id, origin, note, margin: margin === null ? null : Math.round(margin * 1e6) / 1e6 }));
      rows[v].push({ qid: p.qid, lines, candidates: selection.candidates, gated: selection.gated.length, rel_gated_out: selection.relGatedOut, rel_unscored: selection.relUnscored });
      if (v === 'v0' && lines.length === 0) meta.hard.push(p.qid);
    }
    if (widened[p.project].length > 0) meta.affectedRegistered.push(p.qid);
    if (widened[p.project].some(asOf.visibleFactId)) meta.affectedAsOf.push(p.qid);
  }
  db.close();
  const hashes = {};
  for (const v of variants) {
    const body = rows[v].map((row) => `${JSON.stringify(row)}\n`).join('');
    fs.writeFileSync(linesFile(v, suffix), body);
    hashes[v] = sha256(body);
  }
  const now = digests();
  const drift = [...differing(bound.inputs, now.inputs), ...differing(bound.code.files, now.code.files)];
  if (drift.length) fail(`inputs or code changed while the replay ran (${drift.slice(0, 5).join(', ')}) — run it again`);
  if (!suffix) writeJson('replay-meta.json', { ...meta, generatedAt: new Date().toISOString(), hashes, roots, ...bound });
  console.log(JSON.stringify({
    prompts: sample.length, variants, hard: meta.hard.length, affected: meta.affectedRegistered.length, affectedAsOf: meta.affectedAsOf.length, kw: meta.kw, hashes,
  }));
}

/** Two more replays, compared with the files the judge reads. */
function checkDeterminism() {
  const missing = VARIANTS.filter((v) => !fs.existsSync(linesFile(v)));
  if (missing.length) fail(`no lines file for ${missing.join(', ')} in ${OUT} — run --replay first (order: --build → --replay → --check-determinism)`);
  const again = ['.det-a', '.det-b'];
  for (const suffix of again) execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--replay', '--out', OUT, '--suffix', suffix], { stdio: ['ignore', 'ignore', 'inherit'] });
  const variants = Object.fromEntries(VARIANTS.map((v) => {
    const [a, b, lines] = [...again, ''].map((suffix) => fileSha(linesFile(v, suffix)));
    return [v, { a, b, lines, identical: a === b && a === lines }];
  }));
  const identical = Object.values(variants).every((v) => v.identical);
  writeJson('determinism.json', { generatedAt: new Date().toISOString(), identical, variants });
  console.log(JSON.stringify({ identical, variants: Object.fromEntries(Object.entries(variants).map(([v, x]) => [v, x.identical])) }));
  if (!identical) process.exit(1);
}

await { '--build': build, '--replay': replay, '--check-determinism': checkDeterminism }[mode]();
