#!/usr/bin/env node
// Injection replay bench: the judge and the report (docs/plans/2026-10-19-memorilla-applicability.md).
//
//   node bench/inject-judge.mjs --smoke               one call, which must leave no trace
//   node bench/inject-judge.mjs --judge [--model M] [--concurrency N] [--limit N]    judge what is not judged, then --bind-legacy
//   node bench/inject-judge.mjs --bind-legacy         tie every scored row to the recorded call behind it
//   node bench/inject-judge.mjs --retire-stale        take out the rows that were judged on other text, then --bind-legacy
//   node bench/inject-judge.mjs --report [--doc docs/bench/2026-10-19-inject-replay.md]
//   node bench/inject-judge.mjs --leak-check <file>   exit 1 when a prompt or a fact of the bench is in the file
//
// The judge is asked through callHaiku (src/llm.ts): no settings, plugins, MCP servers or tools of the user, in the folder
// whose transcripts the index leaves out. What was judged stays in .bench-out/, so a run that was cut off goes on.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { EMBEDDING_MODEL } from '../dist/embedding-version.js';
import { truncateFact } from '../dist/fact-text.js';
import { replaceFile } from '../dist/files.js';
import { getInjectLogPath } from '../dist/inject-log.js';
import { callHaiku, parseJsonResponse } from '../dist/llm.js';
import { getProjectsDir, isExcludedProject, LLM_WORKDIR_BASENAME } from '../dist/paths.js';
import { scopeMatcher } from '../dist/project-family.js';
import { messageOf } from '../dist/text.js';
import {
  aggregate, benchArgs, blockDiffers, bootstrapDelta, buildFactIndex, codeDigest, CONTROL_PER_KIND, decide, decideC2, decideC3, decisionsBlock,
  determinismBound, differing, fileSha, firstAttemptSha, gitState, indexCalls, inputDigests, isBypassFact, isRetryMessage, JUDGE_SYSTEM, judgeMessage,
  judgeMessageSha, judgeRetryUser, judgeUserMessage, labelItems, leakFold, leakProbes, legacyBinding, lostJ2Rel, makeAsOf, meanDelta, perPromptCounts,
  placementOf, ratioDelta, REJUDGE_PROMPTS, replyGivesRowScores, REPO, repoOf, scoredMainItems, seededRandom, sha256, THRESHOLDS, validateJudgeReply,
  validity, VARIANTS,
} from './inject-bench-lib.mjs';

const argv = process.argv.slice(2);
const fileAt = argv.indexOf('--leak-check') + 1;
if (fileAt > 0 && argv[fileAt] && !argv[fileAt].startsWith('--')) argv.splice(fileAt, 0, '--file');
const { mode, values, out: OUT } = benchArgs('inject-judge', argv, {
  '--smoke': ['--model', '--db'], '--judge': ['--out', '--model', '--concurrency', '--limit'], '--bind-legacy': ['--out'],
  '--retire-stale': ['--out'], '--report': ['--out', '--doc'], '--leak-check': ['--out', '--file'],
});
const MODEL = values['--model'] ?? 'claude-sonnet-5-5';
const SNAPSHOT = path.join(OUT, 'snapshot.sqlite');
/** What was judged, a line for each call. It is only ever appended to, but for rows that are retired. */
const JUDGMENTS = path.join(OUT, 'judgments.jsonl');
/** The calls themselves, message and reply, under the key of their row. None is ever dropped. */
const JUDGE_CALLS = path.join(OUT, 'judge-calls.jsonl');
/** Which call each scored row is tied to, and which rows were retired or refused. */
const BINDINGS = path.join(OUT, 'judgment-bindings.json');
/** Each of these is a judgment that cannot be tied to the call that made it, and stops the report. */
const BINDING_STOPS = [
  'unbound', 'drifted', 'noReply', 'noCall', 'badItems', 'callReused', 'transcriptMismatch', 'keptWithoutRow', 'malformedRows', 'failedUnbound',
  'duplicateRows', 'overlapItems', 'noSelfRecord', 'notLegacy', 'retiredLost', 'answeredByOther', 'evidenceDrift',
];
const fail = (msg) => { console.error(`inject-judge: ${msg}`); process.exit(1); };
const linesOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()) : []);
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(OUT, name), 'utf8'));
const readBindings = () => (fs.existsSync(BINDINGS) ? JSON.parse(fs.readFileSync(BINDINGS, 'utf8')) : null);
const write = replaceFile;
const bodyOf = (lines) => lines.map((line) => `${line}\n`).join('');
const intArg = (name, otherwise, max) => {
  const raw = values[name];
  if (raw === undefined) return otherwise;
  return /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= max ? Number(raw) : fail(`${name} must be an integer in [1, ${max}]`);
};

// ------------------------------------------------------------------ one call

/**
 * One judgment: a call, and a second one when it throws or its reply is not valid. `message` is the last one that was
 * sent, in the bytes of the SDK path, and `reply` what came back ('' when it threw).
 */
async function judgeCall(prompt, labeled) {
  process.env.MEMORY_BANK_FACT_MODEL = MODEL;
  const first = judgeUserMessage(prompt, labeled);
  let last;
  for (let attempts = 1, user = first; attempts <= 2; attempts++) {
    const message = `${JUDGE_SYSTEM}\n\n${user}`;
    try {
      const reply = await callHaiku(JUDGE_SYSTEM, user, 1024);
      const v = validateJudgeReply(parseJsonResponse(reply), labeled.map((it) => it.label));
      if (v.ok) return { ...v, retried: attempts > 1, reply, message, attempts };
      last = { ok: false, reason: v.reason, message, reply, attempts };
      user = judgeRetryUser(first, v.reason);
    } catch (e) {
      last = { ok: false, reason: `call failed: ${messageOf(e).slice(0, 200)}`, message, reply: '', attempts };
    }
  }
  return last;
}

/** The transcripts of the isolated sessions that are there (they are kept for a day): `<folder>/<file>.jsonl`. */
function llmFiles() {
  const projects = getProjectsDir();
  const folders = fs.existsSync(projects) ? fs.readdirSync(projects) : [];
  return folders.filter((name) => name === LLM_WORKDIR_BASENAME || name.endsWith(`-${LLM_WORKDIR_BASENAME}`))
    .flatMap((folder) => fs.readdirSync(path.join(projects, folder)).filter((name) => name.endsWith('.jsonl')).map((name) => `${folder}/${name}`));
}

/** The call in a transcript of theirs: what was sent, what came back, which model answered and when. */
function readCall(name) {
  const call = { file: name, message: null, reply: '', model: null, at: null, unreadable: 0 };
  for (const line of linesOf(path.join(getProjectsDir(), name))) {
    let entry;
    try { entry = JSON.parse(line); } catch { call.unreadable++; continue; }
    const content = entry.message?.content;
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('') : '';
    if (entry.type === 'user' && call.message === null && text) call.message = text;
    else if (entry.type === 'assistant' && call.message !== null) {
      call.reply += text;
      call.model ??= entry.message?.model ?? null;
      call.at ??= entry.timestamp ?? null;
    }
  }
  return call;
}

/** A prompt and two notes that are always the same. */
const SMOKE_PROMPT = { project: '/tmp/inject-judge-smoke', query: 'Which tool do we use to run database migrations?' };
const SMOKE_LABELED = labelItems([
  { factId: 'a', text: '[decision] Database migrations run through Flyway with versioned SQL files only' },
  { factId: 'b', text: '[note] The team lunch order on Fridays is kimchi stew' },
], 'smoke');

/** AC-008: a call is answered, its transcript lands in the folder the index leaves out, and neither the log nor the index hears of it. */
async function smoke() {
  const linesBefore = linesOf(getInjectLogPath()).length;
  const start = Date.now();
  const reply = await judgeCall(SMOKE_PROMPT, SMOKE_LABELED);
  const newLines = linesOf(getInjectLogPath()).slice(linesBefore).map((line) => { try { return JSON.parse(line); } catch { return {}; } });
  const fromWorkdir = newLines.filter(({ project }) => String(project).endsWith(`/${LLM_WORKDIR_BASENAME}`)).length;
  const transcript = llmFiles().filter((name) => fs.statSync(path.join(getProjectsDir(), name)).mtimeMs >= start - 1000)
    .map((name) => ({ folder: path.dirname(name), file: path.basename(name), excluded: isExcludedProject(path.dirname(name)) })).at(-1) ?? null;
  // Such sessions run every day, so an index that takes them would have some of the last weeks. Older ones are from before they were left out.
  const db = new Database(values['--db'] ?? path.join(os.homedir(), '.config/superpowers/conversation-index/db.sqlite'), { readonly: true, fileMustExist: true });
  const theirs = `FROM exchanges WHERE (project LIKE '%memory-bank-llm' OR cwd LIKE '%/memory-bank-llm')`;
  const since = new Date(start - 30 * 86_400_000).toISOString();
  const recent = db.prepare(`SELECT count(*) ${theirs} AND timestamp >= ?`).pluck().get(since);
  const { n, newest } = db.prepare(`SELECT count(*) AS n, max(timestamp) AS newest ${theirs}`).get();
  db.close();
  const result = {
    reply_valid: reply.ok, reply_reason: reply.ok ? null : reply.reason,
    scores: reply.ok ? Object.fromEntries(SMOKE_LABELED.map((it) => [it.factId, reply.scores.get(it.label)])) : null,
    inject_log_new_lines_total: newLines.length, inject_log_delta: fromWorkdir, llm_workdir_transcript: transcript,
    llm_workdir_exchanges: recent, llm_workdir_exchanges_window: `timestamp >= ${since}`,
    llm_workdir_exchanges_all_time: n, llm_workdir_exchanges_newest: newest,
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'smoke.json'), `${JSON.stringify(result, null, 1)}\n`);
  console.log(JSON.stringify(result));
  process.exit(reply.ok && fromWorkdir === 0 && recent === 0 && transcript?.excluded ? 0 : 1);
}

