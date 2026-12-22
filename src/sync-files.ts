import fs from 'node:fs';
import path from 'node:path';
import { instructionLikeReason, syncFactRefusal, type SyncFactRefusal } from './import-guard.js';
import { getIndexDir } from './paths.js';
import { secretRejectReason } from './secret-scan.js';

/**
 * What the folder sync/ holds, for the devices that share it: a file per table with a JSON object per line, and
 * meta.json, which says what the files were when they were written. What a device keeps for itself (vectors, attempts,
 * name keys) is not in them. Versions up to 1.10.0 read and write the same files with fewer columns.
 */

export type Value = string | number | null;
export type Row = Record<string, Value>;

/** What to store for what a line says, or undefined when no row can have that. `now` is the moment of the import. */
type Reading = (said: unknown, now: string) => Value | undefined;

const text: Reading = (said) => (typeof said === 'string' ? said : undefined);
const id: Reading = (said) => (typeof said === 'string' && said.trim() !== '' ? said : undefined);
const count: Reading = (said) => (typeof said === 'number' ? said : 0);
const agent: Reading = (said) => (typeof said === 'string' && /^[\w.-]{1,40}$/.test(said) ? said : undefined);
const optional = (read: Reading, missing: Value = null): Reading => (said, now) => (said ?? null) === null ? missing : read(said, now);

/**
 * A moment, written the way this code writes them all: they are compared as texts. One that has not come yet is now,
 * or its line would stay ahead of everything that is said here.
 */
const moment: Reading = (said, now) => {
  if (typeof said !== 'string') return undefined;
  const at = Date.parse(/(z|[+-]\d\d:?\d\d)$/i.test(said) ? said : `${said.replace(' ', 'T')}Z`);
  return Number.isNaN(at) ? undefined : new Date(Math.min(at, Date.parse(now))).toISOString();
};
/** The first and the last moment of what a sentence was said in. */
const span: Reading = (said, now) => {
  const ends = typeof said === 'string' ? said.split('/').map((end) => moment(end, now)) : [];
  return ends.length === 2 && !ends.includes(undefined) ? ends.join('/') : undefined;
};
/** A JSON list, kept as the text it is: one that cannot be parsed stops everything that reads the row. */
const listOf = (accepts: (item: unknown) => boolean): Reading => (said) => {
  if (typeof said !== 'string') return undefined;
  try {
    const list: unknown = JSON.parse(said);
    return Array.isArray(list) && list.every(accepts) ? said : undefined;
  } catch {
    return undefined;
  }
};
const strings = listOf((item) => typeof item === 'string');
const relationType: Reading = (said) =>
  (['INFLUENCES', 'SUPERSEDES', 'SUPPORTS', 'CONTRADICTS'].includes(said as string) ? said as string : undefined);

export interface SyncFile {
  name: string;
  table: string;
  /** How meta.json calls the number of its lines. */
  count: 'facts_count' | 'domains_count' | 'categories_count' | 'relations_count';
  /** Which rows of the table go into it. */
  rows: string;
  columns: Record<string, Reading>;
  /** Members of a line that are no column of the table: how to read them from the database. */
  derived?: Record<string, string>;
}

export const FACTS: SyncFile = {
  name: 'facts.jsonl', table: 'facts', count: 'facts_count', rows: 'is_active = 1',
  columns: {
    id, fact: text, fact_kr: optional(text), category: optional(text), scope_type: optional(text), scope_project: optional(text),
    source_exchange_ids: optional(strings), created_at: moment, updated_at: moment, consolidated_count: optional(count, 1),
    ontology_category_id: optional(text), coding_agent: optional(agent, 'claude-code'), tags: optional(strings),
    content_at: optional(moment), statement_window: optional(span), review_history: optional(listOf(() => true)),
    reworded_at: optional(moment),
  },
  derived: { reworded_at: '(SELECT max(created_at) FROM fact_revisions WHERE fact_id = facts.id)' },
};
export const DOMAINS: SyncFile = {
  name: 'ontology-domains.jsonl', table: 'ontology_domains', count: 'domains_count', rows: 'true',
  columns: { id, name: text, description: optional(text), created_at: moment },
};
export const CATEGORIES: SyncFile = {
  name: 'ontology-categories.jsonl', table: 'ontology_categories', count: 'categories_count', rows: 'true',
  columns: { id, domain_id: id, name: text, description: optional(text), created_at: moment },
};
export const RELATIONS: SyncFile = {
  name: 'ontology-relations.jsonl', table: 'ontology_relations', count: 'relations_count',
  rows: `source_fact_id <> target_fact_id AND source_fact_id NOT IN (SELECT id FROM facts WHERE is_active IS NOT 1)
         AND target_fact_id NOT IN (SELECT id FROM facts WHERE is_active IS NOT 1)`,
  columns: { id, source_fact_id: id, relation_type: relationType, target_fact_id: id, reasoning: optional(text), created_at: moment },
};
/** In the order they are written; meta.json comes last. */
export const SYNC_FILES = [FACTS, DOMAINS, CATEGORIES, RELATIONS];

/** The row of a line, or null when it is none: no JSON object, or a value in it that no row can have. */
export function rowOf(line: string, file: SyncFile, now: string): Row | null {
  let said: Record<string, unknown> | null;
  try { said = JSON.parse(line); } catch { return null; }
  if (said === null || typeof said !== 'object') return null;
  const row: Record<string, Value | undefined> = {};
  for (const [name, read] of Object.entries(file.columns)) {
    row[name] = read(said[name], now);
    if (row[name] === undefined) return null;
  }
  return row as Row;
}

/**
 * Why a fact is not handed on and not taken over, or null. The export and the import ask the same question, so no
 * device gets lines it refuses at every start. Labels are text that is shown, so they are judged like the sentence.
 */
export function refusalOf(fact: Row): SyncFactRefusal | null {
  const refusal = syncFactRefusal(fact as { fact: Value; category: Value; scope_type: Value });
  if (refusal || !fact.tags) return refusal;
  const secret = secretRejectReason(fact.tags);
  const guard = instructionLikeReason(fact.tags);
  if (secret) return { kind: 'secret', reason: secret };
  return guard ? { kind: 'instruction-like', reason: guard } : null;
}

export interface SyncMeta extends Record<SyncFile['count'], number> {
  exported_at: string;
  hostname: string;
  files: Record<string, { sha256: string; bytes: number }>;
  /** Active facts that are not in the files: how many, and why (never which). */
  withheld_facts: { count: number; by_reason: Record<string, number> };
}

export function getSyncDir(): string {
  const dir = path.join(getIndexDir(), 'sync');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The meta.json in the folder, or null when there is none that can be read. It may be another device's. */
export function metaIn(folder: string): { text: string; meta: Partial<SyncMeta> | null } | null {
  try {
    const text = fs.readFileSync(path.join(folder, 'meta.json'), 'utf8');
    return { text, meta: JSON.parse(text) as Partial<SyncMeta> | null };
  } catch {
    return null;
  }
}

/**
 * The files that are missing or not as long as meta.json says: the folder was read while an export or the program that
 * carries it between devices was still writing. [] when there is no meta.json that says so.
 */
export function syncFilesNotMatchingMeta(folder: string): string[] {
  const files = metaIn(folder)?.meta?.files;
  return SYNC_FILES.map(({ name }) => name).filter((name) => {
    const bytes = files?.[name]?.bytes;
    return typeof bytes === 'number' && fs.statSync(path.join(folder, name), { throwIfNoEntry: false })?.size !== bytes;
  });
}
