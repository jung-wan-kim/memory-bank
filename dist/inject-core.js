import { getSearchDb } from './search.js';
import { generateEmbedding, initEmbeddings, queryBaseline } from './embeddings.js';
import { detectRepeat, formatRepeatContext } from './repeat-detector.js';
import { appendInjectLog, pluginVersion, sessionKey, shortId } from './inject-log.js';
import { loadLedger } from './inject-ledger.js';
import { injectionQuery } from './prompt-gate.js';
import { factTextKey } from './fact-text.js';
import { formatInjectBlock, PRODUCTION_SELECT_OPTIONS, selectInjectFacts } from './inject-select.js';
import { hostSkipReason } from './inject-host-skip.js';
// detectRepeat 는 exchanges 전체(335k) 벡터검색이다. OS 페이지 캐시가 식은 상태에서
// 583~844ms 가 걸려 주입 지연의 대부분을 차지했다(2026-10-03 실측: 데몬 웜 24ms).
// 게다가 cwd 와 슬러그를 비교하던 버그로 2,686회 주입 동안 결과를 한 번도 내지
// 못했다 — 비용만 내고 가치는 0. 비교는 고쳤지만 가치가 측정되기 전까지 기본은 끈다.
// 켜려면 MCP 서버 환경에 MEMORY_BANK_REPEAT_DETECT=1.
// better-sqlite3 는 동기라 시작한 검색을 타이머로 선점할 수 없다(Promise.race 는
// 무효 — Codex 리뷰 지적). 대신 시작 "전" 경과 예산을 확인해 생략한다.
const REPEAT_ELAPSED_BUDGET_MS = 700; // Bound the opt-in scan by the measured latency above. // configurable-ok
function repeatDetectEnabled() {
    return process.env.MEMORY_BANK_REPEAT_DETECT === '1';
}
// hostSkipReason lives in its own import-free module so the hook client can judge the host before it asks the
// daemon (inject-host-skip.ts). Re-exported: this is where the block's own computation applies it.
export { hostSkipReason };
/**
 * Compute the UserPromptSubmit context block for a prompt, WITHOUT recording it
 * in the session ledger (see InjectResult): top-K similar
 * facts gated by the probe baseline, expanded with 1-hop ontology relations,
 * deduped against the session ledger by id and by text. Repeated-prompt
 * detection runs only when MEMORY_BANK_REPEAT_DETECT=1. Returns '' when there
 * is nothing to inject.
 *
 * Shared by BOTH execution paths:
 *  - the warm in-process daemon inside the MCP server (embeddings already
 *    loaded → ~150ms), and
 *  - the cold fallback in scripts/inject-context.js (fresh node process,
 *    ~2.3s dominated by model load) used when no MCP server is running.
 *
 * `via` tags the inject log so the two paths stay distinguishable.
 */