// ------------------------------------------------------------------ what is in the folder

function loadBench() {
  const files = ['sample.json', 'replay-meta.json', 'snapshot.sqlite', ...VARIANTS.map((v) => `lines-${v}.jsonl`)];
  const missing = files.find((name) => !fs.existsSync(path.join(OUT, name)));
  if (missing) fail(`missing ${path.join(OUT, missing)} — run inject-replay.mjs --build and --replay first`);
  const lines = Object.fromEntries(VARIANTS.map((v) => [v, new Map(linesOf(path.join(OUT, `lines-${v}.jsonl`)).map((l) => JSON.parse(l)).map((r) => [r.qid, r.lines]))]));
  const sample = readJson('sample.json');
  const shown = new Map(sample.map(({ qid }) => [qid, new Set(VARIANTS.flatMap((v) => (lines[v].get(qid) ?? []).map((l) => l.id)))]));
  return { sample, meta: readJson('replay-meta.json'), lines, shownIds: (qid) => shown.get(qid) ?? new Set() };
}

/** What the judge is shown for a fact, from the snapshot as it is now. */
function judgedTextOf() {
  const db = new Database(SNAPSHOT, { readonly: true, fileMustExist: true });
  const texts = new Map(db.prepare('SELECT id, fact, category FROM facts').all().map(({ id, fact, category }) => [id, `[${category}] ${truncateFact(fact)}`]));
  db.close();
  return (id) => texts.get(id) ?? `\0missing fact ${id}`;
}

/** A row is known by the digest of its line. */
const rowKey = sha256;

/** The rows, each with its `key`, which is no part of it. A last line that is cut off is `torn`, its call is made again; anywhere else it is damage. */
function loadJudgments() {
  const lines = linesOf(JUDGMENTS);
  const rows = lines.flatMap((line, i) => {
    try { return [Object.defineProperty(JSON.parse(line), 'key', { value: rowKey(line) })]; } catch {
      return i === lines.length - 1 ? [] : fail(`${JUDGMENTS}: line ${i + 1} of ${lines.length} is not JSON — not a torn tail`);
    }
  });
  return Object.assign(rows, { torn: lines.length - rows.length });
}

/** Before anything is appended to a file: cut a last line that is cut off, or give a whole one its end. Returns how many were cut. */
function closeTornTail(file) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (!text || text.endsWith('\n')) return 0;
  const start = text.lastIndexOf('\n') + 1;
  try {
    JSON.parse(text.slice(start));
    fs.appendFileSync(file, '\n');
    return 0;
  } catch {
    fs.truncateSync(file, Buffer.byteLength(text.slice(0, start)));
    return 1;
  }
}

const readKept = () => linesOf(JUDGE_CALLS).map((line, i) => {
  try { return JSON.parse(line); } catch { return fail(`${JUDGE_CALLS}: line ${i + 1} is not JSON — run --bind-legacy (it cuts an interrupted last line)`); }
});

/** The calls --judge kept itself (`self/<key>`), by row. One that was retired binds nothing again. */
function selfRecords(lines) {
  const out = new Map();
  for (const c of lines) if (c.file === `self/${c.key}` && !c.retired && !out.has(c.key)) out.set(c.key, c);
  return out;
}
/** The kept calls by row: the first of a key is the one that is bound. */
const firstPerKey = (lines) => new Map(lines.filter((c) => !c.retired).reverse().map((c) => [c.key, c]));

/** A mark on a kept call is written down too: how many of those that were are gone from the file? */
const retiredEntries = (lines) => lines.filter((c) => c.retired).map((c) => ({ sha: sha256(JSON.stringify(c)), key: c.key, file: c.file }));
const mergeRetired = (a, b) => [...new Map([...a, ...b].map((e) => [e.sha, e])).values()];
function retiredLost(entries, keptLines) {
  const there = new Set(keptLines.map((c) => sha256(JSON.stringify(c))));
  return entries.filter((e) => !there.has(e.sha)).length;
}

// ------------------------------------------------------------------ is this the call behind that row?

const isSentAs = (c, j, message) => c?.key === j.key && firstAttemptSha(c.message ?? '') === message && c.model === j.model;

/** The call --judge kept right after it wrote the scored row `j`. */
const selfCallHolds = (j, c, textOf, parse) => Boolean(j.bound) && isSentAs(c, j, j.bound.message)
  && typeof c.reply === 'string' && replyGivesRowScores(j, j.bound.seed, c.reply, textOf, parse);

/** The call of a failed row: as it was sent then, whatever the facts say today, and with no valid answer. */
function failedCallHolds(j, c, textOf, parse) {
  if (!j.bound || !Array.isArray(j.items) || !isSentAs(c, j, j.bound.message) || c.file !== `self/${j.key}`) return false;
  const labels = labelItems(j.items.map((it) => ({ ...it, text: textOf(it.factId) })), j.bound.seed).map((it) => it.label);
  return typeof c.reply === 'string' && !validateJudgeReply(parse(c.reply), labels).ok;
}

/** The kept call that the binding `b` of a row names. */
const keptCallHolds = (j, b, c, textOf, parse) => isSentAs(c, j, b.message) && c.file === b.call?.file && c.model === b.call.model
  && sha256(c.message) === b.call.messageSha && sha256(c.reply) === b.call.replySha && replyGivesRowScores(j, b.seed, c.reply, textOf, parse);

/** A row is written as its call returns, so ten minutes are plenty: the same bytes at another time are another call. */
const ANSWER_WINDOW_MS = 10 * 60 * 1000;
/** Whether a transcript can be the call of a row written at `rowAt`. When a time is not known it can, and another model's answer is refused. */
function answeredBefore(callAt, rowAt) {
  const [c, r] = [callAt, rowAt].map((at) => Date.parse(at ?? ''));
  if (Number.isNaN(c) || Number.isNaN(r)) return true;
  return c <= r + 60_000 && c >= r - ANSWER_WINDOW_MS;
}

// ------------------------------------------------------------------ judge

/**
 * Take out the rows a report cannot read any more, before anything is asked: those judged on a sentence that has changed
 * (the snapshot was made again), those with a control that is a line shown now, and those another model answered. Their
 * calls stay and are marked. A main row takes the other scored rows of its prompt along, so that the prompt is asked
 * again whole. Failed rows stay for good, V6 counts them.
 */
async function retireStale(sample, lines) {
  const promptOf = new Map(sample.map((p) => [p.qid, p]));
  const textOf = judgedTextOf();
  const doc = readBindings();
  const refused = new Set((doc?.refused ?? []).map((r) => r.key));
  const retiredRows = new Set(doc?.retiredRows ?? []);
  const kept = readKept();
  const selfOf = selfRecords(kept);
  const keptOf = firstPerKey(kept);
  const rows = loadJudgments();
  const stale = new Set();
  const staleQ = new Set();
  for (const j of rows) {
    // retired before, by a run that was cut off, or written back since: it goes and takes nothing along
    if (retiredRows.has(j.key)) { stale.add(j.key); continue; }
    const p = promptOf.get(j.qid);
    if (!p || !j.scores || !Array.isArray(j.items)) continue;   // a failed row is never retired
    // a row somebody wrote by hand is not tied to a call: it stops the report, and nothing goes because of it
    const b = j.bound ?? doc?.rows?.[j.key];
    const holds = j.bound ? selfCallHolds(j, selfOf.get(j.key), textOf, parseJsonResponse) : b && keptCallHolds(j, b, keptOf.get(j.key), textOf, parseJsonResponse);
    if (!holds) continue;
    const off = refused.has(j.key) || j.items.some((it) => it.kind !== 'line' && lines(j.qid).has(it.factId)) || judgeMessageSha(p, j.items, b.seed, textOf) !== b.message;
    if (!off) continue;
    stale.add(j.key);
    if (j.pass === 'main') staleQ.add(j.qid);
  }
  for (const j of rows) if (j.scores && staleQ.has(j.qid)) stale.add(j.key);
  if (!stale.size) return 0;
  // First it is written down which rows go and which marks there will be, then the marks are made, then the rows go: cut
  // off anywhere, the next run finishes the same, whatever has become of the snapshot.
  const calls = kept.map((c) => (stale.has(c.key) && !c.retired ? { ...c, retired: true } : c));
  const retired = mergeRetired(doc?.retired ?? [], retiredEntries(calls));
  write(BINDINGS, JSON.stringify({ ...(doc ?? { version: 6 }), retired, retiredRows: [...new Set([...retiredRows, ...stale])] }, null, 1) + '\n');
  write(JUDGE_CALLS, bodyOf(calls.map((c) => JSON.stringify(c))));
  write(JUDGMENTS, bodyOf(linesOf(JUDGMENTS).filter((line) => !stale.has(rowKey(line)))));
  console.error(`inject-judge: retired ${stale.size} row(s) of ${staleQ.size} prompt(s) — judged on other text, with a control shown now, or answered by another model; they are asked again`);
  return stale.size;
}

async function retireOnly() {
  closeTornTail(JUDGMENTS);
  closeTornTail(JUDGE_CALLS);
  const { sample, shownIds } = loadBench();
  console.log(JSON.stringify({ retired: await retireStale(sample, shownIds) }));
  await bindLegacy();
}

