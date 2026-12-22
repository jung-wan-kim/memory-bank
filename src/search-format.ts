import { TEXTS_MAX } from './passage-search.js';
import { clipLine } from './related-format.js';
import type { KnowledgeContext } from './search.js';
import { head, oneLine } from './text.js';
import type { ConversationExchange, MatchedPassage, MultiConceptResult, SearchResult } from './types.js';

/** What the search tools answer, as Markdown and as JSON. */

/** How a search ran: what tells "nothing matched" from "the search was cut short". */
export interface SearchMeta {
  /** The k of the last KNN, how many candidates it returned and how many of them passed the filters. */
  vector?: { k: number; candidates: number; matched: number; truncated: boolean };
  text?: KeywordPass;
}
/** Whether the keyword index was used or every exchange scanned (and why); `partial`: too few turns have every word. */
export interface KeywordPass { path: 'fts' | 'like-scan'; reason?: string; truncated: boolean; partial?: boolean }

export type SearchHit = SearchResult & { summary?: string };

/** What a caller should show with the results: what the search could not look at. */
export function searchNotes({ vector, text }: SearchMeta = {}): string[] {
  const notes: string[] = [];
  if (vector?.truncated) {
    notes.push(
      `Semantic results are incomplete: only the nearest ${vector.candidates} vector candidates could be examined `
      + `(sqlite-vec ceiling) and ${vector.matched} passed the filters — narrow the query or relax the date/agent filter.`
    );
  }
  if (text?.truncated) {
    notes.push(
      `Keyword results are incomplete: only the first ${TEXTS_MAX} keyword matches could be examined, and most of them `
      + 'are machine-generated turns or parts of the same few turns — use more specific words or a narrower date range.'
    );
  }
  if (text?.partial) notes.push('Not every result has every word of the query: too few turns do, so turns with some of them follow.');
  if (text?.path === 'like-scan') notes.push(`Keyword pass ran as a full scan (${text.reason}) — slow on a large index.`);
  return notes;
}

/** Characters of each message a json search result carries: the full exchange is one `read` away. */
export const SEARCH_JSON_MESSAGE_CHARS = 500;

const JSON_READ_HINT =
  `Messages are clipped to ${SEARCH_JSON_MESSAGE_CHARS} characters. Read a full exchange with the read tool: `
  + 'path = exchange.archivePath, startLine = exchange.lineStart, endLine = exchange.lineEnd '
  + '(startLine = endLine = readLine for the message that matched best).';

/** What every json result has: where the exchange is, a clipped look at it, and what matched. */
function resultForJson({ exchange, snippet, passages, readLine }: SearchResult | MultiConceptResult): Record<string, unknown> {
  const clipped = (text: string): string => (text.length <= SEARCH_JSON_MESSAGE_CHARS ? text : `${head(text, SEARCH_JSON_MESSAGE_CHARS)}…`);
  const { id, project, timestamp, codingAgent, archivePath, lineStart, lineEnd } = exchange;
  const userMessage = clipped(exchange.userMessage);
  const assistantMessage = clipped(exchange.assistantMessage);
  return {
    exchange: { id, project, timestamp, codingAgent, archivePath, lineStart, lineEnd, userMessage, assistantMessage },
    clipped: userMessage !== exchange.userMessage || assistantMessage !== exchange.assistantMessage,
    snippet,
    passages: passages?.map(({ role, line, text }) => ({ role, line, text })),
    readLine: readLine ?? undefined,
  };
}

const hitForJson = (hit: SearchHit): Record<string, unknown> =>
  ({ ...resultForJson(hit), similarity: hit.similarity, matchedBy: hit.matchedBy });

export function searchResultsToJson(results: SearchHit[], meta: SearchMeta | undefined, mode: string): string {
  return JSON.stringify({ results: results.map(hitForJson), count: results.length, mode, notes: searchNotes(meta), hint: JSON_READ_HINT });
}

/** `closest`: closestToConcepts(). */
export function multiConceptResultsToJson(results: MultiConceptResult[], concepts: string[], closest: SearchHit[] = []): string {
  return JSON.stringify({
    results: results.map((result) => {
      const { matchedBy, conceptSimilarities, averageSimilarity } = result;
      return { ...resultForJson(result), matchedBy, conceptSimilarities, averageSimilarity };
    }),
    count: results.length,
    concepts,
    ...(closest.length > 0 ? { closest: closest.map(hitForJson) } : {}),
    hint: JSON_READ_HINT,
  });
}

/** Characters of the user's message a result shows: enough to tell what the turn was about. */
const ASKED_CHARS = 80; // configurable-ok

/** The passages on one line each, the ones that follow each other in one message joined: `L131: text`. */
function passageLines(exchange: ConversationExchange, passages: readonly MatchedPassage[]): string[] {
  const lines: string[] = [];
  passages.forEach((passage, i) => {
    const text = oneLine(passage.text);
    const before = passages[i - 1];
    const message = passage.role === 'user' ? exchange.userMessage : exchange.assistantMessage;
    if (before?.role === passage.role && before.line === passage.line && message.slice(before.end, passage.start).trim() === '') {
      lines[lines.length - 1] += ` ${text}`;
    } else {
      lines.push(`${passage.line === null ? passage.role : `L${passage.line}`}: ${text}`);
    }
  });
  return lines;
}

