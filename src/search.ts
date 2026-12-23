import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { readArchiveFile, summaryPathFor } from './archive-io.js';
import { initDatabase } from './db.js';
import { EMBEDDING_VERSION, generateEmbedding } from './embeddings.js';
import { searchFactsForQuery } from './fact-search.js';
import { OBSERVER_PROMPT_PREFIX, WARMUP_MESSAGE } from './noise.js';
import { getRelatedFacts, placesOf } from './ontology-db.js';
import {
  analyzeQuery, bestTexts, choosePassages, fileOf, KEYWORD_POOL, keywordTurns, lineToRead, lookUpTheRest, matchTurn, MAX_QUERY_TERMS,
  openingPassage, outlineTurns, partsOf, passagesPending, rarity, SEMANTIC_POOL, statement, TEXTS_MAX, TURN,
  turnsAroundRarestWord, UNKNOWN_SIMILARITY, WEIGHT, wordsHeld, type Outline, type RowFilter, type SearchQuery, type TurnMatch,
} from './passage-search.js';
import { getDbPath } from './paths.js';
import { clipLine, summarizeRelated } from './related-format.js';
import type { KeywordPass, SearchHit, SearchMeta } from './search-format.js';
import { containing } from './sql.js';
import { WORD_BREAK } from './text-match.js';
import { head, messageOf, oneLine } from './text.js';
import type { ConversationExchange, MatchedPassage, MultiConceptResult } from './types.js';
import {
  embeddingToVecBlob, getVecQuant, l2DistanceToSimilarity, nearest, normalizeVecDistance, VEC0_KNN_K_MAX, vecParamSql,
} from './vectors.js';

export * from './search-format.js';

/** Default mmap window of the search connection: it covers the fact vector tables, which every prompt scans. */
export const DEFAULT_SEARCH_MMAP_BYTES = 268_435_456;

/** MEMORY_BANK_SQLITE_MMAP_BYTES, 0 turns mmap off. A value that is no such number is said to be none, once. */
export function searchMmapBytes(raw: string = process.env.MEMORY_BANK_SQLITE_MMAP_BYTES ?? ''): number {
  if (/^\d{1,15}$/.test(raw.trim())) return Number(raw.trim());
  if (raw !== '') {
    process.stderr.write(`memory-bank: MEMORY_BANK_SQLITE_MMAP_BYTES=${JSON.stringify(raw)} is not a non-negative integer — `
      + `using ${DEFAULT_SEARCH_MMAP_BYTES}\n`);
  }
  return DEFAULT_SEARCH_MMAP_BYTES;
}

let searchDb: { db: Database.Database; file: string } | undefined;

/**
 * The connection the searches of this process share. Never close it. Which file is at the path is looked at each time: a
 * database that was rebuilt or put back is another file under the same name. One that is not there is an error and is
 * not made here - an empty answer would hide that it is gone, and an empty file would be in the way of putting it back.
 */
export function getSearchDb(): Database.Database {
  const path = getDbPath();
  const stat = fs.statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) throw new Error(`There is no conversation index yet: ${path} — the first sync creates it`);
  const file = `${stat.dev}:${stat.ino}`;
  if (searchDb?.db.open && searchDb.file === file) return searchDb.db;
  searchDb?.db.close();
  const db = initDatabase();
  db.pragma(`mmap_size = ${searchMmapBytes()}`);
  searchDb = { db, file };
  return db;
}

/** Run a search on that connection, all of it on the index as it is at one moment. It cannot wait for anything. */
function look<T>(search: (db: Database.Database) => T): T {
  const db = getSearchDb();
  return db.transaction(search)(db);
}

export interface SearchOptions {
  limit?: number;
  mode?: 'vector' | 'text' | 'both';
  /** Days, YYYY-MM-DD: from `after` on, and up to the day before `before`. */
  after?: string;
  before?: string;
  coding_agent?: string;
  /** Also return machine-generated turns (NOISE_EXCHANGE_SQL). */
  include_noise?: boolean;
}

/**
 * SQL condition over `exchanges AS e`: a machine wrote this turn (a sub-agent's warm-up, a prompt of another memory
 * plugin's observer). The twin of isNoiseExchange (noise.ts). substr(), not LIKE: `_` in the prefix is a wildcard.
 */
export const NOISE_EXCHANGE_SQL =
  `((COALESCE(e.is_sidechain, 0) <> 0 AND e.user_message = '${WARMUP_MESSAGE}')`
  + ` OR substr(e.user_message, 1, ${OBSERVER_PROMPT_PREFIX.length}) = '${OBSERVER_PROMPT_PREFIX}')`;

