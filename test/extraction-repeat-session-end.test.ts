import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 같은 세션의 SessionEnd 가 다시 왔을 때 (2026-11-10).
 *
 * SessionEnd 는 같은 세션에 60초 안에 두 번 오는 일이 잦다(실측 840쌍, 간격 중앙 18.8초).
 * 훅 변형의 선점은 확정 마커 위에서도 성공하므로(--resume 으로 교환이 늘어난 세션의
 * 재추출), 첫 실행이 끝난 뒤 온 두 번째 실행은 같은 교환을 통째로 다시 추출한다 —
 * 추출 전 색인이 생긴 뒤로는 그것이 사실 두 벌이 된다.
 *
 * 고정하는 계약: 완료 마커는 교환 수뿐 아니라 문답별 버전을 기억한다.
 * 같은 개수의 답변 교체와 새 문답만 다시 읽는다.
 */

let calls = 0;
const prompts: string[] = [];
const replies: string[] = [];
let onCall: (() => void) | undefined;
let onEmbed: (() => void) | undefined;
vi.mock('../src/llm.js', async (io) => ({
  ...(await io<typeof import('../src/llm.js')>()),
  callHaiku: async (_system: string, prompt: string) => {
    calls++;
    prompts.push(prompt);
    onCall?.();
    if (replies.length) return replies.shift();
    return JSON.stringify([
      { fact: `repeat-probe-${calls}`, category: 'decision', scope_type: 'project', confidence: 0.9 },
    ]);
  },
}));
vi.mock('../src/embeddings.js', async (io) => ({
  ...(await io<typeof import('../src/embeddings.js')>()),
  initEmbeddings: async () => {},
  generateEmbedding: async () => {
    onEmbed?.();
    return new Array(384).fill(0.01);
  },
}));
vi.mock('../src/ontology-classifier.js', async (io) => ({
  ...(await io<typeof import('../src/ontology-classifier.js')>()),
  classifyAndLinkFact: async () => {},
  classifyAndLinkFacts: async () => ({
    classified: 0, deterministic: 0, failed: 0, fallback: 0, transient: 0,
    relations: { judged: 0, created: 0, reverseExisting: 0, siblingSupersedes: 0, reverseSupersedes: 0 },
  }),
}));

const SID = 'S-repeat';
let tmp: string;
let db: import('better-sqlite3').Database;