/** What a result shows of its turn - the question, the passages that matched - and where to read on. */
function formatTurn({ exchange, passages = [], readLine }: SearchResult | MultiConceptResult): string {
  const { userMessage, lineStart, lineEnd, archivePath } = exchange;
  const opensWithQuestion = passages[0]?.role === 'user' && passages[0].start === 0;
  const lines = [
    ...(opensWithQuestion ? [] : [`"${clipLine(userMessage, ASKED_CHARS)}"`]),
    ...passageLines(exchange, passages),
    typeof readLine === 'number'
      ? `Lines ${readLine}-${readLine} in ${archivePath} (whole turn: ${lineStart}-${lineEnd})`
      : `Lines ${lineStart}-${lineEnd} in ${archivePath}`,
  ];
  return `${lines.map((line) => `   ${line}\n`).join('')}\n`;
}

/** The day of a turn in UTC, or what is written there when it is no time. */
function dayOf(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? timestamp : date.toISOString().slice(0, 10);
}

/** `[project, date]`, with the agent when it is not Claude Code. */
function origin({ project, timestamp, codingAgent }: ConversationExchange): string {
  const agent = codingAgent && codingAgent !== 'claude-code' ? ` @${codingAgent}` : '';
  return `[${project}, ${dayOf(timestamp)}${agent}]`;
}

/** A keyword match whose exchange has no vector has no similarity: shown as n/a, never as 0%. */
const percent = (value: number): string => (Number.isFinite(value) ? `${Math.round(value * 100)}%` : 'n/a');

function formatHit(hit: SearchHit, number: number): string {
  let match = hit.matchedBy === 'text' ? ' - keyword match' : '';
  if (hit.similarity !== undefined) match = ` - ${percent(hit.similarity)} match${hit.matchedBy === 'both' ? ' (semantic + keyword)' : ''}`;
  const summary = hit.summary && hit.summary.length < 300 ? `   ${hit.summary}\n` : '';
  return `${number}. ${origin(hit.exchange)}${match}\n${summary}${formatTurn(hit)}`;
}

const conversations = (n: number): string => `conversation${n > 1 ? 's' : ''}`;

export async function formatResults(results: SearchHit[], meta?: SearchMeta): Promise<string> {
  const notes = searchNotes(meta).map((note) => `_Note: ${note}_\n`).join('');
  if (results.length === 0) return `No results found.${notes && `\n\n${notes}`}`;
  return `Found ${results.length} relevant ${conversations(results.length)}:\n\n${results.map((hit, i) => formatHit(hit, i + 1)).join('')}${notes}`;
}

/** How a conversation matched every concept; %s: its average similarity to them. */
const CONCEPT_MATCH = {
  keyword: 'every word in one exchange (%s avg semantic)',
  conversation: 'every word in the conversation (%s avg semantic)',
  semantic: '%s avg match',
};

/** `closest`: closestToConcepts(), listed apart. */
export async function formatMultiConceptResults(results: MultiConceptResult[], concepts: string[], closest: SearchHit[] = []): Promise<string> {
  const matching = results.map((result, i) => {
    const how = CONCEPT_MATCH[result.matchedBy ?? 'semantic'].replace('%s', percent(result.averageSimilarity));
    const scores = result.conceptSimilarities.map((similarity, c) => `${concepts[c]}: ${percent(similarity)}`).join(', ');
    return `${i + 1}. ${origin(result.exchange)} - ${how}\n   Concepts: ${scores}\n${formatTurn(result)}`;
  });
  const found = results.length === 0
    ? `No conversations found matching all concepts: ${concepts.join(', ')}`
    : `Found ${results.length} ${conversations(results.length)} matching all concepts [${concepts.join(' + ')}]:\n\n${matching.join('')}`;
  if (closest.length === 0) return found;
  return `${found}${results.length === 0 ? '\n\n' : ''}Closest other conversations (not every concept is in them):\n\n`
    + closest.map((hit, i) => formatHit(hit, results.length + i + 1)).join('');
}

/** The section under a search answer: facts close to the query. */
export function formatKnowledgeContext({ facts }: KnowledgeContext): string {
  if (facts.length === 0) return '';
  const lines = facts.flatMap((fact) => [
    `- **[${fact.domain}/${fact.categoryName}]** ${fact.fact} _(${fact.category}, ${percent(fact.similarity)} relevant)_`,
    ...fact.relatedFacts.map((related) => `  - ${related.relationType}: ${related.fact}`),
    ...(fact.relatedOmitted ? [`  - _…and ${fact.relatedOmitted} more related facts_`] : []),
  ]);
  return `\n---\n**Related Knowledge (from past decisions):**\n\n${lines.join('\n')}\n`;
}
