import fs from 'node:fs';
import path from 'node:path';
import { instructionLikeReason, syncFactRefusal } from './import-guard.js';
import { getIndexDir, privateDir } from './paths.js';
import { secretRejectReason } from './secret-scan.js';
const text = (said) => (typeof said === 'string' ? said : undefined);
const id = (said) => (typeof said === 'string' && said.trim() !== '' ? said : undefined);
const count = (said) => (typeof said === 'number' ? said : 0);
const agent = (said) => (typeof said === 'string' && /^[\w.-]{1,40}$/.test(said) ? said : undefined);
const optional = (read, missing = null) => (said, now) => (said ?? null) === null ? missing : read(said, now);
/**
 * A moment, written the way this code writes them all: they are compared as texts. One that has not come yet is now,
 * or its line would stay ahead of everything that is said here.
 */
const moment = (said, now) => {
    if (typeof said !== 'string')
        return undefined;
    const at = Date.parse(/(z|[+-]\d\d:?\d\d)$/i.test(said) ? said : `${said.replace(' ', 'T')}Z`);
    return Number.isNaN(at) ? undefined : new Date(Math.min(at, Date.parse(now))).toISOString();
};
/** The first and the last moment of what a sentence was said in. */
const span = (said, now) => {
    const ends = typeof said === 'string' ? said.split('/').map((end) => moment(end, now)) : [];
    return ends.length === 2 && !ends.includes(undefined) ? ends.join('/') : undefined;
};
/** A JSON list, kept as the text it is: one that cannot be parsed stops everything that reads the row. */
const listOf = (accepts) => (said) => {
    if (typeof said !== 'string')
        return undefined;
    try {
        const list = JSON.parse(said);
        return Array.isArray(list) && list.every(accepts) ? said : undefined;
    }
    catch {
        return undefined;
    }
};
const strings = listOf((item) => typeof item === 'string');
const relationType = (said) => (['INFLUENCES', 'SUPERSEDES', 'SUPPORTS', 'CONTRADICTS'].includes(said) ? said : undefined);
export const FACTS = {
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
export const DOMAINS = {
    name: 'ontology-domains.jsonl', table: 'ontology_domains', count: 'domains_count', rows: 'true',
    columns: { id, name: text, description: optional(text), created_at: moment },
};
export const CATEGORIES = {
    name: 'ontology-categories.jsonl', table: 'ontology_categories', count: 'categories_count', rows: 'true',
    columns: { id, domain_id: id, name: text, description: optional(text), created_at: moment },
};
export const RELATIONS = {
    name: 'ontology-relations.jsonl', table: 'ontology_relations', count: 'relations_count',
    rows: `source_fact_id <> target_fact_id AND source_fact_id NOT IN (SELECT id FROM facts WHERE is_active IS NOT 1)
         AND target_fact_id NOT IN (SELECT id FROM facts WHERE is_active IS NOT 1)`,
    columns: { id, source_fact_id: id, relation_type: relationType, target_fact_id: id, reasoning: optional(text), created_at: moment },
};
/** In the order they are written; meta.json comes last. */
export const SYNC_FILES = [FACTS, DOMAINS, CATEGORIES, RELATIONS];
/** The row of a line, or null when it is none: no JSON object, or a value in it that no row can have. */
export function rowOf(line, file, now) {
    let said;
    try {
        said = JSON.parse(line);
    }
    catch {
        return null;
    }
    if (said === null || typeof said !== 'object')
        return null;
    const row = {};
    for (const [name, read] of Object.entries(file.columns)) {
        row[name] = read(said[name], now);
        if (row[name] === undefined)
            return null;
    }
    return row;
}
/**
 * Why a fact is not handed on and not taken over, or null. The export and the import ask the same question, so no
 * device gets lines it refuses at every start. Labels are text that is shown, so they are judged like the sentence.
 */
export function refusalOf(fact) {
    const refusal = syncFactRefusal(fact);
    if (refusal || !fact.tags)
        return refusal;
    const secret = secretRejectReason(fact.tags);
    const guard = instructionLikeReason(fact.tags);
    if (secret)
        return { kind: 'secret', reason: secret };
    return guard ? { kind: 'instruction-like', reason: guard } : null;
}
export const getSyncDir = () => privateDir(path.join(getIndexDir(), 'sync'));
/** The meta.json in the folder, or null when there is none that can be read. It may be another device's. */
export function metaIn(folder) {
    try {
        const text = fs.readFileSync(path.join(folder, 'meta.json'), 'utf8');
        return { text, meta: JSON.parse(text) };
    }
    catch {
        return null;
    }
}
/**
 * The files that are missing or not as long as meta.json says: the folder was read while an export or the program that
 * carries it between devices was still writing. [] when there is no meta.json that says so.
 */
export function syncFilesNotMatchingMeta(folder) {
    const files = metaIn(folder)?.meta?.files;
    return SYNC_FILES.map(({ name }) => name).filter((name) => {
        const bytes = files?.[name]?.bytes;
        return typeof bytes === 'number' && fs.statSync(path.join(folder, name), { throwIfNoEntry: false })?.size !== bytes;
    });
}
