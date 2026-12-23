import type Database from 'better-sqlite3';
import type { ConversationExchange } from './types.js';
import {
  hasPassageTables, passageTerms, passageWords, PASSAGE_TARGET_CHARS, PASSAGE_VERSION, splitPassages, termsOfWord,
  type PassageRole, type PassageSpan,
} from './passages.js';
import { foldTerm, heldIn, needlesOf, type Held, type Needles } from './text-match.js';
import { whileUnchanged } from './unchanged.js';

/**
 * Ranking of the default (`both`) conversation search.
 *
 * Two lanes propose turns - the keyword index over passages here, the vectors of the turns in search.ts - and one
 * score, worked out from the text of the turn, orders them: a turn is judged the same whichever lane proposed it.
 *   3.5 x keyword     BM25 of its best passage, as a share of the most this query could score
 *   1.5 x window      share of the query's terms in one passage and the ones next to it
 *   1.4 x word        share of the query's words that are in one passage as they were written
 *   0.9 x project     how fully the query names the turn's project ("memory-bank push blocked")
 *   4.0 x similarity  cosine of the query and the turn's vector
 * The first four are shares (0 to 1) of what the query asks for, not of the best hit: when no turn has the words they
 * are all near 0 and the similarity decides. The weights were fitted (docs/bench/2026-12-22-passages.md).
 */
export const WEIGHT = { keyword: 3.5, window: 1.5, word: 1.4, project: 0.9, similarity: 4 } as const; // configurable-ok: fitted

/** Turns each lane proposes at least. From 25 / 15 to 100 / 60 rank the same (docs/bench/2026-12-22-passages.md). */
export const KEYWORD_POOL = 50; // configurable-ok: measured
export const SEMANTIC_POOL = 30; // configurable-ok: measured

/** Similarity assumed for a turn without a vector: what this model gives two unrelated texts. */
export const UNKNOWN_SIMILARITY = 0.8;

/**
 * English function words are not looked up: in an index of mostly Korean conversations they are rare, so BM25 takes
 * "which" for the most telling word of a question. Korean needs no such list, its particles are in every text.
 */
const FUNCTION_WORDS = new Set((
  'a an the of in on at to for from by with into about as and or but nor so if then than that this these those '
  + 'is are was were be been being am do does did done have has had can could should would will shall may might must '
  + 'i you he she it we they me him her us them my your his its our their there here '
  + 'what which who whom whose when where why how not no any all each some such'
).split(' '));

/** Common terms are not looked up when others are left: what is in a tenth of all passages tells none of them apart. */
const COMMON_SHARE = 0.1; // configurable-ok: measured, 0.05 to 0.2 find the same
const COMMON_MIN_TEXTS = 1000; // Below this a share of the index says nothing about a term. // configurable-ok
export const MIN_LOOKUP_TERMS = 3; // configurable-ok
/** Index entries one lookup reads at most, unless its MIN_LOOKUP_TERMS rarest terms alone have more. */
export const ENTRY_BUDGET = 20_000; // configurable-ok: measured, 10,000 and 40,000 find as much
export const MAX_QUERY_TERMS = 60; // A pasted page as a query. // configurable-ok
/** Most passage texts one lookup goes through to fill the pool (many of them can belong to one long turn). */
export const TEXTS_MAX = 4096; // configurable-ok

/** BM25 as it is used on a passage; the length is counted in characters, so no language is favoured. */
const BM25_K1 = 1.2;
const BM25_B = 0.4;

const compiled = new WeakMap<Database.Database, Map<string, Database.Statement>>();
/** The statement of `sql` on this connection, compiled once. Not for one that is still being iterated. */
export function statement(db: Database.Database, sql: string): Database.Statement {
  let own = compiled.get(db);
  if (!own) compiled.set(db, own = new Map());
  let known = own.get(sql);
  if (!known) own.set(sql, known = db.prepare(sql));
  return known;
}

