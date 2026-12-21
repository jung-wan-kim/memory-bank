import type Database from 'better-sqlite3';
import type { ConversationExchange } from './types.js';
import {
  hasPassageTables, isUnspaced, passageTerms, passageWords, PASSAGE_TARGET_CHARS, PASSAGE_VERSION, roleOfCode,
  splitPassages, termsOfWord, type PassageRole, type PassageSpan,
} from './passages.js';

/**
 * Ranking of the default (`both`) conversation search.
 *
 * Two lanes propose turns - the passage keyword index here, the per-turn vectors in search.ts - and one score
 * orders them. The two lists used to be merged by reciprocal rank, which gave the vector list the same say as
 * the keyword list although it is right far less often (docs/bench/2026-12-22-passages.md).
 *
 * The score is worked out from the text of the turn, not from what a lane said about it, so a turn is judged the
 * same whichever lane proposed it - also one the passage index does not hold yet:
 *   3.5 x keyword     BM25 of its best passage, as a share of the most this query could score
 *   1.5 x window      share of the query's terms in one passage and the ones next to it
 *   1.4 x word        share of the query's words that are in one passage as they were written
 *   0.9 x project     how fully the query names the turn's project ("fde-maker push blocked")
 *   4.0 x similarity  cosine of the query and the turn's vector
 * The first four are shares between 0 and 1 taken against the query, not against the best hit: when no turn has
 * the words (a question in another language) they are all near 0 and the similarity decides. The weights were
 * fitted with 5-fold cross-validation; features about the rest of the conversation added nothing.
 */
const WEIGHT = { keyword: 3.5, window: 1.5, word: 1.4, project: 0.9, similarity: 4 } as const; // configurable-ok: fitted

/** Turns each lane proposes (or `limit`, when that is larger). 60 / 40 and 100 / 60 rank no better, 25 / 15 worse. */
export const KEYWORD_POOL = 40; // configurable-ok: measured
export const SEMANTIC_POOL = 30; // configurable-ok: measured

/** Similarity assumed for a turn without a vector: what this model gives two unrelated texts. */
const UNKNOWN_SIMILARITY = 0.8;

/**
 * English function words are not looked up. In an index of mostly Korean conversations they are rare, so BM25
 * took "which" and "the" for the most telling words of an English question and answered it with whatever
 * English document had been pasted (Hit@10 of English questions over Korean turns: 18% with them, 36% without).
 * Korean needs no such list: its particles and endings are in every text and weigh nothing.
 */
const FUNCTION_WORDS = new Set((
  'a an the of in on at to for from by with into about as and or but nor so if then than that this these those '
  + 'is are was were be been being am do does did done have has had can could should would will shall may might must '
  + 'i you he she it we they me him her us them my your his its our their there here '
  + 'what which who whom whose when where why how not no any all each some such'
).split(' '));

/** Common terms are not looked up when others are left: what is in a tenth of all passages tells none of them apart. */
const COMMON_SHARE = 0.1; // configurable-ok: measured
const COMMON_MIN_TEXTS = 1000; // Below this a share of the index says nothing about a term. // configurable-ok
const MIN_LOOKUP_TERMS = 3; // configurable-ok
/** Index entries one keyword lookup may read (rarest terms first): bounds the time on an index of any size. */
const ENTRY_BUDGET = 20_000; // configurable-ok: measured, 5,000 loses answers
const MAX_QUERY_TERMS = 60; // A pasted page as a query. // configurable-ok
/** Most passage texts one lookup reads to fill the pool (many of them can belong to one long turn). */
export const TEXTS_MAX = 4096; // configurable-ok

/** BM25 as it is used on a passage; the length is counted in characters, so no language is favoured. */
const BM25_K1 = 1.2;
const BM25_B = 0.4;

/** A lookup term of the query. */
interface QueryTerm {
  text: string;
  /** How telling it is in this index (inverse passage frequency). */
  weight: number;
  /** Passages it is in. */
  count: number;
  /** The words of the query that begin with it, each with the weight of all its terms. */
  words: Array<{ text: string; weight: number }>;
}

export interface SearchQuery {
  terms: QueryTerm[];
  /** Sum of the terms' weights, and of the words': the denominators of the shares. */
  termTotal: number;
  wordTotal: number;
  /** The words of the query as they were written, without function words. */
  words: string[];
  /** Passages in the index. */
  texts: number;
  /** Per project: how fully the query names it (0-1). Projects it does not name are absent (analyzeQuery). */
  projects: Map<string, number>;
}