/** Facts to compare with, which the prompt could have seen and was not shown: of its own scope, or else global, and of other repositories. */
function controlsFor(p, active, asOf, shown) {
  const inFamily = scopeMatcher(p.project, true);
  const isOfProject = (f) => f.scope_type === 'project';
  const pick = (pool, n, seed, taken = []) => {
    const rand = seededRandom(`${p.qid}:${seed}`);
    const picked = [];
    for (let tries = 0; tries < 2000 && picked.length < n && pool.length; tries++) {
      const { id } = pool[Math.floor(rand() * pool.length)];
      if (asOf.visibleFactId(id) && !shown.has(id) && !taken.includes(id) && !picked.includes(id)) picked.push(id);
    }
    return picked;
  };
  const same = pick(active.filter((f) => isOfProject(f) && f.scope_project === p.project), CONTROL_PER_KIND, 'same');
  if (same.length < CONTROL_PER_KIND) same.push(...pick(active.filter((f) => !isOfProject(f)), CONTROL_PER_KIND - same.length, 'same-global', same));
  const other = pick(active.filter((f) => isOfProject(f) && f.scope_project !== p.project && !inFamily(f.scope_project)), CONTROL_PER_KIND, 'other');
  return [...same.map((factId) => ({ factId, kind: 'control_same' })), ...other.map((factId) => ({ factId, kind: 'control_other' }))];
}

async function judgeAll() {
  const concurrency = intArg('--concurrency', 4, 8);   // a wrong argument changes no file
  const limit = intArg('--limit', Infinity, 100_000);
  closeTornTail(JUDGMENTS);
  closeTornTail(JUDGE_CALLS);
  const { sample, shownIds: lines } = loadBench();
  const retired = await retireStale(sample, lines);
  const db = new Database(SNAPSHOT, { readonly: true, fileMustExist: true });
  const active = db.prepare('SELECT id, scope_type, scope_project FROM facts WHERE +is_active = 1 ORDER BY rowid').all();
  const index = buildFactIndex(db);
  db.close();
  const textOf = judgedTextOf();

  const prior = loadJudgments().filter((j) => j.model === MODEL);
  const items = scoredMainItems(prior, MODEL);
  const tasks = sample.flatMap((prompt) => {
    const { qid } = prompt;
    const judged = items.get(qid);
    const known = new Set(judged?.map((it) => it.factId));
    const want = [...lines(qid)].filter((id) => !known.has(id)).map((factId) => ({ factId, kind: 'line' }));
    if (want.length === 0) return [];
    if (!judged) want.push(...controlsFor(prompt, active, makeAsOf(index, prompt), lines(qid)));
    return [{ prompt, pass: 'main', want, seed: `${qid}:main:${judged?.length ?? 0}` }];
  });

  // The call goes next to its row, whichever way it was made and whatever came of it: one whose row is gone shows that somebody took it out.
  const keep = (rec, reply) => fs.appendFileSync(JUDGE_CALLS, bodyOf([JSON.stringify({
    key: rowKey(JSON.stringify(rec)), file: `self/${rowKey(JSON.stringify(rec))}`, message: reply.message, reply: reply.reply, model: MODEL, attempts: reply.attempts,
  })]));
  let done = 0;
  let failed = 0;
  const ask = async ({ prompt, pass, want, seed }) => {
    const labeled = labelItems(want.map((it) => ({ ...it, text: textOf(it.factId) })), seed);
    const reply = await judgeCall(prompt, labeled);
    const rec = {
      qid: prompt.qid, pass, model: MODEL, at: new Date().toISOString(), items: want, bound: { seed, message: judgeMessageSha(prompt, want, seed, textOf) },
      ...(reply.ok ? { retried: reply.retried, reply: reply.reply, scores: Object.fromEntries(labeled.map((it) => [it.factId, reply.scores.get(it.label)])) } : { failed: reply.reason }),
    };
    fs.appendFileSync(JUDGMENTS, bodyOf([JSON.stringify(rec)]));
    keep(rec, reply);
    if (!reply.ok) failed++;
    if (++done % 10 === 0) console.error(`inject-judge: ${done} calls (${failed} failed)`);
  };
  const askAll = async (list) => {
    const waiting = [...list];
    await Promise.all(Array.from({ length: concurrency }, async () => { while (waiting.length > 0) await ask(waiting.shift()); }));
  };
  await askAll(tasks.slice(0, limit));
  if (limit === Infinity) {
    // V3: the same items again, in another order.
    const itemsNow = scoredMainItems(loadJudgments(), MODEL);
    const again = new Set(prior.filter((j) => j.pass === 'rejudge' && j.scores).map((j) => j.qid));
    const drawn = sample.filter(({ qid }) => items.has(qid) || tasks.some((t) => t.prompt.qid === qid))
      .map((prompt) => ({ prompt, pass: 'rejudge', want: itemsNow.get(prompt.qid), seed: `${prompt.qid}:rejudge` }))
      .sort((a, b) => (sha256(a.seed) < sha256(b.seed) ? -1 : 1)).slice(0, REJUDGE_PROMPTS);
    await askAll(drawn.filter(({ prompt: { qid }, want }) => want && !again.has(qid)));
  }
  console.log(JSON.stringify({ calls: done, failed, retired, model: MODEL }));
  await bindLegacy();
}

/**
 * Tie every scored row to the call behind it: a recorded one that was sent the row's message and answered by its model
 * with its scores, one call for one row. The calls go into judge-calls.jsonl, since transcripts are deleted after a day,
 * and the report checks each binding against them once more.
 */
async function bindLegacy() {
  const tornCut = closeTornTail(JUDGMENTS) + closeTornTail(JUDGE_CALLS);
  const { sample } = loadBench();
  const promptOf = new Map(sample.map((p) => [p.qid, p]));
  const textOf = judgedTextOf();
  const transcripts = llmFiles().map(readCall);
  const recorded = transcripts.filter((c) => c.message !== null);
  const beforeDoc = readBindings();
  const keptLines = readKept();
  const keptBefore = firstPerKey(keptLines);
  const selfOf = selfRecords(keptLines);
  const onDisk = new Set(recorded.map((c) => c.file));
  // A retired call binds no row again, nor does the transcript it was copied from.
  const retiredFiles = new Set(keptLines.filter((c) => c.retired).map((c) => c.file));
  const keptOnly = [...new Map(keptLines.filter((c) => !c.retired && !onDisk.has(c.file)).map((c) => [c.file, c])).values()];
  const calls = [...recorded.filter((c) => !retiredFiles.has(c.file)), ...keptOnly];
  const callsByFirst = indexCalls(calls);
  const rows = loadJudgments();
  // Rows from before they carried their own binding: a closed list, made by the first run of this.
  const legacyRows = new Set(beforeDoc?.legacyRows ?? rows.filter((j) => !j.bound).map((j) => j.key));
  const refused = new Map((beforeDoc?.refused ?? []).map((r) => [r.key, r]));
  const itemCount = new Map();
  for (const j of rows) if (j.pass === 'main' && j.items) itemCount.set(j.qid, (itemCount.get(j.qid) ?? 0) + j.items.length);
  const bindings = {};
  const evidence = [];
  const counts = {
    rows: rows.length, tornCut, outOfSample: 0, withOwnBinding: 0, kept: 0, matched: 0, retried: 0, unmatchedScored: 0, duplicateRows: 0,
    notLegacy: 0, noSelfRecord: 0, answeredByOther: 0, drifted: 0, failedRows: 0, failedWithoutCall: 0, keptUnbound: 0, keptWithoutRow: 0,
  };
  const used = new Set();
  const seen = new Set();
  for (const j of rows) {
    if (seen.has(j.key)) { counts.duplicateRows++; continue; }
    seen.add(j.key);
    const p = promptOf.get(j.qid);
    if (!p) { counts.outOfSample++; continue; }
    if (!j.scores) {
      counts.failedRows++;
      if (!failedCallHolds(j, selfOf.get(j.key), textOf, parseJsonResponse)) counts.failedWithoutCall++;
      continue;
    }
    if (j.bound) {
      counts.withOwnBinding++;
      if (!selfCallHolds(j, selfOf.get(j.key), textOf, parseJsonResponse)) { counts.noSelfRecord++; counts.unmatchedScored++; continue; }
    } else if (!legacyRows.has(j.key)) { counts.notLegacy++; counts.unmatchedScored++; continue; }
    // Refused once is refused for good: the transcript that showed it is gone after a day.
    if (refused.has(j.key)) { counts.answeredByOther++; counts.unmatchedScored++; continue; }
    const agrees = (b) => b && (!j.bound || (b.seed === j.bound.seed && b.message === j.bound.message));
    const old = beforeDoc?.rows?.[j.key];
    const oldCall = keptBefore.get(j.key);
    if (agrees(old) && !used.has(old.call?.file) && keptCallHolds(j, old, oldCall, textOf, parseJsonResponse)) {
      bindings[j.key] = old;
      evidence.push(JSON.stringify(oldCall));
      used.add(old.call.file);
      // Judged on other text: the binding stays, and by it --judge finds the row to retire.
      if (judgeMessageSha(p, j.items, old.seed, textOf) !== old.message) { counts.drifted++; continue; }
      if (old.call.retried) counts.retried++;
      counts.kept++;
      continue;
    }
    const found = legacyBinding(j, p, textOf, callsByFirst, itemCount.get(j.qid) ?? 0, parseJsonResponse, used);
    if (!agrees(found)) { counts.unmatchedScored++; continue; }
    // What --judge kept names the model it asked. A transcript of the same call with another one shows that the SDK let that one answer.
    if (found.call.file.startsWith('self/') && recorded.some((c) => c.message === found.call.message && c.reply === found.call.reply && c.model !== j.model && answeredBefore(c.at, j.at))) {
      counts.answeredByOther++;
      counts.unmatchedScored++;
      refused.set(j.key, { key: j.key, qid: j.qid });
      continue;
    }
    const { file, message, reply, model } = found.call;
    const retried = isRetryMessage(message);
    used.add(file);
    if (retried) counts.retried++;
    bindings[j.key] = { seed: found.seed, message: found.message, via: 'transcript', call: { file, messageSha: sha256(message), replySha: sha256(reply), model, retried } };
    evidence.push(JSON.stringify({ key: j.key, file, message, reply, model }));
    counts.matched++;
  }
  // No kept call is ever dropped. Those that are bound come first: a reader takes the first one of a key.
  const written = new Set(evidence);
  const rowKeys = new Set(rows.map((j) => j.key));
  for (const c of keptLines) {
    const line = JSON.stringify(c);
    if (written.has(line)) continue;
    written.add(line);
    evidence.push(line);
    counts.keptUnbound++;
    if (!rowKeys.has(c.key) && !c.retired) counts.keptWithoutRow++;
  }
  counts.retiredLost = retiredLost(beforeDoc?.retired ?? [], keptLines);
  const retired = mergeRetired(beforeDoc?.retired ?? [], retiredEntries(keptLines));
  write(JUDGE_CALLS, bodyOf(evidence));
  write(BINDINGS, JSON.stringify({
    version: 6, generatedAt: new Date().toISOString(), legacyRows: [...legacyRows].filter((k) => rowKeys.has(k)), retired, retiredRows: beforeDoc?.retiredRows ?? [], refused: [...refused.values()],
    generator: { ...gitState(REPO), judge: fileSha(fileURLToPath(import.meta.url)), lib: fileSha(path.join(REPO, 'bench/inject-bench-lib.mjs')) },
    transcripts: { calls: recorded.length, keptOnly: keptOnly.length, unreadableLines: transcripts.reduce((t, c) => t + c.unreadable, 0) },
    counts, evidence: { file: path.basename(JUDGE_CALLS), sha256: fileSha(JUDGE_CALLS) }, rows: bindings,
  }, null, 1) + '\n');
  console.log(JSON.stringify({ transcripts: recorded.length, keptOnly: keptOnly.length, ...counts }));
  if (['unmatchedScored', 'drifted', 'failedWithoutCall', 'keptWithoutRow', 'duplicateRows', 'retiredLost'].some((what) => counts[what])) process.exit(1);
}