/** A lookup term of the query. */
interface QueryTerm {
  text: string;
  /** How telling it is in this index (inverse passage frequency). */
  weight: number;
  /** Passage texts it is in. */
  count: number;
  /** Those texts by their ids, one entry per occurrence; undefined for a term this search did not look up (lookUp). */
  texts?: number[];
}

/** A word of the query as it was written. Function words are not among them. */
interface QueryWord {
  text: string;
  weight: number;
  /** The term it begins with (place in SearchQuery.terms), and all its terms; undefined: past MAX_QUERY_TERMS. */
  term: number;
  pieces: Array<number | undefined>;
}

export interface SearchQuery {
  /** As it was asked. */
  query: string;
  terms: QueryTerm[];
  words: QueryWord[];
  /** Sum of the terms' weights, and of the words': the denominators of the shares (1 when there are none). */
  termTotal: number;
  wordTotal: number;
  /** Passage texts in the index. */
  texts: number;
  /** Per project: how fully the query names it (0-1). Projects it does not name are absent (analyzeQuery). */
  projects: Map<string, number>;
  /** The terms, and the words, as they are looked for in a text. */
  termNeedles: Needles;
  wordNeedles: Needles;
  /** By the id of a passage text: the weight of the looked-up terms it holds (lookUp). */
  scores?: Float64Array;
  /** The common terms were looked up as well (lookUpTheRest). */
  isWhole?: boolean;
  /** What was read of the index for this query, by any search: the texts of a term, and turns (outlineTurns). */
  postings: Map<string, number[]>;
  outlines: Map<string, Outline>;
}

/** The rarer something is among `total`, the more it tells (the inverse document frequency of BM25). An index can hold more than there is. */
export const rarity = (total: number, holding: number): number => Math.log(1 + (Math.max(total - holding, 0) + 0.5) / (holding + 0.5));

const sum = <T>(items: Iterable<T>, value: (item: T) => number): number => {
  let total = 0;
  for (const item of items) total += value(item);
  return total;
};

/** The terms of every project name, and how many projects have each. */
const projectNames = (db: Database.Database) => whileUnchanged(db, 'project names', () => {
  const names = new Map<string, Set<string>>();
  const holding = new Map<string, number>();
  for (const project of statement(db, 'SELECT DISTINCT project FROM exchanges').pluck().all() as string[]) {
    // The random id a worktree folder ends with is not a part of the name anyone would say.
    const terms = new Set(passageTerms(project).filter((term) => term.length < 12 || !/\d/.test(term)));
    names.set(project, terms);
    for (const term of terms) holding.set(term, (holding.get(term) ?? 0) + 1);
  }
  return { names, holding };
});

/**
 * How fully the query names each project: the share of the query's project words that are in this project's name,
 * times the share of the name the query has. Words are weighed by how few projects have them, so the path parts all
 * projects share (`-Users-me-Project-`) count for nothing.
 */
function namedProjects(db: Database.Database, terms: readonly string[]): Map<string, number> {
  const { names, holding } = projectNames(db);
  const weightOf = (words: Iterable<string>): number => sum(words, (term) => rarity(names.size, holding.get(term)!));
  const said = terms.filter((term) => holding.has(term));
  return new Map([...names].flatMap(([project, name]): Array<[string, number]> => {
    const hit = weightOf(said.filter((term) => name.has(term)));
    return hit > 0 ? [[project, (hit / weightOf(said)) * (hit / weightOf(name))]] : [];
  }));
}

/** A query as the turns are searched for it: its words, and the projects it names. */
export function analyzeQuery(db: Database.Database, query: string): SearchQuery {
  const q = analyzeWords(db, query);
  if (q.projects.size === 0) q.projects = namedProjects(db, q.terms.map((term) => term.text));
  return q;
}