/** What is remembered per connection between searches. */
interface Remembered {
  /** Passages per term, kept while the index stays about the same size. */
  texts: number;
  counts: Map<string, number>;
  /** Changes with every commit, of this connection or of another one. */
  change: string;
  pending?: boolean;
  names?: ProjectNames;
}
const remembered = new WeakMap<Database.Database, Remembered>();
const COUNT_CACHE_MAX = 20_000;

function rememberedOf(db: Database.Database): Remembered {
  const version = db.pragma('data_version', { simple: true }) as number;
  const own = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  const change = `${version}:${own}`;
  let entry = remembered.get(db);
  if (!entry) remembered.set(db, entry = { texts: 0, counts: new Map(), change });
  if (entry.change !== change) {
    entry.change = change;
    entry.pending = undefined;
    entry.names = undefined;
  }
  return entry;
}

/** The rarer something is among `total`, the more it tells (the inverse document frequency of BM25). */
const rarity = (total: number, holding: number): number => Math.log(1 + (total - holding + 0.5) / (holding + 0.5));

function passageCounts(db: Database.Database, terms: readonly string[], texts: number): Map<string, number> {
  const memory = rememberedOf(db);
  if (Math.abs(texts - memory.texts) > memory.texts * 0.02 || memory.counts.size > COUNT_CACHE_MAX) {
    memory.texts = texts;
    memory.counts.clear();
  }
  const count = db.prepare('SELECT count(*) AS n FROM passages_fts WHERE passages_fts MATCH ?');
  const out = new Map<string, number>();
  for (const term of terms) {
    let n = memory.counts.get(term);
    if (n === undefined) {
      n = (count.get(`"${term}"`) as { n: number }).n;
      // Only what is there is remembered: a stale count shifts a weight a little, a stale zero hides a new turn.
      if (n > 0) memory.counts.set(term, n);
    }
    out.set(term, n);
  }
  return out;
}

/** The terms of every project name, and how many projects have each. */
interface ProjectNames {
  terms: Map<string, Set<string>>;
  holding: Map<string, number>;
}

function projectNames(db: Database.Database): ProjectNames {
  const memory = rememberedOf(db);
  if (memory.names) return memory.names;
  const names: ProjectNames = { terms: new Map(), holding: new Map() };
  for (const { project } of db.prepare('SELECT DISTINCT project FROM exchanges').all() as Array<{ project: string }>) {
    // The random id a worktree folder ends with is not a part of the name anyone would say.
    const terms = new Set(passageTerms(project).filter((t) => t.length < 12 || !/\d/.test(t)));
    names.terms.set(project, terms);
    for (const term of terms) names.holding.set(term, (names.holding.get(term) ?? 0) + 1);
  }
  return memory.names = names;
}

/**
 * How fully the query names each project: the share of the query's project words that are in this project's
 * name, times the share of the name the query has. Words are weighed by how few projects have them, so the
 * path parts all projects share (`-Users-me-Project-`) count for nothing.
 */
function namedProjects(db: Database.Database, terms: readonly string[]): Map<string, number> {
  const { terms: names, holding } = projectNames(db);
  const weight = (term: string): number => rarity(names.size, holding.get(term)!);
  const sum = (list: Iterable<string>): number => {
    let total = 0;
    for (const term of list) total += weight(term);
    return total;
  };
  const said = terms.filter((t) => holding.has(t));
  const out = new Map<string, number>();
  if (said.length === 0) return out;
  const all = sum(said);
  for (const [project, name] of names) {
    const hit = said.filter((t) => name.has(t));
    if (hit.length > 0) out.set(project, (sum(hit) / all) * (sum(hit) / sum(name)));
  }
  return out;
}

/** A query as the turns are searched for it: its words, and the projects it names. */
export function analyzeQuery(db: Database.Database, query: string): SearchQuery {
  const words = analyzeWords(db, query);
  return { ...words, projects: namedProjects(db, words.terms.map((term) => term.text)) };
}

