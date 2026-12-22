import type Database from 'better-sqlite3';
import { OBSERVER_PROMPT_PREFIX, WARMUP_MESSAGE } from './noise.js';
import { LLM_WORKDIR_BASENAME, WORKER_PROMPT_PREFIXES } from './paths.js';
import { IN_LIST } from './row-backup.js';

export interface PollutionFamilies {
  /** Sessions of the plugin's own prompts from before they had a folder of their own: they are among those of real projects. */
  legacyPrompts?: boolean;
  /** Agents that were only warmed up, and what another memory plugin observed: isNoiseExchange (noise.ts) as SQL. */
  warmup?: boolean;
  observer?: boolean;
}

/**
 * SQL for exchanges that indexing refuses today and that were indexed before it did. Always the sessions of the
 * plugin's own model calls, by their project as isExcludedProject (paths.ts) knows it; the others when asked for.
 */
export function buildPollutionWhere(
  { legacyPrompts, warmup, observer, alias, prefixes = WORKER_PROMPT_PREFIXES }: PollutionFamilies & { alias?: string; prefixes?: readonly string[] } = {},
): { where: string; params: Array<number | string> } {
  const column = (name: string): string => (alias ? `${alias}.${name}` : name);
  const suffix = `-${LLM_WORKDIR_BASENAME}`;
  const clauses = [`${column('project')} = ?`, `substr(${column('project')}, ?) = ?`];
  const params: Array<number | string> = [LLM_WORKDIR_BASENAME, -suffix.length, suffix];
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

export function countPollution(db: Database.Database, ids: readonly string[]) {
  const count = (table: string, column: string): number =>
    db.prepare(`SELECT count(*) FROM ${table} WHERE ${column} ${IN_LIST}`).pluck().get(JSON.stringify(ids)) as number;
  return { exchanges: count('exchanges', 'id'), toolCalls: count('tool_calls', 'exchange_id'), vectors: count('vec_exchanges_rowids', 'id') };
}

export function pollutedExchanges(db: Database.Database, families: PollutionFamilies): string[] {
  const { where, params } = buildPollutionWhere(families);
  return db.prepare(`SELECT id FROM exchanges WHERE ${where}`).pluck().all(...params) as string[];
}