/** Function words written in capitals among other words are abbreviations ("AS 접수"), except the search operators. */
function abbreviations(query: string): Set<string> {
  if (!/[a-z]|[^\x00-\x7F]/.test(query)) return new Set();
  const capitals = query.match(/(?<![\p{L}\p{N}])[A-Z]{2,}(?![\p{L}\p{N}])/gu) ?? [];
  return new Set(capitals.filter((word) => !['AND', 'OR', 'NOT'].includes(word)).map((word) => word.toLowerCase()));
}

/** How many passage texts there are and, once it has been asked, how many of them hold a term. */
const passageIndex = (db: Database.Database) => whileUnchanged(db, 'passage index', () => ({
  texts: hasPassageTables(db) ? statement(db, 'SELECT count(*) FROM passage_texts').pluck().get() as number : 0,
  holding: new Map<string, number>(),
}));

/** The terms and words of a query with their weights in this index. */
export function analyzeWords(db: Database.Database, query: string): SearchQuery {
  // The last one is kept: a search asks for the facts that go with it as well, and may ask again for more results. Each
  // search looks its terms up itself, the telling ones first, or its answer would depend on the one before it.
  const last = whileUnchanged(db, 'last query', () => new Map<string, SearchQuery>());
  const known = last.get(query);
  if (known) return { ...known, terms: known.terms.map((term) => ({ ...term, texts: undefined })), scores: undefined, isWhole: false };
  const all = [...new Set(passageTerms(query))].slice(0, MAX_QUERY_TERMS);
  const kept = abbreviations(query);
  const telling = all.filter((term) => !FUNCTION_WORDS.has(term) || kept.has(term));
  const { texts, holding } = passageIndex(db);
  const terms = (telling.length > 0 ? telling : all).map((text): QueryTerm => {
    const count = holding.get(text)
      ?? (texts > 0 ? statement(db, 'SELECT count(*) FROM passages_fts WHERE passages_fts MATCH ?').pluck().get(`"${text}"`) as number : 0);
    holding.set(text, count);
    return { text, count, weight: rarity(texts, count) };
  });
  const places = new Map(terms.map((term, t) => [term.text, t]));
  const words = [...new Set(passageWords(query))].flatMap((text): QueryWord[] => {
    const pieces = termsOfWord(text).map((piece) => places.get(piece));
    if (pieces[0] === undefined) return []; // a function word, or past MAX_QUERY_TERMS
    return [{ text, pieces, term: pieces[0], weight: sum(new Set(pieces), (t) => (t === undefined ? 0 : terms[t].weight)) }];
  }).sort((a, b) => a.term - b.term);
  const analyzed: SearchQuery = {
    query, terms, words, texts, projects: new Map(), postings: new Map(), outlines: new Map(),
    termTotal: sum(terms, (term) => term.weight) || 1,
    wordTotal: sum(words, (word) => word.weight) || 1,
    termNeedles: needlesOf(terms.map((term) => term.text), words),
    wordNeedles: needlesOf(words.map((word) => word.text)),
  };
  last.clear();
  last.set(query, analyzed);
  return analyzed;
}

/** The terms worth looking up: rarest first, within the entry budget, without the common ones when enough are left. */
export function lookupTerms({ terms, texts }: Pick<SearchQuery, 'terms' | 'texts'>): QueryTerm[] {
  const common = texts >= COMMON_MIN_TEXTS ? texts * COMMON_SHARE : Infinity;
  const use: QueryTerm[] = [];
  let entries = 0;
  for (const term of terms.filter(({ count }) => count > 0).sort((a, b) => a.count - b.count)) {
    if (use.length >= MIN_LOOKUP_TERMS && (term.count > common || entries + term.count > ENTRY_BUDGET)) break;
    use.push(term);
    entries += term.count;
  }
  return use;
}

/** Read which texts the terms worth looking up are in, and add up what each text holds. */
const lookUp = (db: Database.Database, q: SearchQuery): Float64Array => q.scores ?? lookUpTerms(db, q, lookupTerms(q));