/** The terms and words of a query with their weights in this index. */
export function analyzeWords(db: Database.Database, query: string): SearchQuery {
  const all = [...new Set(passageTerms(query))].slice(0, MAX_QUERY_TERMS);
  const telling = all.filter((t) => !FUNCTION_WORDS.has(t));
  const texts = hasPassageTables(db)
    ? (db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM passage_texts').get() as { n: number }).n
    : 0;
  const use = telling.length > 0 ? telling : all;
  const counts = texts > 0 ? passageCounts(db, use, texts) : new Map<string, number>();
  const terms = use.map((text): QueryTerm => {
    const count = counts.get(text) ?? 0;
    return { text, count, weight: rarity(texts, count), words: [] };
  });
  const known = new Map(terms.map((term) => [term.text, term]));
  const words: string[] = [];
  let wordTotal = 0;
  for (const word of new Set(passageWords(query))) {
    const pieces = termsOfWord(word);
    const first = known.get(pieces[0]);
    if (!first) continue; // a function word, or past MAX_QUERY_TERMS
    const weight = [...new Set(pieces)].reduce((sum, piece) => sum + (known.get(piece)?.weight ?? 0), 0);
    first.words.push({ text: word, weight });
    words.push(word);
    wordTotal += weight;
  }
  return {
    terms, words, wordTotal, texts,
    termTotal: terms.reduce((sum, term) => sum + term.weight, 0),
    projects: new Map(),
  };
}

/** The terms worth looking up: rarest first, within the entry budget, without the common ones when enough are left. */
export function lookupTerms(q: SearchQuery): string[] {
  const common = q.texts >= COMMON_MIN_TEXTS ? q.texts * COMMON_SHARE : Infinity;
  const use: string[] = [];
  let entries = 0;
  for (const { text, count } of q.terms.filter((t) => t.count > 0).sort((a, b) => a.count - b.count)) {
    if (use.length >= MIN_LOOKUP_TERMS && (count > common || entries + count > ENTRY_BUDGET)) break;
    use.push(text);
    entries += count;
  }
  return use;
}

/** Conditions on `exchanges AS e` (" AND ..."), with their parameters. */
export interface RowFilter {
  /** What the caller asked for (dates, agent). */
  clause: string;
  params: readonly string[];
  /** Turns that are never an answer (machine noise); no parameters. */
  exclude: string;
}

/**
 * Ids of the turns with a passage that holds the query's terms, best passage first (BM25), at most `want`.
 *
 * The filter is applied before the cut: when the best passages of the whole index do not fill `want` under it,
 * the lookup is repeated among the passages of the turns that pass, so a date range of a few days is searched
 * as thoroughly as the whole index.
 * A passage text that several turns hold - a prompt sent again, a document pasted twice - proposes the newest
 * of them only, and none when one of them is on the list already: ten copies of one text are one answer.
 * `truncated`: the lookup stopped at its ceiling before `want` turns were found.
 */
export function keywordTurns(
  db: Database.Database,
  q: SearchQuery,
  want: number,
  filter: RowFilter = { clause: '', params: [], exclude: '' },
): { ids: string[]; truncated: boolean } {
  const terms = lookupTerms(q);
  if (terms.length === 0) return { ids: [], truncated: false };
  const expression = terms.map((t) => `"${t}"`).join(' OR ');
  // CROSS JOIN fixes the order: from the few texts to their turns, never from every row that passes a filter.
  const holders = db.prepare(`
    SELECT DISTINCT p.text_id AS textId, e.id AS id
    FROM passages p
    CROSS JOIN passage_owners o ON o.n = p.owner
    CROSS JOIN exchanges e ON e.id = o.exchange_id
    WHERE p.text_id IN (SELECT value FROM json_each(?)) ${filter.clause} ${filter.exclude}
    ORDER BY e.timestamp DESC, e.id
  `);
  // Unary plus: the list is a test on each match. Without it SQLite may run the keyword query once per listed text.
  const ranked = (within: boolean, k: number): number[] => db.prepare(`
    SELECT rowid FROM passages_fts WHERE passages_fts MATCH ? ${within ? `AND +rowid IN (
      SELECT p.text_id FROM exchanges e
      CROSS JOIN passage_owners o ON o.exchange_id = e.id
      CROSS JOIN passages p ON p.owner = o.n
      WHERE 1 ${filter.clause}
    )` : ''} ORDER BY rank LIMIT ?
  `).pluck().all(expression, ...(within ? filter.params : []), k) as number[];

  let within = false;
  for (let k = Math.min(TEXTS_MAX, want * 4); ;) {
    const texts = ranked(within, k);
    const turnsOf = new Map<number, string[]>();
    for (const { textId, id } of holders.all(JSON.stringify(texts), ...filter.params) as Array<{ textId: number; id: string }>) {
      const list = turnsOf.get(textId);
      if (list) list.push(id);
      else turnsOf.set(textId, [id]);
    }
    const ids = new Set<string>();
    for (const textId of texts) {
      const turns = turnsOf.get(textId);
      if (!turns || turns.some((id) => ids.has(id))) continue;
      ids.add(turns[0]);
      if (ids.size >= want) break;
    }
    if (ids.size >= want || texts.length < k) return { ids: [...ids], truncated: false };
    if (filter.clause && !within) within = true;
    else if (k >= TEXTS_MAX) return { ids: [...ids], truncated: true };
    else k = Math.min(TEXTS_MAX, k * 4);
  }
}

const normalized = (text: string): string => text.normalize('NFC').toLowerCase();
const WORD_CHAR = /[\p{L}\p{N}]/u;
const isEdge = (c: string | undefined): boolean => c === undefined || !WORD_CHAR.test(c) || isUnspaced(c);

/**
 * Where a normalized text has a term, as passageTerms() would have cut it out of the text: a piece of an
 * unspaced run wherever its characters are next to each other, a word only between its edges.
 */
function* positionsOf(text: string, term: string): Generator<number> {
  const anywhere = isUnspaced(term);
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) {
    if (anywhere || (isEdge(text[at - 1]) && isEdge(text[at + term.length]))) yield at;
  }
}

