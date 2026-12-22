import type Database from 'better-sqlite3';
import { generateEmbedding, initEmbeddings } from './embeddings.js';
import { factVectorDistance, searchFactsForQuery } from './fact-search.js';
import { saidOn } from './fact-text.js';
import { callHaiku, parseJsonResponse } from './llm.js';
import { classifyLlmError, extractStatus, LlmCallError, LlmRefusalError, type LlmErrorClass } from './llm-error-class.js';
import { getRelatedFacts, placesOf } from './ontology-db.js';
import { clipLine, pickRelated, relationOf } from './related-format.js';
import { messageOf } from './text.js';
import type { AvatarResponse, Fact } from './types.js';
import { l2DistanceToSimilarity } from './vectors.js';

const AVATAR_SYSTEM_PROMPT = `You are acting as the user's technical alter ego.
You represent their past engineering decisions, preferences, and patterns.

## Your role
- Answer the question ONLY based on the provided past decisions
- Always cite the specific decision (date and content) that informs your answer
- If you are not confident, say "확인이 필요합니다" (needs verification)
- Be concise and direct

## Output format (JSON only, no markdown wrapper)
{
  "answer": "your response in Korean",
  "confidence": 0.0-1.0,
  "cited_fact_ids": ["fact-id-1", "fact-id-2"]
}

## Confidence guidelines
- 0.9+: direct, explicit past decision found
- 0.7-0.9: inferred from related decisions
- 0.5-0.7: weak inference, needs verification
- below 0.5: not enough information`;

/** One fact can have a hundred neighbours and those thousands of characters: a few of them, cut to this, go to the model. */
const RELATED_PROMPT_CHARS = 400; // configurable-ok
const FACTS_WITH_NEIGHBOURS = 5; // configurable-ok

/**
 * Why there is no answer. The text that comes with it is a notice, which a caller that shows it has to mark as an error.
 * A question the memory holds nothing about has an answer, and no failure.
 */
export type AvatarFailure = 'login' | 'refusal' | LlmErrorClass;
export type AvatarResult = AvatarResponse & { failure?: AvatarFailure };

/** Nobody is logged in, or the key is not accepted, as the API and the program under the SDK say it. To the workers that is an outage, which passes. */
function isLoginFailure(error: unknown): boolean {
  const reason = error instanceof LlmCallError ? error.reason : error;
  return extractStatus(reason) === 401 || /not logged in|please run \/login|invalid (x-)?api[- ]?key|authentication_error/i.test(messageOf(reason));
}

/** What the user is told, and advised: to ask again only when that can help. What the error says stays in the log: it can name addresses and parts of keys. */
function noticeOf(error: unknown): { answer: string; failure: AvatarFailure } {
  const kind = classifyLlmError(error);
  const failure = error instanceof LlmRefusalError ? 'refusal' : isLoginFailure(error) ? 'login' : kind;
  const advice: Record<AvatarFailure, string> = {
    refusal: '모델이 이 요청에 답하기를 거절했습니다. 같은 질문은 다시 해도 같은 결과일 가능성이 큽니다.',
    login: 'Claude 에 로그인되어 있지 않거나 API 키가 받아들여지지 않았습니다. `/login` 으로 로그인(또는 API 키를 설정)한 뒤 다시 물어 주세요 — 기다려서는 해결되지 않습니다.',
    deterministic: '이 요청은 다시 시도해도 같은 이유로 실패합니다.',
    transient: '잠시 후 다시 시도해 주세요.',
    unknown: '잠시 후 다시 시도해 주세요.',
  };
  const mayPass = failure === 'transient' || failure === 'unknown';
  return { failure, answer: `⚠️ LLM 호출이 ${mayPass ? '재시도 후에도 ' : ''}실패해 답변을 생성하지 못했습니다 (${failure === 'refusal' ? kind : failure}). ${advice[failure]}` };
}

/** The facts nearest to the question, and a few neighbours of the first of them: what the model is shown. */
function factsFor(db: Database.Database, question: string, embedding: number[], project: string | null) {
  const { results } = searchFactsForQuery(db, question, embedding, { project, limit: 10, threshold: 0.6, maxCandidates: 50 });
  const shown = new Set(results.map(({ fact }) => fact.id));
  const related: AvatarResponse['relatedDecisions'] = [];
  for (const { fact } of results.slice(0, FACTS_WITH_NEIGHBOURS)) {
    for (const neighbour of pickRelated(getRelatedFacts(db, fact.id, { project })).picked) {
      if (!shown.has(neighbour.fact.id)) related.push({ fact: neighbour.fact, relation: relationOf(neighbour) });
      shown.add(neighbour.fact.id);
    }
  }
  return { nearest: results, related };
}

/**
 * Answer a question from the facts, as the user would. `childEnv`: the settings of the session that asks, for its LLM
 * child; without them this process is that session's own.
 */
export async function askAvatar(
  db: Database.Database, question: string, project?: string, { childEnv = null }: { childEnv?: Readonly<Record<string, string>> | null } = {},
): Promise<AvatarResult> {
  await initEmbeddings();
  const embedding = await generateEmbedding(question, 'query');
  const { nearest, related: relatedDecisions } = factsFor(db, question, embedding, project ?? null);
  const nothing = { sources: [], confidence: 0, relatedDecisions };
  if (nearest.length === 0) return { ...nothing, answer: '관련된 과거 결정을 찾을 수 없습니다. 아직 충분한 기억이 쌓이지 않았습니다.' };

  const facts = [...nearest, ...relatedDecisions].map(({ fact }) => fact);
  const places = placesOf(db, facts);
  const placeOf = ({ id }: Fact) => places.get(id) ?? { domain: 'Unknown', category: 'Unknown' };
  const lineOf = (fact: Fact, how: string, text: string): string =>
    `[ID:${fact.id}] [${placeOf(fact).domain}/${placeOf(fact).category}] [${fact.category}] ${how} "${text}" (date: ${saidOn(fact)})`;
  const prompt = [
    `Question: ${question}`, '', 'Past decisions and knowledge:',
    ...nearest.map(({ fact, distance }) => lineOf(fact, `(relevance:${l2DistanceToSimilarity(distance).toFixed(2)})`, fact.fact)),
    ...relatedDecisions.map(({ fact, relation }) => lineOf(fact, `[relation:${relation}]`, clipLine(fact.fact, RELATED_PROMPT_CHARS))),
  ].join('\n');

  let response: string;
  try {
    response = await callHaiku(AVATAR_SYSTEM_PROMPT, prompt, 1024, { childEnv });
  } catch (error) {
    console.error('ask_avatar: LLM call failed after retries:', error);
    return { ...nothing, ...noticeOf(error) };
  }
  const said = parseJsonResponse<Record<string, unknown>>(response);
  if (typeof said?.answer !== 'string') return { ...nothing, answer: response }; // as it is: there is text, only not in the form asked for
  const { answer, confidence, cited_fact_ids: cited } = said;
  // Only what it was shown can be a source, and what it did not name is none.
  const sources = facts.filter(({ id }) => Array.isArray(cited) && cited.includes(id)).map((fact) => {
    const distance = factVectorDistance(db, fact.id, embedding);
    return { fact, ...placeOf(fact), relevance: distance === null ? 0 : Number(l2DistanceToSimilarity(distance).toFixed(3)) };
  });
  return { answer, sources, confidence: typeof confidence === 'number' && confidence >= 0 && confidence <= 1 ? confidence : 0, relatedDecisions };
}