// ------------------------------------------------------------------ report

/** Every scored row, tied to the call that made it; the numbers of what is not, which stop the report. */
function bindingOf(sample, shownIds, allJudgments, judgments) {
  const promptOf = new Map(sample.map((p) => [p.qid, p]));
  const textOf = judgedTextOf();
  const bindingsDoc = readBindings();
  const keptLines = readKept();
  const keptCalls = firstPerKey(keptLines);
  const selfOf = selfRecords(keptLines);
  const rowKeys = new Set(allJudgments.map((j) => j.key));
  const legacy = bindingsDoc?.rows ?? {};
  const legacyRows = new Set(bindingsDoc?.legacyRows ?? []);
  const refused = new Set((bindingsDoc?.refused ?? []).map((r) => r.key));
  const lineCount = new Map();
  for (const j of allJudgments) lineCount.set(j.key, (lineCount.get(j.key) ?? 0) + 1);
  // No fact of a prompt is judged twice in its main rows, or somebody could choose which one is read.
  const judgedOnce = new Set();
  let overlapItems = 0;
  for (const j of judgments.filter((x) => x.pass === 'main' && x.scores && Array.isArray(x.items))) {
    for (const k of j.items.map((it) => `${j.qid}|${it.factId}`)) {
      if (judgedOnce.has(k)) overlapItems++;
      judgedOnce.add(k);
    }
  }
  const rebuilt = (j, seed) => judgeMessageSha(promptOf.get(j.qid), j.items ?? [], seed, textOf);
  const binding = {
    inline: 0, transcript: 0, unbound: 0, drifted: 0, noReply: 0, noCall: 0, badItems: 0, callReused: 0, retried: 0,
    transcriptChecked: 0, transcriptGone: 0, transcriptMismatch: 0, staleLines: 0, staleRows: 0,
    malformedRows: judgments.filter((j) => !j.scores === !j.failed).length,
    failedUnbound: judgments.filter((j) => j.failed && !failedCallHolds(j, selfOf.get(j.key), textOf, parseJsonResponse)).length,
    keptWithoutRow: keptLines.filter((c) => !rowKeys.has(c.key) && !c.retired).length,
    retiredCalls: keptLines.filter((c) => c.retired).length,
    retiredLost: retiredLost(bindingsDoc?.retired ?? [], keptLines),
    duplicateRows: [...lineCount.values()].reduce((t, n) => t + n - 1, 0),
    overlapItems, noSelfRecord: 0, notLegacy: 0, answeredByOther: 0, legacyListed: legacyRows.size,
    selfRecorded: 0, recordedJudgeCalls: 0, smokeCalls: 0, callsWithoutRow: 0,
    evidenceDrift: Object.keys(legacy).length > 0 && (!fs.existsSync(JUDGE_CALLS) || bindingsDoc?.evidence?.sha256 !== fileSha(JUDGE_CALLS)),
  };
  const onDisk = new Set(llmFiles());
  const usedCalls = new Set();
  for (const j of judgments.filter((x) => x.scores)) {
    // A control that is a line now would be read as one. A line nobody is shown now was judged for an earlier replay: it is only counted.
    const ids = new Set(j.items.map((it) => it.factId));
    const shown = shownIds(j.qid);
    if (Object.keys(j.scores).some((k) => !ids.has(k)) || j.items.some((it) => !(it.factId in j.scores) || (it.kind !== 'line' && shown.has(it.factId)))) { binding.badItems++; continue; }
    const stale = j.items.filter((it) => it.kind === 'line' && !shown.has(it.factId)).length;
    binding.staleLines += stale;
    if (stale) binding.staleRows++;
    if (refused.has(j.key)) { binding.answeredByOther++; continue; }
    if (j.bound) {
      if (rebuilt(j, j.bound.seed) !== j.bound.message) { binding.drifted++; continue; }
      if (typeof j.reply !== 'string' || !replyGivesRowScores(j, j.bound.seed, j.reply, textOf, parseJsonResponse)) { binding.noReply++; continue; }
    } else if (!legacyRows.has(j.key)) { binding.notLegacy++; continue; }
    const b = legacy[j.key];
    if (!b) { binding.unbound++; continue; }
    if ((j.bound && (b.seed !== j.bound.seed || b.message !== j.bound.message)) || rebuilt(j, b.seed) !== b.message) { binding.drifted++; continue; }
    if (!keptCallHolds(j, b, keptCalls.get(j.key), textOf, parseJsonResponse)) { binding.noCall++; continue; }
    if (usedCalls.has(b.call.file)) { binding.callReused++; continue; }
    usedCalls.add(b.call.file);
    if (j.bound && !selfCallHolds(j, selfOf.get(j.key), textOf, parseJsonResponse)) { binding.noSelfRecord++; continue; }
    if (b.call.retried) binding.retried++;
    if (onDisk.has(b.call.file)) {
      const o = readCall(b.call.file);
      if (o.message !== null && sha256(o.message) === b.call.messageSha && sha256(o.reply) === b.call.replySha && o.model === b.call.model) binding.transcriptChecked++;
      else binding.transcriptMismatch++;
    } else if (b.call.file.startsWith('self/')) binding.selfRecorded++;   // a call that has no transcript: the API key path
    else binding.transcriptGone++;
    binding[j.bound ? 'inline' : 'transcript']++;
  }
  // To be read, and no reason to stop: calls on disk that no row knows, of the smoke test, of another folder, or cut off before their row.
  const rowMessages = new Set(allJudgments.map((j) => j.bound?.message ?? legacy[j.key]?.message));
  const smokeMessage = sha256(judgeMessage(SMOKE_PROMPT, SMOKE_LABELED));
  for (const { message } of [...onDisk].map(readCall).filter((c) => c.message?.startsWith(JUDGE_SYSTEM))) {
    binding.recordedJudgeCalls++;
    if (firstAttemptSha(message) === smokeMessage) binding.smokeCalls++;
    else if (!rowMessages.has(firstAttemptSha(message))) binding.callsWithoutRow++;
  }
  binding.transcriptsFolder = fs.existsSync(getProjectsDir());
  if (BINDING_STOPS.some((k) => binding[k])) fail(`judgment rows not bound to what the judge received: ${binding.unbound} without a binding, ${binding.drifted} whose message no longer matches (fact text, prompt or judge text changed), ${binding.noReply} judged rows without the reply that gives their scores, ${binding.noCall} whose kept judge call is missing or does not give the row's scores, ${binding.badItems} whose score keys are not their items or whose controls are lines shown now, ${binding.callReused} binding a call another row binds, ${binding.transcriptMismatch} whose transcript differs from the kept call, ${binding.keptWithoutRow} kept calls of rows no longer in judgments.jsonl (a row edited or removed), ${binding.malformedRows} rows neither scored nor failed, ${binding.failedUnbound} failed rows without the failed call kept for them, ${binding.duplicateRows} duplicated rows, ${binding.overlapItems} facts judged twice in one prompt's main rows, ${binding.noSelfRecord} rows the judge wrote without the call kept right after them, ${binding.notLegacy} rows without their own binding that the first --bind-legacy did not list, ${binding.retiredLost} retired calls the bindings recorded that are gone from judge-calls.jsonl, ${binding.answeredByOther} rows another model answered${binding.evidenceDrift ? ', and judge-calls.jsonl is not the file the bindings name' : ''} — run --judge (it retires rows judged on other text, with a control shown now or answered by another model, and asks their prompts again; --retire-stale only retires) or --bind-legacy; a row whose call was never kept (an interrupted --judge) is redone by removing it from judgments.jsonl and running --judge`);
  // V6: another model's answer is no answer of the judge, whether its row was retired and asked again or not.
  const inSample = new Set(promptOf.keys());
  const refusedOf = (bindingsDoc?.refused ?? []).filter((r) => inSample.has(r.qid));
  const failures = judgments.filter((j) => j.failed).length + refusedOf.length;
  return { binding, failures, calls: judgments.length + refusedOf.filter((r) => !rowKeys.has(r.key)).length };
}