/**
 * How much of a query word a text has at `at`, where its first term is: all or nothing for a Latin word; for an
 * unspaced one the part of it that is there - Korean changes the end of a word, not its start.
 */
function heldShare(text: string, at: number, word: string): number {
  if (!isUnspaced(word)) return 1;
  let length = 1;
  while (length < word.length && text[at + length] === word[length]) length++;
  return length / word.length;
}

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

/** Judge one turn against the query. `similarity`: cosine of the query and the turn's vector, when it has one. */
export function matchTurn(q: SearchQuery, turn: TurnToRank, similarity: number = UNKNOWN_SIMILARITY): TurnMatch {
  const matches: PassageMatch[] = [];
  const best = { keyword: 0, window: 0, word: 0 };
  for (const [role, message] of [['user', turn.userMessage], ['assistant', turn.assistantMessage]] as const) {
    const passages = splitPassages(message).map((span) => ({ ...span, terms: 0, keyword: 0, window: 0, word: 0 }));
    // The message is searched once per term, not once per passage and term: its passages, normalized, one after
    // the other. `starts[i]` is where the i-th begins.
    const starts: number[] = [];
    let text = '';
    for (const { start, end } of passages) {
      starts.push(text.length);
      text += `${normalized(message.slice(start, end))}\n`;
    }
    for (const term of q.terms) {
      let i = 0, count = 0, credited = -1;
      const shares = term.words.map(() => 0);
      /** Book what was counted in the i-th passage. */
      const close = (): void => {
        if (count === 0) return;
        const passage = passages[i];
        const length = BM25_K1 * (1 - BM25_B + (BM25_B * (passage.end - passage.start)) / PASSAGE_TARGET_CHARS);
        passage.terms++;
        passage.keyword += (term.weight * count) / (count + length) / q.termTotal;
        term.words.forEach((word, w) => { passage.word += (word.weight * shares[w]) / q.wordTotal; });
        for (let near = Math.max(i - 1, credited + 1); near <= i + 1 && near < passages.length; near++) {
          passages[near].window += term.weight / q.termTotal;
        }
        credited = i + 1;
        count = 0;
        shares.fill(0);
      };
      for (const at of positionsOf(text, term.text)) {
        while (i + 1 < starts.length && starts[i + 1] <= at) {
          close();
          i++;
        }
        count++;
        term.words.forEach((word, w) => { shares[w] = Math.max(shares[w], heldShare(text, at, word.text)); });
      }
      close();
    }
    passages.forEach(({ start, end, terms, keyword, window, word }, i) => {
      if (terms === 0) return;
      best.keyword = Math.max(best.keyword, keyword);
      best.window = Math.max(best.window, window);
      best.word = Math.max(best.word, word);
      const near = Math.max(passages[i - 1]?.keyword ?? 0, passages[i + 1]?.keyword ?? 0);
      matches.push({ role, start, end, score: WEIGHT.keyword * keyword + WEIGHT.word * word + near });
    });
  }
  const words = WEIGHT.keyword * best.keyword + WEIGHT.window * best.window + WEIGHT.word * best.word
    + WEIGHT.project * (q.projects.get(turn.project) ?? 0);
  return {
    words,
    score: words + WEIGHT.similarity * similarity,
    passages: matches.sort((a, b) => b.score - a.score),
  };
}