/** Look up the terms that were left out as well, for an answer that is not full without them. False: there are none, or it was done. */
export function lookUpTheRest(db: Database.Database, q: SearchQuery): boolean {
  const all = q.terms.filter(({ count }) => count > 0);
  if (q.isWhole || all.length === lookupTerms(q).length) return false;
  lookUpTerms(db, q, all);
  return q.isWhole = true;
}

function lookUpTerms(db: Database.Database, q: SearchQuery, terms: readonly QueryTerm[]): Float64Array {
  statement(db, 'CREATE VIRTUAL TABLE IF NOT EXISTS temp.passage_terms USING fts5vocab(main, passages_fts, instance)').run();
  const holding = statement(db, 'SELECT doc FROM temp.passage_terms WHERE term = ?').pluck();
  const found = terms.flatMap((term) => {
    const texts = q.postings.get(term.text) ?? holding.all(foldTerm(term.text)) as number[];
    q.postings.set(term.text, texts);
    return texts.length > 0 ? [Object.assign(term, { texts })] : [];
  });
  const scores = new Float64Array(Math.max(0, ...found.map(({ texts }) => texts[texts.length - 1])) + 1);
  for (const { texts, weight } of found) {
    let last = 0;
    for (const text of texts) {
      if (text !== last) scores[text] += weight;
      last = text;
    }
  }
  return q.scores = scores;
}

/**
 * The `want` texts that hold most of the looked-up terms, `among` these or all; of equal ones the newest first. How
 * often a text holds a term and how long it is count for nothing here: with them (BM25) no more is found, and having
 * FTS5 rank its matches takes more than twice as long.
 */
export function bestTexts(scores: Float64Array, want: number, among?: ReadonlySet<number>): number[] {
  let best: number[] = [];
  let least = 0;
  const cut = (): number[] => best.sort((a, b) => scores[b] - scores[a]).slice(0, want);
  for (let text = scores.length - 1; text > 0; text--) {
    if (scores[text] <= least || among?.has(text) === false) continue;
    best.push(text);
    if (best.length < want * 4) continue;
    best = cut();
    least = scores[best[want - 1]];
  }
  return cut();
}

/** Conditions on `exchanges AS e` (" AND ..."), with their parameters. */
export interface RowFilter {
  /** What the caller asked for (dates, agent). */
  clause: string;
  params: readonly string[];
  /** Turns that are never an answer (machine noise); no parameters. They have no passages. */
  exclude: string;
}

/** A turn by its place, `<first line>:<file>`: a growing session is indexed again with the same turn under a new id. */
export const TURN = `e.line_start || ':' || e.archive_path`;
export const fileOf = (turn: string): string => turn.slice(turn.indexOf(':') + 1);

/**
 * The turns with a passage that holds terms of the query, the passage with most of them first, at most `want`.
 *
 * The filter is applied before the cut: when the best passages of the whole index do not fill `want` under it, the
 * lookup is repeated among the passages of the turns that pass, so a date range of a few days is searched as
 * thoroughly as the whole index.
 * A passage text that several turns hold - a prompt sent again, a document pasted twice - proposes the newest of them
 * only, and none when one of them is on the list already; the others follow when nothing else is left to propose.
 * `within`: only the passages with these texts. `truncated`: the lookup stopped at its ceiling before `want` turns
 * were found.
 */