/** The lines and lists of the replay belong together and to this sample, snapshot and code. Returns what they were made with. */
function replayInputs(sample, meta, lines) {
  const lineSha = Object.fromEntries(VARIANTS.map((v) => [v, fileSha(path.join(OUT, `lines-${v}.jsonl`))]));
  const unbound = VARIANTS.filter((v) => meta.hashes?.[v] !== lineSha[v]);
  if (unbound.length) fail(`replay-meta.json hashes do not match the lines files for ${unbound.join(', ')} — re-run --replay (all variants, no suffix)`);
  if (!Array.isArray(meta.affectedRegistered) || !Array.isArray(meta.affectedAsOf)) fail('replay-meta.json has no affectedRegistered / affectedAsOf — re-run --replay');
  const inputs = inputDigests(OUT);
  const drifted = differing(meta.inputs, inputs);
  if (drifted.length) fail(`replay-meta.json was made from another ${drifted.join(' and ')} — re-run --replay`);
  const gaps = VARIANTS.map((v) => [v, sample.filter(({ qid }) => !lines[v].has(qid)).length]).filter(([, missing]) => missing > 0);
  if (gaps.length) fail(`lines files miss sampled prompts (${gaps.map(([v, missing]) => `${v} ${missing}`).join(', ')}) — re-run --replay`);
  // The report makes no lines, so the Node it runs on does not matter.
  const files = meta.code?.files ?? {};
  const codeChanged = differing({ ...files, node: 0 }, { ...codeDigest(REPO, EMBEDDING_MODEL), node: 0 });
  if (codeChanged.length) fail(`code changed since --replay (${codeChanged.slice(0, 5).join(', ')}${codeChanged.length > 5 ? ', …' : ''}) — re-run --replay and --check-determinism`);
  const missingRoots = new Set(sample.map((p) => p.project).filter((project) => !Array.isArray(meta.roots?.[project])));
  if (missingRoots.size) fail(`replay-meta.json has no family roots for ${missingRoots.size} cwd(s) — re-run --replay`);
  const names = Object.keys(files);
  const number = (is) => names.filter(is).length;
  return {
    lineSha, inputs: {
      ...inputs, judgments: fileSha(JUDGMENTS), bindings: fs.existsSync(BINDINGS) ? fileSha(BINDINGS) : null, judgeCalls: fs.existsSync(JUDGE_CALLS) ? fileSha(JUDGE_CALLS) : null,
      code: {
        replay: { git: meta.code.git, dirty: meta.code.dirty },
        bound: {
          modules: number((k) => /^(?!node_modules\/)[^:]*\.m?js$/.test(k)), packages: number((k) => k.startsWith('package:')), native: number((k) => k.startsWith('native:')),
          modelFiles: number((k) => k.startsWith('node_modules/@xenova/transformers/')), model: files['embedding-model'], node: files.node,
        },
        report: gitState(REPO),
      },
    },
  };
}

/** V1, V2: how often a control was judged 2. V3: how often a second judgment was the same; and, to be read, that of lines alone and of the 2s. */
function reliability(judgments, score, kinds) {
  const controls = { control_same: [0, 0], control_other: [0, 0] };
  for (const [key, kind] of kinds) {
    if (!(kind in controls)) continue;
    controls[kind][1]++;
    if (score(...key.split('|')) === 2) controls[kind][0]++;
  }
  const again = judgments.filter((j) => j.pass === 'rejudge' && j.scores);
  const pairs = again.flatMap((j) => Object.entries(j.scores).map(([id, second]) => ({ first: score(j.qid, id), second, isLine: kinds.get(`${j.qid}|${id}`) === 'line' })))
    .filter(({ first }) => first !== undefined);
  const ofLines = pairs.filter((p) => p.isLine);
  const same = (list) => list.filter((p) => p.first === p.second).length;
  const number = (is) => ofLines.filter(is).length;
  return {
    controls: { same: controls.control_same, other: controls.control_other },
    agreement: {
      agree: same(pairs), pairs: pairs.length, prompts: new Set(again.map((j) => j.qid)).size, lines: [same(ofLines), ofLines.length],
      j2: { main: number((p) => p.first === 2), rejudge: number((p) => p.second === 2), both: number((p) => p.first === 2 && p.second === 2) },
    },
  };
}

async function report() {
  const { sample, meta, lines, shownIds } = loadBench();
  const allJudgments = loadJudgments();
  const inSample = new Set(sample.map((p) => p.qid));
  const judgments = allJudgments.filter((j) => inSample.has(j.qid));
  const models = [...new Set(judgments.map((j) => j.model))];
  if (models.length !== 1) fail(`judgments.jsonl holds ${models.length} judge models (${models.join(', ')}) — one model per report`);
  const { binding, calls, failures } = bindingOf(sample, shownIds, allJudgments, judgments);
  const mainRows = judgments.filter((j) => j.pass === 'main' && j.scores);
  const scores = new Map(mainRows.flatMap((j) => Object.entries(j.scores).map(([id, s]) => [`${j.qid}|${id}`, s])));
  const kinds = new Map(mainRows.flatMap((j) => j.items.map((it) => [`${j.qid}|${it.factId}`, it.kind])));
  const score = (qid, id) => scores.get(`${qid}|${id}`);
  const { controls, agreement } = reliability(judgments, score, kinds);
  const withControls = new Set([...kinds].filter(([, kind]) => kind !== 'line').map(([key]) => key.split('|')[0]));
  const judge = {
    calls, failures, tornTail: allJudgments.torn, outsideSample: allJudgments.length - judgments.length, controls, agreement, binding,
    // Rows that asked only for lines a prompt lacked, and prompts whose controls nobody judged.
    fillRows: mainRows.filter((j) => j.items.every((it) => it.kind === 'line')).length,
    promptsWithoutControls: new Set(mainRows.filter((j) => !withControls.has(j.qid)).map((j) => j.qid)).size,
  };
  const { lineSha, inputs } = replayInputs(sample, meta, lines);
  const determinism = path.join(OUT, 'determinism.json');
  const deterministic = determinismBound(fs.existsSync(determinism) ? readJson('determinism.json') : null, lineSha);

  const qidsOf = (split) => sample.filter((p) => p.split === split).map((p) => p.qid);
  const bySplit = { train: qidsOf('train'), heldout: qidsOf('heldout') };
  bySplit.all = [...bySplit.train, ...bySplit.heldout];
  const perVariant = Object.fromEntries(VARIANTS.map((v) => [v, perPromptCounts(bySplit.all, lines[v], score)]));
  const unjudged = new Set(VARIANTS.flatMap((v) => perVariant[v].unjudged));
  // A prompt that is left out would make the sets the rules decide on smaller, and nobody would see it.
  if (unjudged.size) fail(`${unjudged.size} prompt(s) have shown lines without a judgment — run --judge first`);
  const count = (v, qid) => perVariant[v].counts.get(qid);
  const delta = (qids, v, stat, seed) => bootstrapDelta(qids.map((q) => ({ base: count('v0', q), alt: count(v, q) })), stat, { seed });
  const stats = Object.fromEntries(Object.entries(bySplit).map(([split, qids]) => [split, Object.fromEntries(VARIANTS.map((v) => [v, {
    agg: aggregate(qids.map((q) => count(v, q))),
    lostJ2Rel: lostJ2Rel(qids, lines.v0, lines[v], score),
    relJ0Delta: delta(qids, v, meanDelta('relJ0'), `relJ0:${split}:${v}`),
    j2Delta: delta(qids, v, meanDelta('j2'), `j2:${split}:${v}`),
    precisionJ2Delta: delta(qids, v, ratioDelta('j2', 'lines'), `pj2:${split}:${v}`),
  }]))]));

  // C2 is decided on the prompts that were registered: their folder has facts in the wider scope that are active now. Those
  // that could see one then are told beside it and decide nothing (Deviations 2 of the plan).
  const c2For = (qids) => ({
    affected: qids.length, j2Delta: delta(qids, 'family', meanDelta('j2'), 'c2:j2'), precisionJ2Delta: delta(qids, 'family', ratioDelta('j2', 'lines'), 'c2:pj2'),
  });
  const affected = meta.affectedRegistered;
  const asOf = c2For(meta.affectedAsOf);
  const projectOf = new Map(sample.map((p) => [p.qid, p.project]));
  const rootsOf = (q) => meta.roots[projectOf.get(q)];   // as they were at the replay
  const repoOfQ = (q) => repoOf(rootsOf(q), projectOf.get(q));
  const differs = new Set(blockDiffers(affected, lines.family, lines.v0));
  const gainOf = (qids) => qids.reduce((t, q) => t + count('family', q).j2 - count('v0', q).j2, 0);
  /** The affected prompts by what `keyOf` says of them, with how many show other lines and the good lines they gained. */
  const grouped = (keyOf) => {
    const groups = new Map();
    for (const q of affected) groups.set(keyOf(q), [...(groups.get(keyOf(q)) ?? []), q]);
    return [...groups].map(([key, qids]) => ({ key, qids, told: { prompts: qids.length, differs: qids.filter((q) => differs.has(q)).length, gain: gainOf(qids) } }));
  };
  const repos = grouped(repoOfQ).sort((a, b) => b.told.gain - a.told.gain || b.told.prompts - a.told.prompts);
  const rest = affected.filter((q) => repoOfQ(q) !== repos[0]?.key);
  const c2stats = {
    ...c2For(affected),
    asOf: { ...asOf, decision: decideC2(asOf).decision },
    byPlacement: Object.fromEntries(grouped((q) => placementOf(rootsOf(q))).map(({ key, told }) => [key, told])),
    blockDiffers: { prompts: differs.size, cwds: new Set([...differs].map((q) => projectOf.get(q))).size, repos: new Set([...differs].map(repoOfQ)).size },
    byRepo: {
      repos: repos.length, totalGain: gainOf(affected), gainByRepo: repos.map((r) => r.told.gain),
      largest: repos[0] && { ...repos[0].told, cwdRoots: new Set(repos[0].qids.map((q) => rootsOf(q)[0] ?? projectOf.get(q))).size },
      // Without the repository that gains most, when enough prompts are left to say anything.
      withoutLargest: rest.length >= THRESHOLDS.C2_min_affected
        ? { measurable: true, ...delta(rest, 'family', meanDelta('j2'), 'c2:j2:loo') } : { measurable: false, n: rest.length, gain: gainOf(rest) },
    },
  };
  const { hard } = meta;
  const hardLines = Object.fromEntries(VARIANTS.map((v) => [v, Object.fromEntries(['j2', 'j1', 'j0'].map((k) => [k, hard.reduce((t, q) => t + count(v, q)[k], 0)]))]));
  const added = bySplit.all.flatMap((q) => (lines.kw.get(q) ?? []).filter((l) => l.origin === 'kw').map(({ id }) => ({ id, isGood: score(q, id) === 2 })));
  const good = added.filter((l) => l.isGood).length;
  const db = new Database(SNAPSHOT, { readonly: true });
  const sentence = db.prepare('SELECT fact FROM facts WHERE id = ?').pluck();
  const c4 = {
    kwLines: added.length, kwJ2: good, kwPrecisionJ2: added.length ? good / added.length : null, j2Delta: stats.all.kw.j2Delta,
    bypassSelected: added.filter(({ id }) => isBypassFact(sentence.get(id) ?? '')).length, bypassSkipped: meta.kw.bypassSkipped,
  };
  db.close();

  const share = ([n, of]) => (of ? n / of : null);
  const v = validity({
    controlSameJ2Rate: share(controls.same), controlOtherJ2Rate: share(controls.other),
    agreement: share([agreement.agree, agreement.pairs]), agreementPairs: agreement.pairs, rejudgePrompts: agreement.prompts,
    deterministic, heldoutPrompts: bySplit.heldout.length, hardPrompts: hard.length, judgeCalls: calls, judgeFailures: failures,
  });
  const c3 = decideC3(stats);
  const c2 = decideC2(c2stats);
  const decisions = decide(v.valid, c3, c2);
  const result = {
    generatedAt: new Date().toISOString(), model: models[0],
    sample: { distinct: sample.length, train: bySplit.train.length, heldout: bySplit.heldout.length, unjudged: 0, hard: hard.length, affected: affected.length },
    judge, lineSha, inputs, validity: v, stats, c2: c2stats, c4, hardGain: Object.fromEntries(VARIANTS.map((name) => [name, hardLines[name].j2])), hardLines, decisions,
  };
  const body = `${JSON.stringify(result, null, 1)}\n`;
  fs.writeFileSync(path.join(OUT, 'report.json'), body);
  console.log(JSON.stringify({ verdict: decisions.verdict, validity: Object.fromEntries(Object.entries(v.gates).map(([k, g]) => [k, g.pass])), C3: c3.decision, C2: c2.decision, production: decisions.production }));
  if (values['--doc']) writeDoc(path.resolve(REPO, values['--doc']), result, sha256(body));
}