/** The words of the query (as they were written, particles after them aside) that a turn or its project's name has. */
export function wordsHeld(q: SearchQuery, turn: TurnToRank): string[] {
  const texts = [turn.userMessage, turn.assistantMessage, turn.project].map(normalized);
  return q.words.filter((word) => texts.some((text) => !positionsOf(text, word).next().done));
}

/** What a turn that holds none of the query's terms (found by meaning alone) has to show: how its answer starts. */
export function openingPassage(turn: TurnToRank): PassageMatch | undefined {
  for (const [role, message] of [['assistant', turn.assistantMessage], ['user', turn.userMessage]] as const) {
    const first = splitPassages(message)[0];
    if (first) return { role, ...first, score: 0 };
  }
  return undefined;
}

/**
 * Which passages an answer shows: the best ones of all its turns together, within `budget` characters - a turn
 * that matched far less than the first one is listed without any. Measured against a fixed number per turn, the
 * same share of the answers is on the screen with a third fewer characters. Each list is in reading order.
 */
export function choosePassages(
  turns: ReadonlyArray<{ score: number; passages: readonly PassageMatch[] }>,
  budget: number,
): PassageMatch[][] {
  const top = Math.max(...turns.map((t) => t.score));
  const queue = turns
    .flatMap((turn, i) => turn.passages.map((passage) => ({ i, passage, value: passage.score + turn.score - top })))
    .sort((a, b) => b.value - a.value);
  const chosen: PassageMatch[][] = turns.map(() => []);
  let used = 0;
  for (const { i, passage } of queue) {
    const length = passage.end - passage.start;
    if (used > 0 && used + length > budget) continue;
    used += length;
    chosen[i].push(passage);
  }
  const order = (p: PassageMatch): number => (p.role === 'user' ? 0 : 1);
  return chosen.map((list) => list.sort((a, b) => order(a) - order(b) || a.start - b.start));
}

/** Where a stored passage of a turn is: in the turn's message, and on which line of the transcript. */
export interface PassagePlace extends PassageSpan {
  role: PassageRole;
  line: number | null;
}

/** The stored passages of a turn, in order; empty for a turn that is not cut yet. */
export function passagePlaces(db: Database.Database, exchangeId: string): PassagePlace[] {
  if (!hasPassageTables(db)) return [];
  const rows = db.prepare(`
    SELECT p.role, p.char_start AS start, p.char_end AS end, p.line FROM passages p
    JOIN passage_owners o ON o.n = p.owner WHERE o.exchange_id = ? AND o.version = ? ORDER BY p.seq
  `).all(exchangeId, PASSAGE_VERSION) as Array<{ role: number; start: number; end: number; line: number | null }>;
  return rows.map((row) => ({ ...row, role: roleOfCode(row.role) }));
}

/** A message up to this long is read at once; half of the best passages are in prompts many times longer. */
const READ_AT_ONCE_CHARS = 4000; // Measured: a third of the characters read for the same answers. // configurable-ok

/**
 * The line a result sends its reader to: the message of the best passage that is in a message short enough to
 * read at once, or of the best passage when none is. `matches`: best first. Null when no line is known.
 */
export function lineToRead(places: readonly PassagePlace[], matches: readonly PassageMatch[]): number | null {
  const chars = new Map<number, number>();
  for (const { line, start, end } of places) if (line !== null) chars.set(line, (chars.get(line) ?? 0) + end - start);
  const lines = matches.flatMap((m) => places.find((p) => p.role === m.role && p.start === m.start)?.line ?? []);
  return lines.find((line) => chars.get(line)! <= READ_AT_ONCE_CHARS) ?? lines[0] ?? null;
}

/** Whether some indexed turn has not been cut into passages yet, so the whole-turn keyword index has to be asked too. */
export function passagesPending(db: Database.Database): boolean {
  if (!hasPassageTables(db)) return true;
  const memory = rememberedOf(db);
  if (memory.pending === undefined) {
    const { turns, cut } = db.prepare(`
      SELECT (SELECT count(*) FROM exchanges) AS turns, (SELECT count(*) FROM passage_owners WHERE version = ?) AS cut
    `).get(PASSAGE_VERSION) as { turns: number; cut: number };
    memory.pending = cut < turns;
  }
  return memory.pending;
}