export function keywordTurns(
  db: Database.Database, q: SearchQuery, want: number, filter: RowFilter, within?: ReadonlySet<number>,
): { turns: string[]; truncated: boolean } {
  const scores = lookUp(db, q);
  // CROSS JOIN fixes the order: from the few texts to their turns, never from every row that passes a filter.
  const holders = statement(db, `
    SELECT DISTINCT p.text_id AS text, ${TURN} AS turn
    FROM passages p
    CROSS JOIN passage_owners o ON o.n = p.owner
    CROSS JOIN exchanges e ON e.id = o.exchange_id
    WHERE p.text_id IN (SELECT value FROM json_each(?)) ${filter.clause}
    ORDER BY e.timestamp DESC, e.id
  `);
  let among = within;
  for (let k = Math.min(TEXTS_MAX, want * 4); ;) {
    const texts = bestTexts(scores, k, among);
    const holding = new Map(texts.map((text): [number, string[]] => [text, []]));
    for (const { text, turn } of holders.all(JSON.stringify(texts), ...filter.params) as Array<{ text: number; turn: string }>) {
      holding.get(text)!.push(turn);
    }
    const turns = new Set<string>();
    for (const list of holding.values()) {
      if (list.length > 0 && !list.some((turn) => turns.has(turn))) turns.add(list[0]);
    }
    const all = texts.length < k;
    if (all) for (const list of holding.values()) list.forEach((turn) => turns.add(turn));
    if (all || turns.size >= want) return { turns: [...turns].slice(0, want), truncated: false };
    if (filter.clause && among === within) {
      const passing = statement(db, `
        SELECT p.text_id FROM exchanges e
        CROSS JOIN passage_owners o ON o.exchange_id = e.id
        CROSS JOIN passages p ON p.owner = o.n
        WHERE 1 ${filter.clause}
      `).pluck().all(...filter.params) as number[];
      among = new Set(within ? passing.filter((text) => within.has(text)) : passing);
    } else if (k >= TEXTS_MAX) {
      return { turns: [...turns], truncated: true };
    } else {
      k = Math.min(TEXTS_MAX, k * 4);
    }
  }
}

/** Passage texts that hold most of a query, among which conversations with all its words are looked for. */
const CONCEPT_TEXTS = 300; // configurable-ok

/**
 * The turns with one of the best passages for the query that are in a conversation which can have all its words: one
 * of these turns holds the word in the fewest texts. Any conversation can when a project can have each word in its name.
 */
export function turnsAroundRarestWord(db: Database.Database, q: SearchQuery, want: number, filter: RowFilter): Outline[] {
  const best = new Set(bestTexts(lookUp(db, q), CONCEPT_TEXTS));
  const { holding } = projectNames(db);
  const lists = q.words.flatMap(({ pieces }) => {
    const terms = pieces.flatMap((t) => (t === undefined ? [] : [q.terms[t]]));
    return terms.some(({ text }) => holding.has(text)) ? [] : terms.flatMap(({ count, texts }) => (count === 0 ? [[]] : texts ? [texts] : []));
  });
  const rarest = lists.length > 0 ? lists.reduce((a, b) => (b.length < a.length ? b : a)).filter((text) => best.has(text)) : best;
  const owners = new Set(statement(db, 'SELECT owner FROM passages WHERE text_id IN (SELECT value FROM json_each(?))').pluck().all(JSON.stringify([...best])));
  const files = new Set(keywordTurns(db, q, want, filter, new Set(rarest)).turns.map(fileOf));
  const turnsOf = statement(db, `
    SELECT ${TURN}, o.n FROM exchanges AS e CROSS JOIN passage_owners o ON o.exchange_id = e.id WHERE e.archive_path = ?${filter.clause}${filter.exclude}
  `).raw();
  return outlineTurns(db, q, [...files].flatMap((file) => (turnsOf.all(file, ...filter.params) as Array<[string, number]>)
    .flatMap(([turn, owner]) => (owners.has(owner) ? [turn] : []))));
}

/** What the index tells about a turn without its text being read. */
export interface Outline {
  turn: string;
  id: string;
  project: string;
  timestamp: string;
  lineEnd: number;
  embeddingVersion: number | null;
  /** The same for two turns with the same text. */
  text: string;
  /** matchTurn().words is not above this. */
  most: number;
  /** Whether its messages can hold each word of the query (by its place in SearchQuery.words). */
  maybe: boolean[];
}