const fmt = (x, d = 3) => (x === null || x === undefined ? '—' : typeof x === 'number' ? x.toFixed(d) : typeof x === 'object' ? JSON.stringify(x) : String(x));
const ci = (c) => (c.point === null ? '—' : `${fmt(c.point)} [${fmt(c.lo)}, ${fmt(c.hi)}]`);
/** In the order the document lists them. */
const PLACEMENT_LABELS = { 'repo-folder': '저장소 폴더(본체·하위 폴더)', 'worktree-inside': '저장소 안 worktree', 'worktree-outside': '저장소 밖 worktree', 'no-family': '가족 없음' };

/** The document for the repository: numbers only. */
function writeDoc(file, r, reportSha) {
  const rows = (split) => VARIANTS.map((vn) => {
    const { agg: a, j2Delta, lostJ2Rel: lost } = r.stats[split][vn];
    return `| ${vn} | ${a.prompts} | ${fmt(a.lines_per_prompt, 2)} | ${fmt(a.precision_ge1)} | ${fmt(a.precision_j2)} | ${fmt(a.j2_per_prompt)} | ${a.rel} | ${fmt(a.rel_precision_ge1)} | ${fmt(a.rel_j0_per_prompt)} | ${vn === 'v0' ? '— | —' : `${ci(j2Delta)} | ${lost}`} |`;
  });
  const gateRow = (k, label) => {
    const { value, threshold, pass } = r.validity.gates[k];
    return `| ${k} | ${label} | ${fmt(value)} | ${threshold} | ${pass ? '통과' : '미달'} |`;
  };
  const d = r.decisions;
  const c3 = d.C3;
  const c3trace = (c3.train ?? []).map((t) => `| ${t.variant} | ${t.margin} | ${fmt(t.gain)} | ${t.lost} | ${t.lostOk ? '예' : '아니오'} |`);
  const placements = Object.keys(PLACEMENT_LABELS).filter((k) => r.c2.byPlacement[k]).map((k) => {
    const { prompts, differs, gain } = r.c2.byPlacement[k];
    return `${PLACEMENT_LABELS[k]} ${prompts}·${differs}·${gain >= 0 ? '+' : ''}${gain}`;
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    '# 주입 재생 판정 결과 — 2026-10-19',
    `\n계획: \`docs/plans/2026-10-19-memorilla-applicability.md\` · 생성: \`node bench/inject-judge.mjs --report --doc …\` (${r.generatedAt}) · 판정 모델 \`${r.model}\``,
    '\n이 문서에는 집계 수치만 싣는다. 프롬프트·사실 원문은 `.bench-out/` 밖으로 나가지 않는다(`--leak-check` 로 확인).',
    `\n**결론: ${d.verdict === 'valid' ? '유효' : '무효 — 모든 후보는 현행 유지'}** · C3 관계 게이트 \`${c3.decision}\` · C2 가족 scope \`${d.C2.decision}\` · 운영 값 \`${JSON.stringify(d.production)}\``,
    '\n## 표본',
    `\n서로 다른 프롬프트 ${r.sample.distinct}개(train ${r.sample.train} · held-out ${r.sample.heldout}). 판정이 없어 빠진 프롬프트(판정 실패·미판정) ${r.sample.unjudged}개. 하드 부분집합(v0 가 0줄) ${r.sample.hard}개. 가족 scope 영향 프롬프트 ${r.sample.affected}개.`,
    '표본은 운영 로그와 대화 색인이 맞는 프롬프트만 쓴다(같은 cwd·같은 길이·±180초, 현행 게이트 통과, 합성 턴 제외, 같은 질의 하나로 접음). 색인되지 않는 자동화 세션은 빠진다.',
    '\n## 유효성 (V1~V6, 사전 등록)',
    '\n| 기준 | 내용 | 값 | 기준값 | 결과 |',
    '|---|---|---|---|---|',
    gateRow('V1', '같은 scope 무작위 대조군의 판정 2 비율'),
    gateRow('V2', '다른 프로젝트 무작위 대조군의 판정 2 비율'),
    gateRow('V3', '다른 순서 재채점 일치율'),
    gateRow('V4', '재생 결정론'),
    gateRow('V5', 'held-out·하드 부분집합 크기'),
    gateRow('V6', '판정 실패율'),
    `\n판정 호출 ${r.judge.calls}회, 실패 ${r.judge.failures}회, 끊긴 마지막 줄 ${r.judge.tornTail}개, 표본 밖 판정 행 ${r.judge.outsideSample}개(집계 제외). 대조군 판정 2: 같은 scope ${r.judge.controls.same[0]}/${r.judge.controls.same[1]}, 다른 프로젝트 ${r.judge.controls.other[0]}/${r.judge.controls.other[1]}. 재채점 일치 ${r.judge.agreement.agree}/${r.judge.agreement.pairs}(재채점 프롬프트 ${r.judge.agreement.prompts}개).`,
    `참고(판정 규칙 밖): 대조군을 뺀 줄만의 재채점 일치 ${r.judge.agreement.lines[0]}/${r.judge.agreement.lines[1]}. 판정 2 의 재현성은 처음 판정 ${r.judge.agreement.j2.main}개·재채점 ${r.judge.agreement.j2.rejudge}개·양쪽 ${r.judge.agreement.j2.both}개(양성 일치 ${fmt(r.judge.agreement.j2.main + r.judge.agreement.j2.rejudge ? (2 * r.judge.agreement.j2.both) / (r.judge.agreement.j2.main + r.judge.agreement.j2.rejudge) : null)}). 부트스트랩 구간은 판정 잡음을 담지 않는다.`,
    `V4 는 두 번의 재생이 이 보고가 읽은 줄 파일과 바이트 단위로 같아야 통과한다(줄 파일 sha256 앞 12자: ${VARIANTS.map((vn) => `${vn} ${r.lineSha[vn].slice(0, 12)}`).join(' · ')}).`,
    `결속: 이 보고는 재생이 시작할 때 기록한(끝날 때 다시 재어 같았던) 표본·스냅샷(WAL 포함) 해시와, 재생이 불러온 모듈 ${r.inputs.code.bound.modules}개·패키지 ${r.inputs.code.bound.packages}개(하위 의존 포함, 버전)·네이티브 바이너리 ${r.inputs.code.bound.native}개·임베딩 모델(\`${r.inputs.code.bound.model}\`) 파일 ${r.inputs.code.bound.modelFiles}개의 해시를 지금 다시 계산해 같을 때만 낸다(표본 ${r.inputs.sample.slice(0, 12)} · 스냅샷 ${r.inputs.snapshot.slice(0, 12)}). 재생의 Node 버전(\`${r.inputs.code.bound.node ?? '기록 없음'}\`)은 기록만 한다(보고는 줄을 만들지 않아 비교하지 않는다). 표시된 줄은 모두 판정돼 있어야 하고, 판정 행은 판정기가 받은 메시지(판정 지시문·프롬프트·사실 문장)를 지금 스냅샷으로 다시 만든 것과 바이트가 같아야 한다 — 판정 행 ${r.judge.binding.inline + r.judge.binding.transcript}개 모두 판정 호출 기록의 호출 하나와 결속된다: 판정 때 시드·메시지·받은 답을 기록한 행 ${r.judge.binding.inline}개(그 기록이 결속과 같고 답의 점수가 행 점수여야 한다)와 기록 없이 호출 기록에서 찾은 행 ${r.judge.binding.transcript}개. 결속한 호출(메시지·답)은 \`judge-calls.jsonl\` 에 보존하고, 보고가 그 파일이 결속 파일이 가리키는 해시인지와 답의 점수·모델이 행과 같은지 다시 보며, 원래 대화 기록이 남아 있으면 그것과도 대조한다(대조 ${r.judge.binding.transcriptChecked}개·원본 없음 ${r.judge.binding.transcriptGone}개). \`--judge\` 는 행마다 그 호출(성공·실패, 어느 경로든)을 행 키와 함께 보존 호출 파일에 바로 남긴다 — 대화 기록이 없는 호출(API 키 경로)은 그 기록으로 결속된다(${r.judge.binding.selfRecorded}개). 판정 파일은 덧붙이기만 하므로, 보존 호출이 가리키는 행이 판정 파일에 없으면(행을 고치거나 지움 — 실패 행 포함) 보고가 멈춘다. 같은 줄이 두 번 있거나, 한 프롬프트의 점수 main 행끼리 같은 사실을 두 번 판정했거나, 판정 때 쓴 행에 그 행 직후 남긴 호출이 없거나(행 사본), 자기 결속이 없는 옛 행이 첫 \`--bind-legacy\` 가 적은 목록(${r.judge.binding.legacyListed}개)에 없어도 멈춘다. 다시 만든 스냅샷과 어긋난 점수 행(대조군이 지금 표시된 줄인 행, 다른 모델이 답해 거부된 행 포함)은 \`--judge\`(또는 \`--retire-stale\`)가 은퇴시키고 다시 묻는다 — main 행이면 그 프롬프트의 점수 행 전부(보충 행·재채점 포함)를 함께 은퇴시켜 대조군까지 처음부터 다시 묻고(재채점 행은 혼자), 은퇴의 계기는 자기 호출과 결속이 맞는 행뿐이라 판정 파일에 손으로 쓴 행은 아무것도 은퇴시키지 못한다(그 행 자체는 보고를 멈추게 하고, 은퇴한 행의 사본이거나 은퇴하는 프롬프트 안의 행이면 그 은퇴와 함께 빠진다 — 결과는 바뀌지 않는다). 은퇴한 보존 호출과 그것을 옮겨 온 대화 기록은 다시 묻는 행의 결속 후보가 되지 않는다(거부된 행의 대체 모델 대화 기록은 모델이 달라 처음부터 후보가 아니다). \`--bind-legacy\` 는 어긋난 결속을 지우지 않고 남겨 은퇴가 그 행을 찾게 한다. 은퇴한 행의 보존 호출 ${r.judge.binding.retiredCalls}개는 표시만 하고 남기며, 결속 파일이 표시를 달기 전에 그 줄을 먼저 기록해 보존 호출 파일에서 지우면 멈춘다(실패 행은 은퇴하지 않는다). 판정 실패율(V6)이 세는 행은 모두 점수 또는 실패 하나이고, 실패 행은 그 행 키로 남은 실패 호출(답이 유효하지 않음)이 있어야 한다. 참고로 대화 기록(24시간 보관 — \`MEMORY_BANK_LLM_TRANSCRIPT_TTL_HOURS\`)에 남은 판정 호출 ${r.judge.binding.recordedJudgeCalls}개 중 스모크 ${r.judge.binding.smokeCalls}개, 어떤 행의 메시지에도 없는 호출 ${r.judge.binding.callsWithoutRow}개(다른 \`--out\` 폴더의 판정이나 행을 쓰기 전에 끊긴 호출일 수 있다 — 멈추지 않는다)${r.judge.binding.transcriptsFolder ? '' : '(대화 기록 폴더가 없어 세지 못함)'}. 한 호출은 한 행만 결속하고, 행의 항목은 점수 키와 같아야 하며 대조군으로 적힌 항목은 지금 표시된 줄이 아니어야 한다. 지금 어느 변형도 표시하지 않는 줄 항목 ${r.judge.binding.staleLines}개(${r.judge.binding.staleRows}행)는 이전 재생이 표시해 판정된 캐시다 — 줄 점수로 읽지 않고, 재채점 일치(V3)에는 두 번 판정된 쌍으로 들어간다. 재생 코드 \`${r.inputs.code.replay?.git ? r.inputs.code.replay.git.slice(0, 7) : '확인 불가'}\`${r.inputs.code.replay?.dirty === true ? '(src·bench·dist 에 커밋 안 된 변경 있음)' : r.inputs.code.replay?.dirty === false ? '(src·bench·dist 깨끗함)' : ''}. 기록만 하는 값: 판정 파일 ${r.inputs.judgments.slice(0, 12)}, 보고를 낸 코드 \`${r.inputs.code.report.git ? r.inputs.code.report.git.slice(0, 7) : '확인 불가'}\`.`,
    `보충 판정 행(대조군 없이 빠진 줄만 다시 부른 main 행) ${r.judge.fillRows}개 — 다른 main 행과 같이 읽는다. 대조군이 하나도 판정되지 않은 프롬프트 ${r.judge.promptsWithoutControls}개. 답이 형식에 어긋나 다시 물어 점수를 얻은 판정 행 ${r.judge.binding.retried}개(결속은 첫 메시지 — 다시 묻기는 형식 지적 한 줄만 덧붙인다. 호출이 예외로 실패해 같은 메시지를 다시 보낸 경우는 세지 않는다).`,
    ...['train', 'heldout', 'all'].flatMap((split) => [
      `\n## 변형별 지표 — ${split}`,
      '\n| 변형 | 프롬프트 | 줄/프롬프트 | 정밀도(≥1) | 정밀도(=2) | 판정2/프롬프트 | 관계 줄 | 관계 정밀도(≥1) | 관계 판정0/프롬프트 | Δ판정2/프롬프트 [95% CI] | 잃은 판정2 관계 줄 |',
      '|---|---|---|---|---|---|---|---|---|---|---|',
      ...rows(split),
    ]),
    '\n## C3 관계 이웃 게이트',
    '\ntrain 선택 규칙: 관계 줄 정밀도(≥1)가 v0 대비 +10pp 이상이고 잃은 판정 2 관계 줄이 v0 의 10% 이하인 가장 작은 margin.',
    '\n| 변형 | margin | 관계 정밀도 이득 | 잃은 판정2 관계 줄 | 손실 조건 |',
    '|---|---|---|---|---|',
    ...c3trace,
    `\n결정: \`${c3.decision}\` — ${c3.reason ?? ''}`,
    c3.heldout ? `held-out(${c3.heldout.variant}): 관계 판정0/프롬프트 Δ ${ci(c3.heldout.relJ0Delta)}, 잃은 판정2 관계 줄 ${c3.heldout.lost}/${c3.heldout.baseRelJ2}` : '',
    '\n## C2 저장소 가족 scope',
    `\n영향 프롬프트 ${r.c2.affected}개(두 분할 합침 — 사전 등록 문장 "넓어진 경로에 사실이 있는 cwd 의 프롬프트"의 cwd 단위 해석. 원문에 시점이 없어 사실은 지금 활성인 것으로 센다). 판정2/프롬프트 Δ ${ci(r.c2.j2Delta)} · 정밀도(=2) Δ ${ci(r.c2.precisionJ2Delta)}.`,
    `사후 해석(판정 규칙 밖 — 계획 Deviations 2, 결정에 쓰지 않음): 그 프롬프트 시점에 보이는 사실로 세면 영향 ${r.c2.asOf.affected}개, 판정2/프롬프트 Δ ${ci(r.c2.asOf.j2Delta)} · 정밀도(=2) Δ ${ci(r.c2.asOf.precisionJ2Delta)} → 같은 규칙이면 \`${r.c2.asOf.decision}\`.`,
    `참고(판정 규칙 밖): family 블록이 v0 와 실제로 다른 프롬프트 ${r.c2.blockDiffers.prompts}개 — cwd ${r.c2.blockDiffers.cwds}곳, 저장소 ${r.c2.blockDiffers.repos}곳(연결 worktree 는 본 저장소로 셈, 루트는 재생 때 해석한 값).`,
    `프롬프트의 cwd 가 놓인 자리별(영향 프롬프트 · 블록이 달라진 프롬프트 · 그 프롬프트들이 얻은 판정 2 이득 — 이득이 된 사실이 어디서 왔는지가 아니다): ${placements.join(' / ')}.`,
    `일반화 한계: 영향 프롬프트는 저장소 ${r.c2.byRepo.repos}곳에 걸치지만, 판정 2 이득 ${r.c2.byRepo.totalGain}줄의 저장소별 몫은 [${r.c2.byRepo.gainByRepo.join(', ')}]이다. 이득이 가장 큰 저장소 하나(cwd 루트 ${r.c2.byRepo.largest?.cwdRoots ?? 0}곳 — 본체와 연결 worktree)에 영향 프롬프트 ${r.c2.byRepo.largest?.prompts ?? 0}개, 블록이 달라진 프롬프트 ${r.c2.byRepo.largest?.differs ?? 0}개, 이득 ${r.c2.byRepo.largest?.gain ?? 0}줄이 있다. ${r.c2.byRepo.withoutLargest.measurable ? `그 저장소를 뺀 프롬프트 ${r.c2.byRepo.withoutLargest.n}개의 판정2/프롬프트 Δ ${ci(r.c2.byRepo.withoutLargest)}.` : `그 저장소를 빼면 영향 프롬프트 ${r.c2.byRepo.withoutLargest.n}개(이득 ${r.c2.byRepo.withoutLargest.gain}줄)로 사전 등록 최소 ${THRESHOLDS.C2_min_affected}개에 못 미쳐 판정할 수 없다 — 다른 저장소에서의 효과는 이번 표본으로 말할 수 없다.`} 프롬프트 단위 부트스트랩이라 같은 cwd·저장소끼리의 상관은 반영하지 않는다(구간이 실제보다 좁을 수 있다).`,
    `결정: \`${d.C2.decision}\` — ${d.C2.reason ?? ''}`,
    '\n## C4 식별자 어휘 레인 (측정만, 운영 변경 없음)',
    `\n[kw] 줄 ${r.c4.kwLines}개 중 판정 2 ${r.c4.kwJ2}개(정밀도 ${fmt(r.c4.kwPrecisionJ2)}). 전체 판정2/프롬프트 Δ ${ci(r.c4.j2Delta)}. 우회 패턴 사실 선택 ${r.c4.bypassSelected}건(제외로 걸러진 것 ${r.c4.bypassSkipped}건).`,
    '\n## 하드 부분집합 (v0 가 0줄인 프롬프트에서 얻은 판정 2 줄)',
    '\n| 변형 | 판정 2 줄 | 판정 1 줄 | 판정 0 줄 |',
    '|---|---|---|---|',
    ...VARIANTS.map((vn) => `| ${vn} | ${r.hardLines[vn].j2} | ${r.hardLines[vn].j1} | ${r.hardLines[vn].j0} |`),
    '\n## 한계',
    '\n- 판정기는 LLM 이다. 사람 라벨이 아니고, 길이·언어 편향이 있을 수 있다. 대조군(V1·V2)과 재채점(V3)으로만 보정했다.',
    '- 판정 메시지 결속은 Agent SDK 경로의 바이트(판정 지시문 + 빈 줄 + 사용자 메시지)다. SDK 가 실패해 API 키 경로로 가면 같은 내용이 system 과 user 로 나뉘어 간다 — 내용은 같고 나뉜 자리만 다르다. 그 경로의 호출은 대화 기록이 없어 \`--judge\` 가 남긴 호출 기록으로만 결속된다(원본 대조 없음).',
    '- 재생은 세션 원장(이미 보여 준 사실)을 재현하지 않는다. 비활성 전환은 복원하지 못한다(지금 상태로 읽음). 프롬프트 뒤에 문장이 바뀐 사실은 숨긴다 — 통합의 재작성은 벡터를 바꾸지 않아 행에는 그때의 벡터와 나중 문장이 짝지어 있고, 판정할 문장이 그때 보인 문장이 아니기 때문이다. 대상: 통합의 EVOLUTION(개정 행의 사실), CONTRADICTION 병합(개정 행의 새 문장을 지금 가진 다른 사실 — 병합 없이 새 사실 문장을 그대로 쓴 경우까지 숨겨 보수적).',
    '- 지워진 경로(cwd·사실 경로 모두)는 어느 저장소의 가족도 아니다 — 지워진 경로가 어느 저장소에 속했는지는 지금 디스크로 알 수 없어서다(다른 저장소였을 수 있다). 그래서 지운 worktree 에서 쓴 사실은 가족으로 들어오지 않고, cwd 가 지워진 프롬프트의 가족 효과는 재지 못한다. worktree 보관 폴더(`.claude/worktrees/`·`.auto-issue-worktrees/`) 안에서는 그 저장소의 연결 worktree 만 가족이다 — 사실 경로도 cwd 도(보관 폴더가 다른 저장소의 worktree 를 담을 수 있다). 저장소 루트와 경로 사이(루트 포함)에 심링크가 있는 경로도 가족 밖이다 — 루트보다 위의 링크는 보지 않는다(scope 는 경로다). `.bare/` 에 둔 bare 저장소(`.bare/worktrees/…`)의 worktree 끼리는 묶지 않는다(각자 한 가족).',
    '- 가족 판정은 재생할 때의 디스크(폴더·`.git`)를 읽고, 보고는 그 디스크 상태를 결속하지 않는다 — 재생 뒤 worktree 를 지우거나 만들면 같은 입력으로 다시 재생한 줄이 달라질 수 있다(재생이 cwd 마다 찾은 루트는 \`replay-meta.json\` 의 roots 에 남는다).',
    '- 판정 결속은 위조를 막는 서명이 아니다. 잡는 것은 한 파일만 바뀐 경우다: 판정 파일만 고치거나 지우거나 덧붙이면(분류 바꿔 적기, 같은 줄 반복, 행 사본, 실패 행 지우기·지어내기 포함) 멈춘다. 두 파일을 맞춰 바꾸는 위조는 알아채지 못한다 — 판정 파일과 보존 호출 파일을 고친 뒤 \`--bind-legacy\` 를 돌리거나(결속 파일은 그것이 다시 쓴다), 결속 파일을 지워 다시 만들게 하는 것(옛 행 목록을 지금 행으로 다시 정하고, 은퇴·거부 기록이 사라져 거부가 V6 에서 빠진다). 이 벤치의 파일은 모두 같은 사람이 쓰는 로컬 파일이고, 외부 증거인 대화 기록은 24시간 뒤 지워진다. 그 안에서도 보존 호출이 대화 기록에 없는 파일 이름을 대면 원본 대조를 피한다. 스냅샷을 바꿨다 되돌리면 은퇴와 다시 묻기로 판정을 다시 뽑을 수 있다 — 은퇴한 보존 호출 수가 0이 아니면 그 까닭을 본다(이 수를 지우려면 보존 호출 파일과 결속 파일을 함께 바꿔야 한다 — 두 파일 위조).',
    '- \`--judge\` 가 스스로 남긴 호출 기록의 모델은 요청한 모델이다(callHaiku 는 답한 모델을 돌려주지 않는다). 대화 기록이 있으면 결속 단계가 다른 모델의 답(거절 뒤 대체 모델)을 거부하고, 대화 기록이 없는 호출(API 키 경로)은 요청한 모델로 믿는다. 같은 메시지·답 바이트라도 그 행을 쓰기 전 10분 안에 답한 대화 기록만 같은 호출로 본다 — 다른 모델로 같은 날 다시 잴 때 그 창 안에 같은 바이트의 답이 있으면(동시에 돌린 두 측정) 거짓으로 거부된다. \`--judge\` 가 끝의 결속 단계 전에 끊기고 그 사이 스냅샷이 다시 만들어지면, 다른 모델이 답한 행이 거부로 기록되기 전에 어긋난 행으로 은퇴한다(점수는 다시 묻기로 바로잡히지만 V6 분자가 1 적다). 한 번 거부한 행은 결속 파일에 남아(대화 기록이 지워진 뒤에도) 다음 \`--judge\` 가 은퇴시키고 다시 묻으며, 판정 실패율(V6)은 그 거부를 실패 호출로 센다(대체 모델이 없는 거절이 실패 행이 되는 것과 같다 — 거듭 거부되는 프롬프트는 실패가 쌓여 계획의 정지 규칙으로 간다).',
    '- \`--judge\` 가 행을 쓴 직후 그 호출을 남기기 전에 끊기면(동기 쓰기 두 번 사이) 그 행은 자기 기록이 없어 멈춘다 — 정지 메시지대로 그 행을 판정 파일에서 지우고 \`--judge\` 로 다시 묻는다.',
    '- 보관 폴더 이름 비교는 macOS 에서 볼륨과 상관없이 대소문자를 접는다 — 대소문자를 구분하는 볼륨의 `.Claude/Worktrees` 같은 별개 폴더도 보관 폴더로 보아 빼는 쪽으로 틀린다(들이는 쪽으로는 틀리지 않는다). Windows 경로(구분자 `\\`)에서는 가족을 만들지 않는다(정확 경로 scope 그대로).',
    '- 정렬은 ±180초 안의 가장 이른 행을 고르고 여러 행이 맞는 경우를 세지 않는다. 프롬프트 길이 비교는 UTF-16 길이(JS)와 코드포인트 수(SQLite)가 달라 이모지가 든 프롬프트는 빠진다.',
    '- 누출 검사는 정규화(NFC·소문자·공백 접기·마크다운 이스케이프 제거)한 원문 전체에서 20자 간격으로 뽑은 40자 창을 이 문서에서 찾는다 — 59자 이상 그대로 옮긴 인용은 반드시 잡는다. 더 짧은 인용·의역은 잡지 못한다.',
    '- 표본은 대화 색인에 남은 사람의 프롬프트다. 색인되지 않는 자동화 세션에 대한 결론이 아니다.',
    '\n## 결정 (기계 판독 — test/inject-core.test.ts 가 운영 상수와 대조)\n',
    decisionsBlock(d),
    `\n이 블록을 낸 \`report.json\` 의 sha256: \`${reportSha}\` (그 파일이 있으면 같은 테스트가 블록과 그 파일의 decisions 를 대조한다).\n`,
  ].join('\n'));
  console.log(`wrote ${file}`);
}

// ------------------------------------------------------------------ leak check

/** Is any of the bench's prompts, or of the facts that were judged, in the file? */
function leakCheck() {
  if (!values['--file']) fail('--leak-check needs a file');
  const body = leakFold(fs.readFileSync(values['--file'], 'utf8'));
  const judged = new Set(loadJudgments().flatMap((j) => (j.items ?? []).map((it) => it.factId)));
  const db = new Database(SNAPSHOT, { readonly: true, fileMustExist: true });
  const facts = db.prepare('SELECT id, fact FROM facts').all().filter(({ id }) => judged.has(id)).map(({ fact }) => fact);
  db.close();
  const probes = leakProbes([...readJson('sample.json').map((p) => p.query), ...facts]);
  const hits = probes.filter((p) => body.includes(p));
  console.log(JSON.stringify({ file: values['--file'], probes: probes.length, hits: hits.length }));
  process.exit(hits.length ? 1 : 0);
}

await { '--smoke': smoke, '--judge': judgeAll, '--bind-legacy': bindLegacy, '--retire-stale': retireOnly, '--report': report, '--leak-check': leakCheck }[mode]();