export async function computeInjectResult(userPrompt, project, via, sessionId, meta = {}) {
    const t0 = Date.now();
    const base = {
        project,
        prompt_len: userPrompt?.length ?? 0,
        via,
        client: meta.client || undefined,
        entrypoint: meta.entrypoint || undefined,
        has_session: Boolean(sessionId),
        fallback_reason: meta.fallback_reason || undefined,
        req_id: meta.req_id || undefined,
        client_impl: meta.client_impl === 'native' || meta.client_impl === 'node' ? meta.client_impl : undefined,
        session_key: sessionKey(sessionId),
        plugin_version: pluginVersion(),
    };
    const gate = injectionQuery(userPrompt);
    if (gate.reason !== null) {
        appendInjectLog({ ...base, status: 'skipped', reason: gate.reason });
        return { context: '', ledgerKeys: [] };
    }
    // A host the user turned injection off for (off by default — hostSkipReason): no search, logged like any skip.
    const hostSkip = hostSkipReason(meta);
    if (hostSkip !== null) {
        appendInjectLog({ ...base, status: 'skipped', reason: hostSkip });
        return { context: '', ledgerKeys: [] };
    }
    // Usually the prompt itself; the arguments of an expanded slash command or the
    // text after leading system reminders otherwise (prompt-gate.ts).
    const query = gate.query;
    const queryLen = query.length !== base.prompt_len ? { query_len: query.length } : {};
    const timings = {};
    try {
        let tStage = Date.now();
        await initEmbeddings();
        const embedding = await generateEmbedding(query, 'query');
        const baseline = await queryBaseline(embedding);
        timings.embed_ms = Date.now() - tStage;
        // Cached long-lived handle (file-identity checked) — initDatabase()'s
        // full migration pass per request costs ~38ms and is pure overhead in the
        // warm daemon. NOT closed here: getSearchDb owns its lifecycle.
        const db = getSearchDb();
        {
            const selection = selectInjectFacts(db, embedding, baseline, project, PRODUCTION_SELECT_OPTIONS);
            timings.search_ms = selection.timings.search_ms;
            const candidates = selection.candidates;
            const decision = {
                top_margins: selection.topMargins.map((m) => Math.round(m * 1000) / 1000),
                gated_ids: selection.gated.map((g) => shortId(g.fact.id)),
                ...(selection.searchTruncated ? { search_truncated: true } : {}),
                ...(PRODUCTION_SELECT_OPTIONS.relMargin !== null
                    ? { rel_gated_out: selection.relGatedOut, rel_unscored: selection.relUnscored }
                    : {}),
            };
            if (selection.gated.length === 0) {
                appendInjectLog({
                    ...base, ...queryLen, ...timings, status: 'no-match',
                    candidates, injected: 0, ...decision, duration_ms: Date.now() - t0,
                });
                return { context: '', ledgerKeys: [] };
            }
            timings.related_ms = selection.timings.related_ms;
            // Consolidation can rewrite a fact in place. The text key tells us if
            // this wording was delivered, even when the id or the date stayed put.
            // For older id-only ledgers, keep suppressing unmodified rows.
            const ledger = loadLedger(sessionId);
            // The flat ledger is append-only and shared with the native client.
            // Remember the last delivered wording of *revised* ids only. Otherwise
            // A → B → A would suppress the rollback because A's text key is still
            // present. A sequence keeps the second B distinct from the first B.
            let idOnlyLedger = true;
            const revisions = new Map();
            for (const key of ledger) {
                if (key.startsWith('t:'))
                    idOnlyLedger = false;
                if (!key.startsWith('r:'))
                    continue;
                const match = /^r:(\d+):(t:[0-9a-f]{16}):(.+)$/.exec(key);
                if (match)
                    revisions.set(match[3], { sequence: Number(match[1]), textKey: match[2] });
            }
            const fresh = [];
            const blockTextKeys = new Set();
            let dedupedCount = 0;
            let textDeduped = 0;
            for (const item of selection.lines) {
                const textKey = factTextKey(item.fact);
                const prior = revisions.get(item.fact.id);
                const knownId = ledger.has(item.fact.id);
                const alreadyShown = prior ? prior.textKey === textKey
                    : ledger.has(textKey) || (knownId && idOnlyLedger && !item.fact.content_at && !item.fact.statement_window);
                if (alreadyShown || blockTextKeys.has(textKey)) {
                    if (knownId || prior)
                        dedupedCount++;
                    else
                        textDeduped++;
                    continue;
                }
                blockTextKeys.add(textKey);
                fresh.push({ ...item, textKey });
            }
            if (fresh.length === 0) {
                appendInjectLog({
                    ...base, ...queryLen, ...timings, status: 'deduped',
                    candidates, injected: 0, deduped: dedupedCount,
                    text_deduped: textDeduped, ...decision, duration_ms: Date.now() - t0,
                });
                return { context: '', ledgerKeys: [] };
            }
            const { lines, shown } = formatInjectBlock(fresh);
            const injectedItems = fresh.slice(0, shown);
            const ledgerKeys = injectedItems.flatMap(({ fact, textKey }) => {
                const keys = [fact.id, textKey];
                const prior = revisions.get(fact.id);
                if (prior || ledger.has(fact.id))
                    keys.push(`r:${(prior?.sequence ?? 0) + 1}:${textKey}:${fact.id}`);
                return keys;
            });
            const injectedCount = injectedItems.length;
            const fromRel = injectedItems.filter((item) => item.origin === 'rel').length;
            const fromVec = injectedCount - fromRel;
            // Detect repeated prompts — opt-in (see REPEAT_ELAPSED_BUDGET_MS). 동기
            // sqlite 검색이라 시작 후엔 선점 불가 — 예산을 이미 썼으면 시작 자체를 생략.
            if (repeatDetectEnabled() && Date.now() - t0 < REPEAT_ELAPSED_BUDGET_MS) {
                tStage = Date.now();
                try {
                    const repeats = await detectRepeat(query, project, 2, 0.85, { embedding, db });
                    const repeatCtx = formatRepeatContext(repeats);
                    if (repeatCtx) {
                        lines.push('');
                        lines.push(repeatCtx);
                    }
                }
                catch { /* best-effort */ }
                timings.repeat_ms = Date.now() - tStage;
            }
            const block = lines.join('\n') + '\n';
            appendInjectLog({
                ...base, ...queryLen, ...timings, status: 'injected',
                candidates, injected: injectedCount,
                deduped: dedupedCount, text_deduped: textDeduped,
                from_vec: fromVec, from_rel: fromRel, chars: block.length,
                ...decision, injected_ids: injectedItems.map((item) => shortId(item.fact.id)),
                duration_ms: Date.now() - t0,
            });
            return { context: block, ledgerKeys };
        }
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        appendInjectLog({
            ...base, ...queryLen, ...timings, status: 'error',
            duration_ms: Date.now() - t0, error: message.slice(0, 300),
        });
        return { context: '', ledgerKeys: [], failed: true }; // non-fatal: never disrupt the user's prompt
    }
}