function addExchange(i: number, user?: string, assistant?: string): void {
  db.prepare(`INSERT INTO exchanges
    (id, project, timestamp, user_message, assistant_message, archive_path, line_start, line_end, session_id, is_sidechain)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(
    `rep-${i}`, '/tmp/rep', `2026-10-01T${String(i).padStart(2, '0')}:00:00.000Z`,
    user ?? `캐시 계층을 Redis 로 둘지 메모리로 둘지 결정해야 합니다. 근거도 알려주세요 (${i})`,
    assistant ?? `Redis 를 권장합니다. 여러 인스턴스가 같은 세션 저장소를 봐야 하기 때문입니다 (${i}).`,
    `/tmp/rep-${i}.jsonl`, 1, 10, SID);
}

const probeFacts = () =>
  (db.prepare("SELECT COUNT(*) AS n FROM facts WHERE fact LIKE 'repeat-probe-%'").get() as { n: number }).n;
const marker = () =>
  db.prepare('SELECT extracted, saved, seen_exchanges FROM extraction_log WHERE session_id = ?').get(SID) as
    { extracted: number; saved: number; seen_exchanges: number | null } | undefined;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-repeat-end-'));
  process.env.MEMORY_BANK_CONFIG_DIR = tmp;
  process.env.MEMORY_BANK_DB_PATH = path.join(tmp, 't.sqlite');
  calls = 0;
  prompts.length = replies.length = 0;
  onCall = onEmbed = undefined;
  const { initDatabase } = await import('../src/db.js');
  db = initDatabase();
});
afterEach(() => {
  try { db.close(); } catch { /* already closed */ }
  delete process.env.MEMORY_BANK_CONFIG_DIR;
  delete process.env.MEMORY_BANK_DB_PATH;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('같은 세션의 SessionEnd 가 다시 왔을 때 (훅 변형)', () => {
  it('새 교환이 없으면 다시 추출하지 않는다 — LLM 호출도 사실도 한 번뿐', async () => {
    addExchange(0); addExchange(1);
    const { runFactExtraction } = await import('../src/fact-extractor.js');

    const first = await runFactExtraction(db, SID, '/tmp/rep');
    expect(first.saved).toBe(1);

    const second = await runFactExtraction(db, SID, '/tmp/rep');
    expect(calls, '같은 교환을 다시 LLM 에 보내면 사실이 두 벌이 된다').toBe(1);
    expect(probeFacts()).toBe(1);
    expect(second.skipped).toBe('no_new_exchanges');
    expect(marker(), '건너뛴 실행은 마커를 건드리지 않는다').toEqual({ extracted: 1, saved: 1, seen_exchanges: 2 });
  });

  it('교환이 늘었으면 추가된 문답만 추출하고 마커의 교환 수를 갱신한다', async () => {
    addExchange(0); addExchange(1);
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    await runFactExtraction(db, SID, '/tmp/rep');

    addExchange(2); // --resume 으로 이어 쓴 세션
    const again = await runFactExtraction(db, SID, '/tmp/rep');
    expect(again.skipped).toBeUndefined();
    expect(calls).toBe(2);
    expect(marker()?.seen_exchanges).toBe(3);
    expect(prompts[1]).not.toContain('Exchange 2');
    expect(prompts[1]).toContain('(2)');
    const row = db.prepare("SELECT source_exchange_ids FROM facts WHERE fact='repeat-probe-2'").get() as { source_exchange_ids: string };
    expect(JSON.parse(row.source_exchange_ids)).toEqual(['rep-2']);
  });

  it.each(['id', 'assistant_message', 'user_message'])('동일 건수로 %s만 달라져도 변경분을 한 번 다시 읽는다', async field => {
    addExchange(0); addExchange(1);
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    replies.push('[]', '[]');
    await runFactExtraction(db, SID, '/tmp/rep');
    if (field === 'id') db.prepare("UPDATE exchanges SET id='rep-new' WHERE id='rep-1'").run();
    if (field === 'assistant_message') db.prepare("UPDATE exchanges SET assistant_message='Use Node 22 from now on.' WHERE id='rep-1'").run();
    if (field === 'user_message') db.prepare("UPDATE exchanges SET user_message='Which runtime should we use?' WHERE id='rep-1'").run();
    expect((await runFactExtraction(db, SID, '/tmp/rep')).skipped).toBeUndefined();
    expect((await runFactExtraction(db, SID, '/tmp/rep')).skipped).toBe('no_new_exchanges');
    expect(calls).toBe(2);
    expect(prompts[1]).not.toContain('(0)');
    expect(marker()).toEqual({ extracted: 0, saved: 0, seen_exchanges: 2 });
  });

  it('기존 건수 마커를 재추출 없이 업그레이드하고 이후 내용 변경을 감지한다', async () => {
    addExchange(0); addExchange(1);
    const { ensureSeenExchangesColumn } = await import('../src/pending-extraction.js');
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    ensureSeenExchangesColumn(db);
    db.prepare("INSERT INTO extraction_log(session_id,processed_at,extracted,saved,seen_exchanges) VALUES(?,datetime('now'),1,1,2)").run(SID);
    expect((await runFactExtraction(db, SID, '/tmp/rep')).skipped).toBe('no_new_exchanges');
    db.prepare("UPDATE exchanges SET assistant_message='An amended response.' WHERE id='rep-1'").run();
    expect((await runFactExtraction(db, SID, '/tmp/rep')).saved).toBe(1);
    expect(calls).toBe(1);
    expect(prompts[0]).toContain('amended response');
    expect(prompts[0]).not.toContain('(0)');
  });

  it.each(['broken', '{"a":[],"b":[]}', '[null]', '[{}]'])('잘못된 추출 결과 %s는 재시도하고 정상 빈 응답은 완료한다', async raw => {
    addExchange(0); addExchange(1);
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    const { EXTRACTION_STATE } = await import('../src/pending-extraction.js');
    replies.push(raw, '[]');
    await expect(runFactExtraction(db, SID, '/tmp/rep')).rejects.toThrow(/invalid extraction/i);
    expect(marker()).toMatchObject({ extracted: EXTRACTION_STATE.RETRIABLE_INTERNAL, saved: 1, seen_exchanges: null });
    expect(probeFacts()).toBe(0);
    expect(await runFactExtraction(db, SID, '/tmp/rep', undefined, { claimVariant: 'worker' })).toEqual({extracted: 0, saved: 0});
    expect((await runFactExtraction(db, SID, '/tmp/rep')).skipped).toBe('no_new_exchanges');
    expect(calls).toBe(2);
  });

  it('수정본의 공급자 오류는 이전 성공 지문을 보존하되 백필에서 다시 처리한다', async () => {
    addExchange(0); addExchange(1);
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    const { EXTRACTION_STATE, pendingExtractionCoreQuery } = await import('../src/pending-extraction.js');
    const { sql, params } = pendingExtractionCoreQuery({ minExchanges: 2, excludeProjects: [], quietMinutes: 0 });
    const pending = () => db.prepare(sql).all(...params);
    const versions = () => db.prepare('SELECT seen_versions FROM extraction_log WHERE session_id=?').pluck().get(SID);
    replies.push('[]');
    await runFactExtraction(db, SID, '/tmp/rep');
    const before = versions();
    expect(pending()).toHaveLength(0);
    db.prepare("UPDATE exchanges SET assistant_message='Use a different cache backend.' WHERE id='rep-1'").run();
    onCall = () => { throw Object.assign(new Error('service unavailable'), { status: 503 }); };
    await expect(runFactExtraction(db, SID, '/tmp/rep')).rejects.toThrow(/service unavailable/);
    expect(pending()).toMatchObject([{ sid: SID }]);
    expect(marker()).toEqual({ extracted: EXTRACTION_STATE.RETRIABLE_INTERNAL, saved: 0, seen_exchanges: 2 });
    expect(versions()).toBe(before);
    onCall = undefined;
    const result = await runFactExtraction(db, SID, '/tmp/rep', undefined, { claimVariant: 'worker' });
    expect(result.saved).toBe(1);
    expect(prompts[2]).toEqual(prompts[1]);
    expect(prompts[2]).toContain('different cache backend');
    expect(prompts[2]).not.toContain('(0)');
    expect(versions()).not.toBe(before);
    expect(pending()).toHaveLength(0);
    expect((await runFactExtraction(db, SID, '/tmp/rep')).skipped).toBe('no_new_exchanges');
  });

  it.each(['excluded', 'other-owner'])('공급자 오류 중 %s 상태로 바뀌면 재시도 마커를 덮어쓰지 않는다', async mode => {
    addExchange(0); addExchange(1);
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    const { EXTRACTION_STATE } = await import('../src/pending-extraction.js');
    const { markSessionExcluded } = await import('../src/session-exclusion.js');
    replies.push('[]');
    await runFactExtraction(db, SID, '/tmp/rep');
    addExchange(2);
    onCall = () => {
      if (mode === 'excluded') markSessionExcluded(db, SID);
      else db.prepare("UPDATE extraction_log SET claim_owner='other' WHERE session_id=?").run(SID);
      throw Object.assign(new Error('service unavailable'), { status: 503 });
    };
    const attempt = runFactExtraction(db, SID, '/tmp/rep');
    if (mode === 'excluded') {
      expect((await attempt).skipped).toBe('excluded_marker');
      expect(marker()?.extracted).toBe(EXTRACTION_STATE.EXCLUDED);
    } else {
      await expect(attempt).rejects.toThrow(/service unavailable/);
      expect(marker()?.extracted).toBe(EXTRACTION_STATE.CLAIMED);
      expect(db.prepare('SELECT claim_owner FROM extraction_log WHERE session_id=?').pluck().get(SID)).toBe('other');
    }
  });

  it('내부 판독 실패 후 공급자 일시 실패는 소모한 예산을 초기화하거나 늘리지 않는다', async () => {
    addExchange(0); addExchange(1);
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    const { EXTRACTION_STATE } = await import('../src/pending-extraction.js');
    replies.push('broken');
    await expect(runFactExtraction(db, SID, '/tmp/rep')).rejects.toThrow(/invalid extraction/i);
    onCall = () => { throw Object.assign(new Error('service unavailable'), { status: 503 }); };
    await expect(runFactExtraction(db, SID, '/tmp/rep', undefined, { claimVariant: 'worker' })).rejects.toThrow(/service unavailable/);
    expect(marker()).toMatchObject({ extracted: EXTRACTION_STATE.RETRIABLE_INTERNAL, saved: 1 });
  });

  it('다음 배치가 실패한 경우 이미 빈 배열로 끝난 배치는 재호출하지 않는다', async () => {
    for (let i = 0; i < 7; i++) addExchange(i);
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    replies.push('[]', 'broken', '[]');
    await expect(runFactExtraction(db, SID, '/tmp/rep')).rejects.toThrow(/invalid extraction/i);
    await runFactExtraction(db, SID, '/tmp/rep', undefined, { claimVariant: 'worker' });
    expect(calls).toBe(3);
    expect(prompts[2]).toEqual(prompts[1]);
    expect(marker()).toEqual({ extracted: 0, saved: 0, seen_exchanges: 7 });
  });

  it('정상 후보가 있는 미커밋 배치는 판독 실패 후 재시도해도 하나만 저장한다', async () => {
    for (let i = 0; i < 7; i++) addExchange(i);
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    const good = JSON.stringify([{ fact: 'repeat-probe-safe', category: 'decision', scope_type: 'project', confidence: 0.91 }]);
    replies.push(good, 'broken', good, '[]');
    await expect(runFactExtraction(db, SID, '/tmp/rep')).rejects.toThrow(/invalid extraction/i);
    expect(probeFacts()).toBe(0);
    await runFactExtraction(db, SID, '/tmp/rep', undefined, { claimVariant: 'worker' });
    expect(probeFacts()).toBe(1);
    const row = db.prepare('SELECT source_exchange_ids FROM facts').get() as { source_exchange_ids: string };
    expect(JSON.parse(row.source_exchange_ids)).toEqual(['rep-0', 'rep-1', 'rep-2', 'rep-3', 'rep-4']);
  });

  it('판독 실패가 반복되면 기존 내부 오류 재시도 예산을 소모한다', async () => {
    addExchange(0); addExchange(1);
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    const { MAX_INTERNAL_RETRIES, EXTRACTION_STATE } = await import('../src/pending-extraction.js');
    for (let i = 0; i < MAX_INTERNAL_RETRIES; i++) {
      replies.push('broken');
      await expect(runFactExtraction(db, SID, '/tmp/rep', undefined, { claimVariant: 'worker' })).rejects.toThrow(/invalid extraction/i);
    }
    expect(marker()?.extracted).toBe(EXTRACTION_STATE.PERMANENT);
    expect((await runFactExtraction(db, SID, '/tmp/rep', undefined, { claimVariant: 'worker' })).skipped).toBe('claim_not_acquired');
    expect(calls).toBe(MAX_INTERNAL_RETRIES);
  });

  it('예산으로 보류한 문답은 성공과 구별하고 같은 종료 이벤트로 예산을 늘리지 않는다', async () => {
    vi.stubEnv('MEMORY_BANK_MAX_EXTRACT_CALLS', '1');
    try {
      for (let i = 0; i < 10; i++) addExchange(i);
      const { runFactExtraction } = await import('../src/fact-extractor.js');
      replies.push('[]', '[]');
      await runFactExtraction(db, SID, '/tmp/rep');
      const row = db.prepare('SELECT seen_versions FROM extraction_log').get() as { seen_versions: string };
      expect(JSON.parse(row.seen_versions).deferred).toHaveLength(5);
      expect(row.seen_versions).not.toContain('Redis');
      expect((await runFactExtraction(db, SID, '/tmp/rep')).skipped).toBe('no_new_exchanges');
      addExchange(10);
      await runFactExtraction(db, SID, '/tmp/rep');
      expect(calls).toBe(2);
      expect(prompts[1]).toContain('(5)');
      expect(prompts[1]).toContain('(7)');
      expect(prompts[1]).toContain('(10)');
      expect(prompts[1]).not.toContain('(4)');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['before', 'model', 'embedding'])('제외 상태를 %s 단계에서 적용하면 후속 호출과 저장을 막는다', async stage => {
    for (let i = 0; i < 7; i++) addExchange(i);
    const { runFactExtraction } = await import('../src/fact-extractor.js');
    const { markSessionExcluded, isSessionExcluded } = await import('../src/session-exclusion.js');
    const mark = () => markSessionExcluded(db, SID);
    if (stage === 'before') mark();
    if (stage === 'model') onCall = mark;
    if (stage === 'embedding') onEmbed = mark;
    expect((await runFactExtraction(db, SID, '/tmp/rep')).skipped).toBe('excluded_marker');
    expect(isSessionExcluded(db, SID)).toBe(true);
    expect((await runFactExtraction(db, SID, '/tmp/rep', undefined, { claimVariant: 'worker' })).skipped).toBe('excluded_marker');
    expect(probeFacts()).toBe(0);
    expect(calls).toBe(stage === 'before' ? 0 : stage === 'model' ? 1 : 2);
  });

  it('실질 교환이 없어 0건으로 끝난 세션도 새 교환이 없으면 다시 돌지 않는다', async () => {
    addExchange(0, 'ok', '네.'); addExchange(1, '/clear', 'Cleared.');
    const { runFactExtraction } = await import('../src/fact-extractor.js');

    const first = await runFactExtraction(db, SID, '/tmp/rep');
    expect(first).toEqual({ extracted: 0, saved: 0 });
    expect(marker()).toEqual({ extracted: 0, saved: 0, seen_exchanges: 2 });

    expect((await runFactExtraction(db, SID, '/tmp/rep')).skipped).toBe('no_new_exchanges');
    expect(calls).toBe(0);
  });

  it('교환 수를 모르는 옛 마커(seen_exchanges 없음) 위에서는 예전처럼 다시 추출한다', async () => {
    addExchange(0); addExchange(1);
    db.prepare('INSERT INTO extraction_log (session_id, processed_at, extracted, saved) VALUES (?, ?, 3, 3)')
      .run(SID, '2026-10-02T00:00:00.000Z');
    const { runFactExtraction } = await import('../src/fact-extractor.js');

    const result = await runFactExtraction(db, SID, '/tmp/rep');
    expect(result.skipped).toBeUndefined();
    expect(calls).toBe(1);
    expect(marker()?.seen_exchanges).toBe(2);
  });

  it('backfill(worker 변형)이 끝낸 세션도 교환 수를 남겨, 뒤이은 SessionEnd 가 다시 추출하지 않는다', async () => {
    addExchange(0); addExchange(1);
    const { runFactExtraction } = await import('../src/fact-extractor.js');

    await runFactExtraction(db, SID, '/tmp/rep', undefined, { claimVariant: 'worker' });
    expect(marker()?.seen_exchanges).toBe(2);
    expect((await runFactExtraction(db, SID, '/tmp/rep')).skipped).toBe('no_new_exchanges');
    expect(calls).toBe(1);
  });
});
