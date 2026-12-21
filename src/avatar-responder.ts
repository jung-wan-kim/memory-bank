import Database from 'better-sqlite3';
import { l2DistanceToSimilarity } from './db.js';
import type { AvatarResponse, Fact, RelationType } from './types.js';
import { callHaiku, parseJsonResponse } from './llm.js';
import { classifyLlmError, extractStatus, LlmCallError, LlmRefusalError } from './llm-error-class.js';
import type { LlmErrorClass } from './llm-error-class.js';
import { generateEmbedding, initEmbeddings } from './embeddings.js';
import { searchFactsForQuery } from './fact-ranking.js';
import { getRelatedFacts, listDomains, listCategories } from './ontology-db.js';
import { pickRelated, clipLine } from './related-format.js';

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

/** Fixed per-neighbour prompt cap covered by the ONT-07 clipping regression. */
const RELATED_PROMPT_CHARS = 400; // configurable-ok

interface AvatarRawResponse {
  answer: string;
  confidence: number;
  cited_fact_ids: string[];
}

/**
 * Why no answer could be generated, when the LLM call failed. Absent on an answer (including "nothing in
 * memory about this"). The `answer` text of a failure is a notice for the user, not an answer — a caller
 * that shows it has to mark it as an error (the MCP tool sets isError).
 */
export type AvatarFailure = 'login' | 'refusal' | LlmErrorClass;

export interface AvatarResult extends AvatarResponse {
  failure?: AvatarFailure;
}

/**
 * A call that failed because nobody is logged in or the key is not accepted: "Not logged in · Please run
 * /login" and "Invalid API key · Please run /login" (what the Claude CLI under the Agent SDK prints), a 401, an
 * authentication_error. Waiting does not fix it. The shared classifier keeps these as 'unknown' / 'transient'
 * on purpose (background workers hold their queue until the login is back) — this is only about what the
 * person asking is told.
 */
function isLoginFailure(error: unknown): boolean {
  const reason = error instanceof LlmCallError ? error.reason : error;
  if (extractStatus(reason) === 401) return true;
  const message = (reason instanceof Error ? reason.message : String(reason)).toLowerCase();
  return /not logged in|please run \/login|invalid (x-)?api[- ]?key|authentication_error/.test(message);
}

