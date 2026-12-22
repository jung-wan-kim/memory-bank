import { OBSERVER_PROMPT_PREFIX, WARMUP_MESSAGE } from './noise.js';
import { LLM_WORKDIR_BASENAME, WORKER_PROMPT_PREFIXES } from './paths.js';
import { IN_LIST } from './row-backup.js';
/**
 * SQL for exchanges that indexing refuses today and that were indexed before it did. Always the sessions of the
 * plugin's own model calls, by their project as isExcludedProject (paths.ts) knows it; the others when asked for.
 */
export function buildPollutionWhere({ legacyPrompts, warmup, observer, alias, prefixes = WORKER_PROMPT_PREFIXES } = {}) {
    const column = (name) => (alias ? `${alias}.${name}` : name);
    const suffix = `-${LLM_WORKDIR_BASENAME}`;
    const clauses = [`${column('project')} = ?`, `substr(${column('project')}, ?) = ?`];
    const params = [LLM_WORKDIR_BASENAME, -suffix.length, suffix];
    // Compared letter by letter: LIKE takes capitals for small ones and % and _ for anything.
    for (const prefix of [...(legacyPrompts ? prefixes : []), ...(observer ? [OBSERVER_PROMPT_PREFIX] : [])]) {
        clauses.push(`substr(${column('user_message')}, 1, ?) = ?`);
        params.push(prefix.length, prefix);
    }
    if (warmup) {
        clauses.push(`(${column('is_sidechain')} = 1 AND ${column('user_message')} = ?)`);
        params.push(WARMUP_MESSAGE);
    }
    return { where: clauses.join(' OR '), params };
}
export function countPollution(db, ids) {
    const count = (table, column) => db.prepare(`SELECT count(*) FROM ${table} WHERE ${column} ${IN_LIST}`).pluck().get(JSON.stringify(ids));
    return { exchanges: count('exchanges', 'id'), toolCalls: count('tool_calls', 'exchange_id'), vectors: count('vec_exchanges_rowids', 'id') };
}
export function pollutedExchanges(db, families) {
    const { where, params } = buildPollutionWhere(families);
    return db.prepare(`SELECT id FROM exchanges WHERE ${where}`).pluck().all(...params);
}