/** A passage in one number, the id of its text and its length: a turn has 34 of them, and this is read for 60 turns. */
const LENGTHS = 1000;

/** The outlines of turns, each of its most complete snapshot. A turn that has no passages can hold anything. */
export function outlineTurns(db: Database.Database, q: SearchQuery, turns: readonly string[]): Outline[] {
  lookUp(db, q);
  const read = statement(db, `
    SELECT e.id, e.project, e.timestamp, e.line_end AS lineEnd, e.embedding_version AS embeddingVersion,
      (SELECT json_group_array(p.text_id * ${LENGTHS} + p.char_end - p.char_start) FROM passages p WHERE p.owner = o.n) AS text
    FROM exchanges e LEFT JOIN passage_owners o ON o.exchange_id = e.id AND o.version = ${PASSAGE_VERSION}
    WHERE e.archive_path = ? AND e.line_start = ? ORDER BY e.line_end DESC LIMIT 1
  `);
  const rows = turns.filter((turn) => !q.outlines.has(turn)).flatMap((turn) => {
    const row = read.get(fileOf(turn), parseInt(turn, 10)) as Omit<Outline, 'turn' | 'most' | 'maybe'> | undefined;
    return row ? [{ row, turn, passages: JSON.parse(row.text) as number[] }] : [];
  });
  const textOf = (passage: number): number => Math.floor(passage / LENGTHS);
  const heldBy = heldByTexts(q, rows.flatMap(({ passages }) => passages.map(textOf)));
  for (const { row, turn, passages } of rows) {
    const held = passages.map((passage) => heldBy(textOf(passage)));
    const best = bestOf(sharesOf(q, held, passages.map((passage) => passage % LENGTHS)));
    const isCut = passages.length > 0;
    q.outlines.set(turn, {
      ...row, turn, text: isCut ? row.text : turn,
      // A little more than the sum: the exact score is added up in another order.
      most: isCut ? wordScore(q, best, row.project) + 1e-9 : Infinity,
      maybe: q.words.map((_, w) => !isCut || held.some((own) => own?.shares[w] === 1)),
    });
  }
  return turns.flatMap((turn) => q.outlines.get(turn) ?? []);
}

/** More often than any text holds a term. */
const ANY_NUMBER = 1e9;

/**
 * What each of these texts has at the most, as the index tells it: how often it holds a term is known for the terms
 * that were looked up, and a word whose pieces are all there may be there in one piece.
 */
function heldByTexts({ terms, words, scores }: SearchQuery, texts: readonly number[]): (text: number) => Held | undefined {
  const asked = new Uint8Array(scores!.length);
  for (const text of texts) asked[text] = 1; // one past the end holds none: nothing is written
  const unknown = terms.map(({ count, texts: holding }) => (count > 0 && !holding ? ANY_NUMBER : 0));
  const found = new Map<number, number[]>();
  terms.forEach(({ texts: holding = [] }, t) => {
    for (const text of holding) {
      if (!asked[text]) continue;
      const counts = found.get(text) ?? [...unknown];
      if (counts[t]++ === 0) found.set(text, counts);
    }
  });
  const heldFrom = (counts: number[]): Held => ({
    counts,
    shares: words.map(({ text, pieces }) => {
      const missing = pieces.findIndex((t) => t !== undefined && counts[t] === 0);
      if (missing < 0) return 1;
      return missing === 0 ? 0 : (missing + 1) / text.length;
    }),
  });
  const nothing = unknown.some(Boolean) ? heldFrom(unknown) : undefined;
  const held = new Map([...found].map(([text, counts]) => [text, heldFrom(counts)]));
  return (text) => held.get(text) ?? nothing;
}

const SHARES = ['keyword', 'window', 'word'] as const;
type Shares = Record<(typeof SHARES)[number], number>;