export async function askAvatar(
  db: Database.Database,
  question: string,
  project?: string,
  /** `childEnv`: the asking session's settings for the LLM child (null/absent = this process is the session's own). */
  opts: { childEnv?: Readonly<Record<string, string>> | null } = {},
): Promise<AvatarResult> {
  await initEmbeddings();

  const questionEmbedding = await generateEmbedding(question, 'query');
  const scopeProject = project ?? null;

  // Step 1: the 10 facts that answer the question best
  const { results: vectorResults } = searchFactsForQuery(db, question, questionEmbedding, {
    project: scopeProject, limit: 10, threshold: 0.6, maxCandidates: 50,
  });

  if (vectorResults.length === 0) {
    return {
      answer: '관련된 과거 결정을 찾을 수 없습니다. 아직 충분한 기억이 쌓이지 않았습니다.',
      sources: [],
      confidence: 0,
      relatedDecisions: [],
    };
  }

  // Step 2: Gather ontology context for top facts
  const domains = listDomains(db);
  const categories = listCategories(db);

  const domainMap = new Map(domains.map((d) => [d.id, d.name]));
  const categoryMap = new Map(
    categories.map((c) => [c.id, { name: c.name, domainId: c.domain_id }]),
  );

  // Step 3: Expand with 1-hop ontology relations
  const relatedDecisions: Array<{ fact: Fact; relation: RelationType }> = [];
  const expandedFactIds = new Set(vectorResults.map((r) => r.fact.id));

  for (const { fact } of vectorResults.slice(0, 5)) {
    // A few neighbours per fact, the ones that change its reading first: all of them used to go into the
    // prompt in full (one fact has had 106 neighbours, 76K characters).
    // A global seed can have project-specific neighbours in either direction.
    const related = pickRelated(getRelatedFacts(db, fact.id, 1, undefined, undefined, scopeProject)).picked;
    for (const { fact: relFact, relation } of related) {
      if (!expandedFactIds.has(relFact.id)) {
        expandedFactIds.add(relFact.id);
        relatedDecisions.push({ fact: relFact, relation: relation.relation_type });
      }
    }
  }

  // Step 4: Build context for Haiku
  const factContextLines: string[] = [];

  for (const { fact, distance } of vectorResults) {
    const similarity = l2DistanceToSimilarity(distance).toFixed(2);
    const catInfo = fact.ontology_category_id
      ? categoryMap.get(fact.ontology_category_id)
      : undefined;
    const domainName = catInfo ? (domainMap.get(catInfo.domainId) ?? 'Unknown') : 'Unknown';
    const catName = catInfo ? catInfo.name : 'Unknown';

    factContextLines.push(
      `[ID:${fact.id}] [${domainName}/${catName}] [${fact.category}] (relevance:${similarity}) "${fact.fact}" (date: ${fact.created_at.slice(0, 10)})`,
    );
  }

  for (const { fact, relation } of relatedDecisions) {
    const catInfo = fact.ontology_category_id
      ? categoryMap.get(fact.ontology_category_id)
      : undefined;
    const domainName = catInfo ? (domainMap.get(catInfo.domainId) ?? 'Unknown') : 'Unknown';
    const catName = catInfo ? catInfo.name : 'Unknown';

    factContextLines.push(
      `[ID:${fact.id}] [${domainName}/${catName}] [${fact.category}] [relation:${relation}] "${clipLine(fact.fact, RELATED_PROMPT_CHARS)}" (date: ${fact.created_at.slice(0, 10)})`,
    );
  }

  const prompt = [
    `Question: ${question}`,
    '',
    'Past decisions and knowledge:',
    ...factContextLines,
  ].join('\n');

  // Step 5: Call Haiku.
  // callHaiku 는 이제 재시도를 소진하면 throw 한다(빈 응답 포함). 여기는 사용자 대면
  // 경로라 크래시 대신 degrade 하되, **실패를 실패로** 표면화한다 — 예전에는 빈 응답이
  // '응답을 생성할 수 없습니다'라는 정상 답변 형식으로 반환돼 호출 실패와 "답할 근거가
  // 없음"이 구분되지 않았다(fail-loud-no-unapproved-fallback).
  let response: string;
  try {
    response = await callHaiku(AVATAR_SYSTEM_PROMPT, prompt, 1024, { childEnv: opts.childEnv ?? null });
  } catch (error) {
    // 원문 provider 에러는 엔드포인트·토큰 조각 등을 담을 수 있어 사용자 대면 응답에
    // 그대로 싣지 않는다 — 분류만 노출하고 상세는 서버 로그로 (Codex 리뷰 MEDIUM).
    console.error('ask_avatar: LLM call failed after retries:', error);
    const cls = classifyLlmError(error);
    // A refusal or a rejected request is not retried and fails the same way
    // again — "try again later" would be wrong advice for it. So would it be for a
    // missing login: the same question fails the same way until someone logs in.
    const retriable = cls !== 'deterministic';
    const refusal = error instanceof LlmRefusalError;
    const login = !refusal && isLoginFailure(error);
    const advice = refusal
      ? '모델이 이 요청에 답하기를 거절했습니다. 같은 질문은 다시 해도 같은 결과일 가능성이 큽니다.'
      : login
        ? 'Claude 에 로그인되어 있지 않거나 API 키가 받아들여지지 않았습니다. `/login` 으로 로그인(또는 API 키를 설정)한 뒤 다시 물어 주세요 — 기다려서는 해결되지 않습니다.'
        : retriable
          ? '잠시 후 다시 시도해 주세요.'
          : '이 요청은 다시 시도해도 같은 이유로 실패합니다.';
    const failure: AvatarFailure = refusal ? 'refusal' : login ? 'login' : cls;
    // Only retriable failures were retried (callHaiku throws the rest at once).
    return {
      answer: `⚠️ LLM 호출이 ${retriable ? '재시도 후에도 ' : ''}실패해 답변을 생성하지 못했습니다 (${login ? 'login' : cls}). ${advice}`,
      sources: [],
      confidence: 0,
      relatedDecisions,
      failure,
    };
  }
  const parsed = parseJsonResponse<AvatarRawResponse>(response);

  if (!parsed) {
    // 호출은 성공(비어있지 않은 본문)했는데 JSON 이 아님 — 본문을 그대로 보여준다.
    return {
      answer: response,
      sources: [],
      confidence: 0,
      relatedDecisions,
    };
  }

  // Step 6: Build structured sources
  const citedIds = new Set(parsed.cited_fact_ids ?? []);
  const sources: AvatarResponse['sources'] = vectorResults
    .filter((r) => citedIds.size === 0 || citedIds.has(r.fact.id))
    .map(({ fact, distance }) => {
      const catInfo = fact.ontology_category_id
        ? categoryMap.get(fact.ontology_category_id)
        : undefined;
      const domainName = catInfo ? (domainMap.get(catInfo.domainId) ?? 'Unknown') : 'Unknown';
      const catName = catInfo ? catInfo.name : 'Unknown';
      const relevance = parseFloat(l2DistanceToSimilarity(distance).toFixed(3));

      return {
        fact,
        domain: domainName,
        category: catName,
        relevance,
      };
    });

  return {
    answer: parsed.answer,
    sources,
    confidence: Math.min(1, Math.max(0, parsed.confidence ?? 0)),
    relatedDecisions,
  };
}
