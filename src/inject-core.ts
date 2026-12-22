import { generateEmbedding, queryBaseline } from './embeddings.js';
import { factTextKey } from './fact-text.js';
import { hostSkipReason } from './inject-host-skip.js';
import { knownTo } from './inject-ledger.js';
import { appendInjectLog, pluginVersion, sessionKey, shortId, type InjectLogEntry } from './inject-log.js';
import { formatInjectBlock, PRODUCTION_SELECT_OPTIONS, selectInjectFacts } from './inject-select.js';
import { injectionQuery } from './prompt-gate.js';
import { detectRepeat, formatRepeatContext } from './repeat-detector.js';
import { getSearchDb } from './search.js';
import { messageOf } from './text.js';

/** Looking for an earlier prompt like this one reads every turn vector, and a search cannot be stopped: not begun after this. */
const REPEAT_ELAPSED_BUDGET_MS = 700; // configurable-ok: MEMORY_BANK_REPEAT_DETECT=1 only

/** Who asked, for the log. */
export type InjectRequestMeta = Pick<InjectLogEntry, 'client' | 'entrypoint' | 'fallback_reason' | 'req_id' | 'client_impl'>;

export interface InjectResult {
  /** The block, '' when there is nothing to show. */
  context: string;
  /** What the session's ledger has to say once the block is out. Whoever delivers the block writes it, after that. */
  ledgerKeys: string[];
  /** Nothing is shown because something failed. */
  failed?: boolean;
}

/** What to show with a prompt: facts near it that the session does not know yet. */
export async function computeInjectResult(
  userPrompt: string, project: string, via: 'daemon' | 'fallback', sessionId?: string, meta: InjectRequestMeta = {},
): Promise<InjectResult> {
  const began = Date.now();
  const entry: Partial<InjectLogEntry> = {
    project, prompt_len: userPrompt.length, via, ...meta,
    has_session: Boolean(sessionId), session_key: sessionKey(sessionId), plugin_version: pluginVersion(),
  };
  /** The one way out: every run leaves one line. */
  const end = (status: InjectLogEntry['status'], more: Partial<InjectLogEntry>, result: Partial<InjectResult> = {}): InjectResult => {
    appendInjectLog({ status, ...entry, ...more });
    return { context: '', ledgerKeys: [], ...result };
  };
  const { query, reason } = injectionQuery(userPrompt);
  const skip = reason ?? hostSkipReason(meta);
  if (query === null || skip !== null) return end('skipped', { reason: skip ?? undefined });
  if (query.length !== userPrompt.length) entry.query_len = query.length;
  try {
    const embedding = await generateEmbedding(query, 'query');
    const baseline = await queryBaseline(embedding);
    entry.embed_ms = Date.now() - began;
    const db = getSearchDb();
    const selection = selectInjectFacts(db, embedding, baseline, project, PRODUCTION_SELECT_OPTIONS);
    Object.assign(entry, selection.timings, {
      candidates: selection.candidates, injected: 0,
      search_truncated: selection.searchTruncated || undefined,
      top_margins: selection.topMargins.map((margin) => Math.round(margin * 1000) / 1000),
      gated_ids: selection.gated.map(({ fact }) => shortId(fact.id)),
    });
    if (selection.gated.length === 0) return end('no-match', { duration_ms: Date.now() - began });

    const howKnown = knownTo(sessionId);
    const found = selection.lines.map((line) => ({ ...line, sentence: factTextKey(line.fact) }));
    const fresh: typeof found = [];
    const known = { fact: 0, sentence: 0 };
    for (const line of found) {
      const how = howKnown(line.fact, line.sentence) ?? (fresh.some(({ sentence }) => sentence === line.sentence) ? 'sentence' : null);
      if (how) known[how]++;
      else fresh.push(line);
    }
    Object.assign(entry, { deduped: known.fact, text_deduped: known.sentence });
    if (fresh.length === 0) return end('deduped', { duration_ms: Date.now() - began });

    const { lines, shown } = formatInjectBlock(fresh);
    const injected = fresh.slice(0, shown);
    if (process.env.MEMORY_BANK_REPEAT_DETECT === '1' && Date.now() - began < REPEAT_ELAPSED_BUDGET_MS) {
      const started = Date.now();
      try {
        const repeats = formatRepeatContext(await detectRepeat(query, project, 2, 0.85, { embedding, db }));
        if (repeats) lines.push('', repeats);
      } catch { /* the facts are shown without it */ }
      entry.repeat_ms = Date.now() - started;
    }
    const context = `${lines.join('\n')}\n`;
    const from = (origin: 'vec' | 'rel'): number => injected.filter((line) => line.origin === origin).length;
    return end('injected', {
      injected: shown, from_vec: from('vec'), from_rel: from('rel'), chars: context.length,
      injected_ids: injected.map(({ fact }) => shortId(fact.id)), duration_ms: Date.now() - began,
    }, {
      context,
      // A fact that says the same as a line of the block has been shown with it.
      ledgerKeys: found.filter((line) => injected.some(({ sentence }) => sentence === line.sentence))
        .flatMap(({ fact, sentence }) => [fact.id, sentence]),
    });
  } catch (error) {
    return end('error', { error: messageOf(error).slice(0, 300), duration_ms: Date.now() - began }, { failed: true });
  }
}