/** The shares of passages that follow each other, by what each of them has: null for one that has nothing. */
function sharesOf(q: SearchQuery, held: ReadonlyArray<Held | undefined>, lengths: readonly number[]): Array<Shares | null> {
  const { terms, words, termTotal, wordTotal } = q;
  return held.map((own, p) => {
    if (!own) return null;
    const length = BM25_K1 * (1 - BM25_B + (BM25_B * lengths[p]) / PASSAGE_TARGET_CHARS);
    const before = held[p - 1]?.counts;
    const after = held[p + 1]?.counts;
    const shares = { keyword: 0, window: 0, word: 0 };
    terms.forEach(({ weight }, t) => {
      const count = own.counts[t];
      if (count > 0) shares.keyword += (weight * count) / (count + length) / termTotal;
      if (count > 0 || before?.[t] || after?.[t]) shares.window += weight / termTotal;
    });
    words.forEach(({ weight }, w) => { shares.word += (weight * own.shares[w]) / wordTotal; });
    return shares;
  });
}
const bestOf = (passages: ReadonlyArray<Shares | null>): Shares =>
  Object.fromEntries(SHARES.map((share) => [share, passages.reduce((most, shares) => Math.max(most, shares?.[share] ?? 0), 0)])) as Shares;
const wordScore = (q: SearchQuery, best: Shares, project: string): number =>
  sum(SHARES, (share) => WEIGHT[share] * best[share]) + WEIGHT.project * (q.projects.get(project) ?? 0);

/** A passage of a turn that holds terms of the query; `score` orders the passages a result shows. */
export interface PassageMatch extends PassageSpan {
  role: PassageRole;
  score: number;
}

export type TurnToRank = Pick<ConversationExchange, 'project' | 'userMessage' | 'assistantMessage'>;

export interface TurnMatch {
  /** See the header; `words` is the score without the similarity. */
  score: number;
  words: number;
  /** The passages that hold terms of the query, best first. */
  passages: PassageMatch[];
}

const ROLES = [['user', 'userMessage'], ['assistant', 'assistantMessage']] as const;

/** Judge one turn against the query. `similarity`: cosine of the query and the turn's vector, when it has one. */
export function matchTurn(q: SearchQuery, turn: TurnToRank, similarity: number = UNKNOWN_SIMILARITY): TurnMatch {
  const passages: PassageMatch[] = [];
  const best = bestOf(ROLES.map(([role, message]) => {
    const spans = splitPassages(turn[message]);
    const held = spans.map(({ start, end }) => heldIn(q.termNeedles, turn[message], start, end));
    const judged = sharesOf(q, held, spans.map(({ start, end }) => end - start));
    judged.forEach((shares, p) => {
      if (!shares) return;
      const beside = Math.max(judged[p - 1]?.keyword ?? 0, judged[p + 1]?.keyword ?? 0);
      passages.push({ role, ...spans[p], score: WEIGHT.keyword * shares.keyword + WEIGHT.word * shares.word + beside });
    });
    return bestOf(judged);
  }));
  const words = wordScore(q, best, turn.project);
  return { words, score: words + WEIGHT.similarity * similarity, passages: passages.sort((a, b) => b.score - a.score) };
}

/** The words of the query (by their place in it) that one of the texts has, particles after them aside. */
export function wordsHeld(q: SearchQuery, ...texts: string[]): number[] {
  const held = texts.map((text) => heldIn(q.wordNeedles, text, 0, text.length));
  return q.words.flatMap((_, w) => (held.some((own) => own && own.counts[w] > 0) ? [w] : []));
}

/** What a turn that holds none of the query's terms (found by meaning alone) has to show: how its answer starts. */
export function openingPassage(turn: TurnToRank): PassageMatch[] {
  const openings = ROLES.flatMap(([role, message]) => splitPassages(turn[message]).slice(0, 1).map((first) => ({ role, ...first, score: 0 })));
  return openings.slice(-1);
}

/**
 * Which passages an answer shows: the best ones of all its turns together, within `budget` characters (the first one
 * whatever its length) - a turn that matched far less than the first one is listed without any. In reading order.
 */