/** The conditions a caller sets on the turns. The days are checked here, so before anything is searched. */
function rowFilterOf(options: SearchOptions): RowFilter {
  checkDays(options);
  const conditions = Object.entries({ 'e.timestamp >= ?': options.after, 'e.timestamp < ?': options.before, 'e.coding_agent = ?': options.coding_agent })
    .filter((condition): condition is [string, string] => Boolean(condition[1]));
  return {
    clause: conditions.map(([sql]) => ` AND ${sql}`).join(''),
    params: conditions.map(([, value]) => value),
    exclude: options.include_noise ? '' : ` AND NOT ${NOISE_EXCHANGE_SQL}`,
  };
}

/** Without a row the caller's filter lets through there is nothing to search, and no search that was cut short. */
const somethingPasses = (db: Database.Database, { clause, params }: RowFilter): boolean =>
  statement(db, `SELECT 1 FROM exchanges AS e WHERE 1${clause} LIMIT 1`).get(...params) !== undefined;

function checkDays({ after, before }: SearchOptions): void {
  for (const [name, day] of [['--after', after], ['--before', before]]) {
    if (!day) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Invalid ${name} date: "${day}". Expected YYYY-MM-DD format (e.g., 2025-10-01)`);
    const date = new Date(day); // takes February 30th for March 2nd
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
      throw new Error(`Invalid ${name} date: "${day}". Not a valid calendar date.`);
    }
  }
  if (after && before && after >= before) {
    throw new Error(`Invalid date range: ${after > before
      ? `--after ${after} is later than --before ${before} — no conversation can be in it`
      : `--after and --before are both ${after} — --before keeps the days before it, so no conversation can be in it (for one day, give the following day as --before)`}`);
  }
}

/** From this k up a KNN costs what one at the ceiling costs (measured), so no k between the two is asked for. */
const KNN_FLAT_K = 1024;
export const knnK = (k: number): number => (k > KNN_FLAT_K - 1 ? VEC0_KNN_K_MAX : Math.max(64, Math.ceil(k)));
/** The next k when `passed` turns of `want` came back: each round scans every vector, so twice what that rate asks for. */
export const nextK = (k: number, want: number, passed: number): number =>
  knnK(Math.max(k * 4, passed === 0 ? VEC0_KNN_K_MAX : (k * want * 2) / passed));

/**
 * The `want` turns nearest to `embedding` that pass the filter, nearest first, with the similarity of their best
 * snapshot. sqlite-vec applies k before any condition on the row, so k grows from `firstK` until enough turns pass, the
 * index is exhausted or its ceiling is reached (`truncated`).
 */
function semanticTurns(db: Database.Database, embedding: number[], want: number, filter: RowFilter, firstK: number) {
  const passing = statement(db, `SELECT ${TURN} FROM exchanges AS e WHERE e.id = ? AND e.embedding_version = ?${filter.clause}${filter.exclude}`).pluck();
  for (let k = knnK(firstK); ;) {
    const candidates = nearest(db, 'vec_exchanges', embedding, k);
    const turns = new Map<string, number>();
    let matched = 0;
    for (const { id, distance } of candidates) {
      if (turns.size === want) break;
      const turn = passing.get(id, EMBEDDING_VERSION, ...filter.params) as string | undefined;
      if (turn === undefined) continue;
      matched++;
      if (!turns.has(turn)) turns.set(turn, l2DistanceToSimilarity(distance));
    }
    const truncated = turns.size < want && candidates.length === k;
    if (!truncated || k === VEC0_KNN_K_MAX) return { turns, vector: { k, candidates: candidates.length, matched, truncated } };
    k = nextK(k, want, turns.size);
  }
}

/** Cosine similarity of `embedding` and the vector of each exchange that has one. */
function similaritiesTo(db: Database.Database, embedding: number[], ids: readonly string[]): Map<string, number> {
  const quant = getVecQuant(db, 'vec_exchanges');
  // CROSS JOIN: one row looked up per id. With IN every vector is read.
  const rows = statement(db, `
    SELECT v.id, vec_distance_l2(v.embedding, ${vecParamSql(quant)}) AS distance
    FROM json_each(?) AS asked CROSS JOIN vec_exchanges AS v ON v.id = asked.value
  `).all(embeddingToVecBlob(embedding, quant), JSON.stringify(ids)) as Array<{ id: string; distance: number }>;
  return new Map(rows.map(({ id, distance }) => [id, l2DistanceToSimilarity(normalizeVecDistance(distance, quant))]));
}

/**
 * A word as the whole-turn index is asked for it. That index holds a text as it was written, so both ways to write a
 * Korean syllable are asked for, and a Korean word of two or more letters with any particle after it.
 */
function ftsTerm(word: string): string {
  const ending = /^[가-힣]{2,}$/.test(word) ? '*' : '';
  const apart = word.normalize('NFD');
  const forms = apart === word || WORD_BREAK.test(apart) ? [word] : [word, apart];
  return `(${forms.map((form) => `"${form}"${ending}`).join(' OR ')})`;
}

/** A turn some lane proposed. */
interface Candidate extends Outline {
  similarity?: number;
  /** Its place in the lists of the vectors and of the words; Infinity: not on it. */
  ranks?: [vectors: number, words: number];
}
interface Judged extends Pick<Candidate, 'turn' | 'timestamp' | 'similarity' | 'ranks'>, TurnMatch {
  exchange: ConversationExchange;
}

/** Read a turn, as its most complete snapshot has it, and judge it. */
function judge(db: Database.Database, q: SearchQuery, { turn, similarity, ranks }: Pick<Candidate, 'turn' | 'similarity' | 'ranks'>): Judged {
  // The messages come as bytes: turning them into strings here takes a third of the time SQLite's binding does.
  const { asked, answered, ...row } = statement(db, `
    SELECT id, project, timestamp, CAST(user_message AS BLOB) AS asked, CAST(assistant_message AS BLOB) AS answered,
      archive_path AS archivePath, line_start AS lineStart, line_end AS lineEnd, COALESCE(NULLIF(coding_agent, ''), 'claude-code') AS codingAgent
    FROM exchanges WHERE archive_path = ? AND line_start = ? ORDER BY line_end DESC LIMIT 1
  `).get(fileOf(turn), parseInt(turn, 10)) as ConversationExchange & { asked: Buffer; answered: Buffer };
  const exchange = { ...row, userMessage: asked.toString('utf8'), assistantMessage: answered.toString('utf8') };
  return { turn, timestamp: row.timestamp, similarity, ranks, exchange, ...matchTurn(q, exchange, similarity) };
}

/** Newest first, and turns of one moment by their place: an order that does not depend on who proposed them. */
const byAge = (a: Pick<Judged, 'turn' | 'timestamp'>, b: Pick<Judged, 'turn' | 'timestamp'>): number =>
  Number(b.timestamp > a.timestamp) - Number(b.timestamp < a.timestamp) || (a.turn < b.turn ? -1 : 1);

/**
 * The candidates by their score, best first. A turn is read and judged only when it can be the next one: what the index
 * tells about it is a ceiling of its score, and four of five turns stay below the ones that are taken.
 */
function* byScore(db: Database.Database, q: SearchQuery, candidates: readonly Candidate[]): Generator<Judged> {
  const ceiling = ({ most, similarity = UNKNOWN_SIMILARITY }: Candidate): number => most + WEIGHT.similarity * similarity;
  const waiting = withoutCopies(candidates).sort((a, b) => ceiling(b) - ceiling(a));
  let judged: Judged[] = [];
  while (waiting.length + judged.length > 0) {
    while (waiting.length > 0 && (judged.length === 0 || ceiling(waiting[0]) >= judged[0].score)) {
      judged = [...judged, judge(db, q, waiting.shift()!)].sort((a, b) => b.score - a.score || byAge(a, b));
    }
    if (judged.length > 0) yield judged.shift()!;
  }
}

/** Of the turns with the same text only the newest, as near and as high on the lists as any of them. */
function withoutCopies(candidates: readonly Candidate[]): Candidate[] {
  const groups = new Map<string, Candidate[]>();
  for (const candidate of candidates) groups.set(candidate.text, [...(groups.get(candidate.text) ?? []), candidate]);
  return [...groups.values()].map((copies) => {
    const similarities = copies.flatMap(({ similarity }) => similarity ?? []);
    return {
      ...copies.sort(byAge)[0],
      similarity: similarities.length > 0 ? Math.max(...similarities) : undefined,
      ranks: copies[0].ranks?.map((_, list) => Math.min(...copies.map(({ ranks }) => ranks![list]))) as Candidate['ranks'],
    };
  });
}

/**
 * Take turns, best first, until there are `want`; false when they run out before. A turn is one result however often it
 * is in the index: the same text, or lines that an older parser cut otherwise. `conversations`: a conversation is one.
 */
function take(taken: Judged[], turns: Iterable<Judged>, want: number, conversations = false): boolean {
  if (taken.length >= want) return true;
  for (const turn of turns) {
    const { userMessage, assistantMessage, archivePath, lineStart, lineEnd } = turn.exchange;
    const isTaken = taken.some(({ exchange }) => (exchange.userMessage === userMessage && exchange.assistantMessage === assistantMessage)
      || (exchange.archivePath === archivePath && (conversations || (exchange.lineStart <= lineEnd && lineStart <= exchange.lineEnd))));
    if (!isTaken && taken.push(turn) === want) return true;
  }
  return false;
}

/**
 * The first `want` turns the keyword index over whole turns has for a query: those with every word, the newest first, or
 * those with most of the words, by how telling these are. Without a usable index every exchange is scanned for the query
 * as it is written, and `text` says why.
 */
function wholeTurns(
  db: Database.Database, { query }: SearchQuery, filter: RowFilter, want: number, which: 'every' | 'most',
): { turns: string[]; text: KeywordPass } {
  const words = [...new Set(query.normalize('NFC').split(WORD_BREAK).filter(Boolean))].slice(0, MAX_QUERY_TERMS);
  const newest = (expression: string): number[] => statement(db, `
    SELECT rowid FROM exchanges_fts WHERE exchanges_fts MATCH ? ORDER BY rowid DESC LIMIT ${TEXTS_MAX}
  `).pluck().all(expression) as number[];
  const lookUp = (): number[] => {
    if (which === 'every') return newest(words.map(ftsTerm).join(' AND '));
    const lists = words.map((word) => newest(ftsTerm(word)));
    const scores = new Float64Array(Math.max(0, ...lists.map((rows) => rows[0] ?? 0)) + 1);
    const all = statement(db, 'SELECT count(*) FROM exchanges').pluck().get() as number;
    for (const rows of lists) for (const row of rows) scores[row] += rarity(all, rows.length);
    return bestTexts(scores, TEXTS_MAX);
  };
  let rows: number[] | undefined;
  let reason: string | undefined;
  if (words.length === 0) reason = 'the query has no letter or digit to look up in the keyword index';
  else if (statement(db, `SELECT value FROM fts_meta WHERE key = 'exchanges_fts_built'`).pluck().get() !== '1') {
    reason = 'the keyword index has not been built yet (scripts/backfill-fts.mjs builds it)';
  } else {
    try {
      rows = lookUp();
    } catch (error) {
      reason = `the keyword index query failed: ${messageOf(error)}`;
      console.error(`memory-bank search: ${reason}; scanning every exchange instead`);
    }
  }
  rows ??= statement(db, `
    SELECT e.rowid FROM exchanges AS e WHERE (e.user_message LIKE ? ESCAPE '\\' OR e.assistant_message LIKE ? ESCAPE '\\')
      ${filter.clause}${filter.exclude} ORDER BY e.timestamp DESC LIMIT ${TEXTS_MAX}
  `).pluck().all(containing(query), containing(query), ...filter.params) as number[];

  // The agent is tested on its own index, not on the row: there it stands behind the messages.
  const clause = filter.clause.replace('e.coding_agent = ?', `EXISTS (
    SELECT 1 FROM exchanges AS a INDEXED BY idx_coding_agent WHERE a.coding_agent = ? AND a.rowid = e.rowid)`);
  // An older snapshot that was left in the index can end in the middle of a word: it is not what the turn says.
  const turnAt = statement(db, `SELECT ${TURN} FROM exchanges AS e WHERE e.rowid = ?${clause}${filter.exclude}
    AND NOT EXISTS (SELECT 1 FROM exchanges AS f WHERE f.archive_path = e.archive_path AND f.line_start = e.line_start AND f.line_end > e.line_end)`).pluck();
  const turns = new Set<string>();
  for (const row of rows) {
    if (turns.size === want) break;
    const turn = turnAt.get(row, ...filter.params) as string | undefined;
    if (turn !== undefined) turns.add(turn);
  }
  const truncated = turns.size < want && rows.length === TEXTS_MAX;
  return { turns: [...turns], text: { path: reason ? 'like-scan' : 'fts', ...(reason && { reason }), truncated } };
}

/** What the passage index cannot find: turns it does not hold yet, and machine noise, which it never holds. */
const isBeyondPassages = (db: Database.Database, filter: RowFilter): boolean => filter.exclude === '' || passagesPending(db);

/** Every-word matches whose order by score is worked out together: the newest, then - when these are not enough - more. */
const EVERY_WORD_POOL = 200; // configurable-ok
/** A query of more words than this rarely has them all in one turn, so turns with some of them are looked for as well. */
const LONG_QUERY_WORDS = 6;

/**
 * The search by words alone: the turns with every word by their score, then - when there is none, or the query is long -
 * those with some of its words. `conversations`: one turn of each conversation, and only with every word.
 */
function searchText(
  db: Database.Database, q: SearchQuery, want: number, filter: RowFilter, conversations = false,
): { taken: Judged[]; meta: { text: KeywordPass } } {
  const taken: Judged[] = [];
  let text: KeywordPass = { path: 'fts', truncated: false };
  const ofIndex = (which: 'every' | 'most') => (n: number): string[] => {
    const found = wholeTurns(db, q, filter, n, which);
    text = { ...found.text, truncated: text.truncated || found.text.truncated };
    return found.turns;
  };
  /** Take turns off a list by their score: of its first `pool` turns, then of the ones after them, as far as needed. */
  const takeOff = (list: (want: number) => string[], pool: number): void => {
    for (let n = pool, all = false; taken.length < want && !all; n *= 4) {
      const turns = list(n);
      all = take(taken, byScore(db, q, outlineTurns(db, q, turns)), want, conversations) || turns.length < n;
    }
  };
  takeOff(ofIndex('every'), EVERY_WORD_POOL);
  const complete = taken.length;
  if (!conversations && text.path === 'fts' && (complete === 0 || q.query.split(WORD_BREAK).filter(Boolean).length > LONG_QUERY_WORDS)) {
    do takeOff((n) => keywordTurns(db, q, n, filter).turns, KEYWORD_POOL); while (taken.length < want && lookUpTheRest(db, q));
    if (isBeyondPassages(db, filter)) takeOff(ofIndex('most'), KEYWORD_POOL);
    if (taken.length > complete) text = { ...text, partial: true };
  }
  return { taken, meta: { text } };
}

/**
 * The default search: the first `want` turns by the score of passage-search.ts. The lanes propose more than is asked
 * for, and more again when copies used that up; those come after the ones that were taken, so that a search for fewer
 * finds the first of them. `listed`: conversations that are shown already; the others are then represented by one turn each.
 */
function searchBoth(
  db: Database.Database, q: SearchQuery, embedding: number[], limit: number, filter: RowFilter, want = limit, listed?: ReadonlySet<string>,
): { taken: Judged[]; meta: SearchMeta } {
  const isBeyond = q.terms.length === 0 || isBeyondPassages(db, filter);
  const taken: Judged[] = [];
  for (let times = 1; ; times *= 4) {
    const [nearPool, wordPool] = [SEMANTIC_POOL, KEYWORD_POOL].map((pool) => Math.max(limit, pool) * times);
    const { turns: near, vector } = semanticTurns(db, embedding, nearPool, filter, limit * 8);
    const keyword = keywordTurns(db, q, wordPool, filter);
    const whole = isBeyond ? wholeTurns(db, q, filter, nearPool, 'most') : undefined;
    const [nearRanks, wordRanks] = [near.keys(), new Set([...keyword.turns, ...(whole?.turns ?? [])])]
      .map((turns) => new Map([...turns].map((turn, rank) => [turn, rank])));
    const outlines = outlineTurns(db, q, [...new Set([...nearRanks.keys(), ...wordRanks.keys()])]);
    const unmeasured = outlines.filter(({ turn, embeddingVersion }) => !near.has(turn) && embeddingVersion === EMBEDDING_VERSION);
    const similarities = similaritiesTo(db, embedding, unmeasured.map(({ id }) => id));
    const candidates = outlines.filter(({ turn }) => !listed?.has(fileOf(turn))).map((outline): Candidate => ({
      ...outline,
      similarity: near.get(outline.turn) ?? similarities.get(outline.id),
      ranks: [nearRanks.get(outline.turn) ?? Infinity, wordRanks.get(outline.turn) ?? Infinity],
    }));
    const isFull = take(taken, byScore(db, q, candidates), want, listed !== undefined);
    const isAll = near.size < nearPool && keyword.turns.length < wordPool && (whole?.turns.length ?? 0) < nearPool;
    if (isFull || (isAll && !lookUpTheRest(db, q))) {
      const text = whole?.text ?? { path: 'fts' as const, truncated: keyword.truncated && keyword.turns.length < limit };
      return { taken, meta: { vector: { ...vector, truncated: vector.truncated && near.size < limit }, text } };
    }
  }
}

export async function searchConversations(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
  return (await searchConversationsDetailed(query, options)).results;
}

/** searchConversations plus how the search ran - pass both to formatResults. */
export async function searchConversationsDetailed(query: string, options: SearchOptions = {}): Promise<{ results: SearchHit[]; meta: SearchMeta }> {
  const { limit = 10, mode = 'both' } = options;
  const filter = rowFilterOf(options);
  if (!somethingPasses(getSearchDb(), filter)) return { results: [], meta: {} };
  const embedding = mode === 'text' ? [] : await generateEmbedding(query, 'query');
  return look((db) => {
    const q = analyzeQuery(db, query);
    const nearestTurns = () => {
      const { turns, vector } = semanticTurns(db, embedding, limit, filter, limit * 8);
      return { taken: [...turns].map(([turn, similarity]) => judge(db, q, { turn, similarity })), meta: { vector } };
    };
    const { taken, meta } = mode === 'vector' ? nearestTurns()
      : mode === 'text' ? searchText(db, q, limit, filter) : searchBoth(db, q, embedding, limit, filter);
    return { results: hitsOf(db, q, taken, limit), meta: somethingPasses(db, filter) ? meta : {} };
  });
}

/**
 * Which pass found a turn: the one that had it among its `limit` best, or both. A turn further down in both lists is
 * there because the two together put it up; then it counts who proposed it.
 */
function foundBy({ ranks, similarity }: Judged, limit: number): 'vector' | 'text' | 'both' {
  if (!ranks) return similarity === undefined ? 'text' : 'vector'; // the only pass there was
  const depth = Math.min(...ranks) < limit ? limit : Infinity;
  const [byVector, byWords] = ranks.map((rank) => rank < depth);
  if (byVector && byWords) return 'both';
  return byVector ? 'vector' : 'text';
}

/** Failure texts of an LLM call and replies of a worker that were stored as a conversation's summary. */
const NO_SUMMARY = /^(?:$|invalid api key|api error\b|your account does not have access to claude code|```(?:json)?\s*[{[]|[{[]\s*["[\]{}])/i;

/** The stored summary of a conversation, or undefined when there is none that is one. */
function summaryOf(archivePath: string): string | undefined {
  try {
    const summary = readArchiveFile(summaryPathFor(archivePath)).trim();
    return NO_SUMMARY.test(summary) ? undefined : summary;
  } catch {
    return undefined; // absent, unreadable, or a conversation of another kind of file
  }
}

function hitsOf(db: Database.Database, q: SearchQuery, turns: readonly Judged[], limit: number): SearchHit[] {
  return viewsOf(db, q, turns, limit).map((view, i) => {
    const matchedBy = foundBy(turns[i], limit);
    return {
      ...view, matchedBy,
      similarity: matchedBy === 'text' ? undefined : turns[i].similarity,
      summary: summaryOf(view.exchange.archivePath),
    };
  });
}

/** Characters of matched passages one answer shows, over all its results. Measured: 1,500 show 75 answers in 100, 2,500 80, 4,000 82. */
const PASSAGE_BUDGET = 2500; // configurable-ok
/** From this many results on the budget grows with them. */
const PASSAGE_BUDGET_PER_RESULT = 160; // configurable-ok
export const passageBudget = (limit: number): number => Math.max(PASSAGE_BUDGET, limit * PASSAGE_BUDGET_PER_RESULT);

/** What each result shows of its turn: its share of the passages the whole answer shows, and the line to read first. */
function viewsOf(
  db: Database.Database, q: SearchQuery, turns: readonly Judged[], limit: number,
): Array<{ exchange: ConversationExchange; snippet: string; passages: MatchedPassage[]; readLine: number | null }> {
  const found = turns.map(({ exchange, score, passages }) => ({ score, passages: passages.length > 0 ? passages : openingPassage(exchange) }));
  const shown = choosePassages(found, passageBudget(limit));
  return turns.map(({ exchange }, i) => ({
    exchange,
    snippet: oneLine(head(exchange.userMessage, 200)) + (exchange.userMessage.length > 200 ? '...' : ''),
    passages: partsOf(db, q, exchange, shown[i]).flat().map(({ role, start, end, line }) => (
      { role, start, end, line, text: (role === 'user' ? exchange.userMessage : exchange.assistantMessage).slice(start, end).trimEnd() })),
    readLine: lineToRead(partsOf(db, q, exchange, found[i].passages)),
  }));
}

/** A conversation that matches every concept, by the turn that is shown of it. */
interface ConceptMatch {
  turn: string;
  matchedBy: NonNullable<MultiConceptResult['matchedBy']>;
  /** Of the conversation to each concept: known from the start only for a semantic match. */
  similarities?: number[];
  /** Of a match by words, which was read to find them. */
  judged?: Judged;
}
const embedAll = (texts: readonly string[]): Promise<number[][]> => Promise.all(texts.map((text) => generateEmbedding(text, 'query')));
/** The direction between some vectors: near what a query with all of them would have, without another run of the model. */
function middleOf(embeddings: readonly number[][]): number[] {
  const total = embeddings[0].map((_, i) => embeddings.reduce((sum, embedding) => sum + embedding[i], 0));
  const length = Math.hypot(...total);
  return total.map((value) => value / length);
}
const average = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;

/** Turns looked at per conversation that is asked for: every concept has to be in the same one. */
const CONCEPT_POOL = 5; // configurable-ok

/** Conversations in which every concept has one of its `want` nearest turns, by average similarity. */
function nearEveryConcept(db: Database.Database, embeddings: readonly number[][], want: number, filter: RowFilter): ConceptMatch[] {
  // How many of the nearest vectors pass is a property of the index and the filters: the next concept starts there.
  let k = want * 2;
  const lists = embeddings.map((embedding) => {
    const { turns, vector } = semanticTurns(db, embedding, want, filter, k);
    k = Math.max(k, vector.k);
    const nearestOf = new Map<string, { turn: string; similarity: number }>();
    for (const [turn, similarity] of turns) if (!nearestOf.has(fileOf(turn))) nearestOf.set(fileOf(turn), { turn, similarity });
    return nearestOf;
  });
  return [...lists[0]].map(([file, { turn }]) => ({ turn, similarities: lists.flatMap((list) => list.get(file)?.similarity ?? []) }))
    .filter(({ similarities }) => similarities.length === embeddings.length)
    .sort((a, b) => average(b.similarities) - average(a.similarities))
    .map((match) => ({ ...match, matchedBy: 'semantic' }));
}

/**
 * Conversations with every word of every concept, by how well the words match: first those with all of them in one
 * exchange, then those where they are spread over the exchanges or in the project's name.
 */
function withEveryWord(db: Database.Database, q: SearchQuery, limit: number, filter: RowFilter): ConceptMatch[] {
  const { taken, meta: { text } } = searchText(db, q, limit, filter, true);
  if (text.path !== 'fts') console.error(`memory-bank search: multi-concept keyword matching skipped (${text.reason})`);
  const inOne = text.path === 'fts' ? taken : [];
  const others = new Map<string, Outline[]>();
  for (const outline of turnsAroundRarestWord(db, q, limit * CONCEPT_POOL, filter)) {
    others.set(fileOf(outline.turn), [...(others.get(fileOf(outline.turn)) ?? []), outline]);
  }
  for (const { turn } of inOne) others.delete(fileOf(turn));
  const spread = [...others.values()].flatMap((turns) => spreadOver(db, q, turns)).sort((a, b) => b.judged!.words - a.judged!.words);
  return [...inOne.map((judged): ConceptMatch => ({ turn: judged.turn, matchedBy: 'keyword', judged })), ...spread];
}

/** The match of a conversation that has every word in these turns or in its project's name. Read only as far as needed. */
function spreadOver(db: Database.Database, q: SearchQuery, turns: Outline[]): ConceptMatch[] {
  const held = new Set(wordsHeld(q, turns[0].project));
  if (!q.words.every((_, w) => held.has(w) || turns.some(({ maybe }) => maybe[w]))) return [];
  let best: Judged | undefined;
  for (const { turn, maybe } of turns.sort((a, b) => b.most - a.most)) {
    if (best && !maybe.some((there, w) => there && !held.has(w))) continue;
    const judged = judge(db, q, { turn });
    wordsHeld(q, judged.exchange.userMessage, judged.exchange.assistantMessage).forEach((w) => held.add(w));
    if (!best || judged.words > best.words) best = judged;
    if (held.size === q.words.length) return [{ turn: best.turn, matchedBy: 'conversation', judged: best }];
  }
  return [];
}

const RRF_K = 60;

/**
 * One ranking out of the two sides of a multi-concept search, cut to `limit`, by reciprocal rank: at the same rank the
 * keyword match is first. A conversation on both lists is above every one that is on one of them only, because the
 * constant is no less than either list is long, and is listed as its keyword match.
 */
export function fuse<T extends { turn: string }>(keyword: readonly T[], semantic: readonly T[], limit: number): T[] {
  const constant = Math.max(RRF_K, keyword.length, semantic.length);
  const fused = new Map<string, { match: T; score: number }>();
  for (const list of [keyword, semantic]) {
    list.forEach((match, rank) => {
      const known = fused.get(fileOf(match.turn));
      const score = 1 / (constant + rank + 1);
      fused.set(fileOf(match.turn), { match: known?.match ?? match, score: (known?.score ?? 0) + score });
    });
  }
  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit).map(({ match }) => match);
}

/**
 * Conversations that match ALL concepts, in one ranking: those that have every word of every concept, and those in
 * which every concept has a semantically near exchange.
 */
export async function searchMultipleConcepts(concepts: string[], options: Omit<SearchOptions, 'mode'> = {}): Promise<MultiConceptResult[]> {
  const { limit = 10 } = options;
  const filter = rowFilterOf(options);
  if (concepts.length === 0 || !somethingPasses(getSearchDb(), filter)) return [];
  const embeddings = await embedAll(concepts);
  return look((db) => {
    const q = analyzeQuery(db, concepts.join(' '));
    const found = fuse(withEveryWord(db, q, limit, filter), nearEveryConcept(db, embeddings, limit * CONCEPT_POOL, filter), limit)
      .map((match) => ({ ...match, judged: match.judged ?? judge(db, q, match) }));
    // A match of words has a similarity only when its exchange has a vector; it is shown, it does not order the list.
    const ids = found.filter(({ similarities }) => !similarities).map(({ judged }) => judged.exchange.id);
    const measured = embeddings.map((embedding) => (ids.length > 0 ? similaritiesTo(db, embedding, ids) : new Map<string, number>()));
    return viewsOf(db, q, found.map(({ judged }) => judged), limit).map((view, i) => {
      const conceptSimilarities = found[i].similarities ?? measured.map((of) => of.get(view.exchange.id) ?? NaN);
      return { ...view, conceptSimilarities, averageSimilarity: average(conceptSimilarities), matchedBy: found[i].matchedBy };
    });
  });
}

/**
 * The best other conversations for the words of all concepts taken together, to fill `limit` when fewer than that
 * match every concept. They are no matches: formatMultiConceptResults lists them apart from `found`.
 */
export async function closestToConcepts(
  concepts: string[], options: Omit<SearchOptions, 'mode'>, found: MultiConceptResult[],
): Promise<SearchHit[]> {
  const { limit = 10 } = options;
  const filter = rowFilterOf(options);
  const listed = new Set(found.map(({ exchange }) => exchange.archivePath));
  if (listed.size >= limit || concepts.length === 0 || !somethingPasses(getSearchDb(), filter)) return [];
  const embedding = middleOf(await embedAll(concepts));
  return look((db) => {
    const q = analyzeQuery(db, concepts.join(' '));
    return hitsOf(db, q, searchBoth(db, q, embedding, limit, filter, limit - listed.size, listed).taken, limit);
  });
}

/** Characters of a fact in the Related Knowledge section: the full text is one search_facts away. */
export const KNOWLEDGE_FACT_CHARS = 300;

export type KnowledgeContext = Awaited<ReturnType<typeof getKnowledgeContext>>;

/** Facts close to a query, with their place in the ontology and a few of their neighbours. */
export async function getKnowledgeContext(query: string, project?: string | null, limit = 5) {
  const embedding = await generateEmbedding(query, 'query');
  return look((db) => {
    const { results } = searchFactsForQuery(db, query, embedding, {
      project: project ?? null, limit, threshold: 0.6, foldSameText: true, maxCandidates: project ? undefined : 50, // every row passes without one
    });
    const places = placesOf(db, results.map(({ fact }) => fact));
    return {
      facts: results.map(({ fact, distance }) => {
        const { domain, category: categoryName } = places.get(fact.id) ?? { domain: 'Unclassified', category: 'Unclassified' };
        const related = summarizeRelated(getRelatedFacts(db, fact.id, { project }));
        return {
          fact: clipLine(fact.fact, KNOWLEDGE_FACT_CHARS),
          category: fact.category,
          domain, categoryName,
          similarity: Number(l2DistanceToSimilarity(distance).toFixed(3)),
          relatedFacts: related.shown.map(({ text, relationType }) => ({ fact: text, relationType })),
          relatedOmitted: related.omitted,
        };
      }),
    };
  });
}