export function choosePassages(turns: ReadonlyArray<{ score: number; passages: readonly PassageMatch[] }>, budget: number): PassageMatch[][] {
  const queue = turns
    .flatMap((turn, i) => turn.passages.map((passage) => ({ i, passage, value: passage.score + turn.score })))
    .sort((a, b) => b.value - a.value);
  const chosen: PassageMatch[][] = turns.map(() => []);
  let used = 0;
  for (const { i, passage } of queue) {
    const length = passage.end - passage.start;
    if (used > 0 && used + length > budget) continue;
    used += length;
    chosen[i].push(passage);
  }
  const order = (passage: PassageMatch): number => (passage.role === 'user' ? 0 : 1);
  return chosen.map((list) => list.sort((a, b) => order(a) - order(b) || a.start - b.start));
}

/** What of a passage is in one message of the transcript: a passage can hold the end of an answer and the beginning of the next. */
export interface PassagePart extends PassageSpan {
  role: PassageRole;
  /** Null when it is not known. */
  line: number | null;
  /** Characters of the whole message, and the weight of the query's terms that are in this part. */
  messageChars: number;
  weight: number;
}

/** These passages of a turn, each by the messages it is in. */
export function partsOf(db: Database.Database, q: SearchQuery, turn: ConversationExchange, passages: readonly PassageMatch[]): PassagePart[][] {
  const stored = statement(db, 'SELECT answers FROM passage_owners WHERE exchange_id = ? AND version = ?').pluck().get(turn.id, PASSAGE_VERSION) as string | null;
  const answers = (JSON.parse(stored || '[]') as Array<[number, number]>).map(([start, line]) => ({ start, line }));
  const messages = { user: [{ start: 0, line: turn.lineStart }], assistant: answers.length > 0 ? answers : [{ start: 0, line: null }] };
  return passages.map((passage) => {
    const { role } = passage;
    const text = role === 'user' ? turn.userMessage : turn.assistantMessage;
    return messages[role].flatMap(({ start: begins, line }, m): PassagePart[] => {
      const ends = messages[role][m + 1]?.start ?? text.length;
      const [start, end] = [Math.max(begins, passage.start), Math.min(ends, passage.end)];
      if (start >= end) return [];
      const held = heldIn(q.termNeedles, text, start, end);
      return [{ role, start, end, line, messageChars: ends - begins, weight: held ? sum(q.terms.filter((_, t) => held.counts[t] > 0), ({ weight }) => weight) : 0 }];
    });
  });
}

/**
 * A message up to this long is read at once; half of the best passages are in prompts many times longer. Measured:
 * without the limit two answers in a hundred more are reached, with half as much text again to read.
 */
const READ_AT_ONCE_CHARS = 4000; // configurable-ok

/**
 * The line a result sends its reader to: the message of the best passage that is in a message short enough to read at
 * once, or of the best passage when none is. `passages`: best first. Null when no line is known.
 */
export function lineToRead(passages: ReadonlyArray<readonly PassagePart[]>): number | null {
  const best = passages.map((parts) => parts.reduce((a, b) => (b.weight > a.weight ? b : a))).filter(({ line }) => line !== null);
  return (best.find(({ messageChars }) => messageChars <= READ_AT_ONCE_CHARS) ?? best[0])?.line ?? null;
}

/** Whether some indexed turn has not been cut into passages yet, so the whole-turn keyword index has to be asked too. */
export const passagesPending = (db: Database.Database): boolean => !hasPassageTables(db) || whileUnchanged(db, 'passages pending', () =>
  statement(db, `
    SELECT EXISTS (SELECT 1 FROM exchanges e WHERE NOT EXISTS (SELECT 1 FROM passage_owners o WHERE o.exchange_id = e.id AND o.version = ?))
  `).pluck().get(PASSAGE_VERSION) === 1);
