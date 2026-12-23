import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { initDatabase } from './db.js';
import { fileIdentity, readJson, replaceFile } from './files.js';
import { syncJudgmentFingerprint } from './import-guard.js';
import { getIndexDir, privateDir } from './paths.js';
import { columnsOf } from './sql.js';
import { FACTS, getSyncDir, metaIn, refusalOf, SYNC_FILES } from './sync-files.js';
import { messageOf } from './text.js';
export { getSyncDir };
/** A temp file older than this is of a run that died while it wrote; a younger one may be another run's. */
const STALE_TMP_MS = 10 * 60 * 1000; // configurable-ok: far longer than an export takes
const recordFile = () => path.join(getIndexDir(), 'state', 'sync-own-export.json');
const digest = (text) => createHash('sha256').update(text).digest('hex');
const contentOf = (body, rows) => ({ sha256: digest(body), bytes: body.length, rows, body });
const linesOf = (body) => new TextDecoder().decode(body).split('\n').filter(Boolean);
const identityOf = (file) => fileIdentity(file)?.whole ?? null;
/** The last export, when its meta.json is the one in the folder. */
function lastExport(folder) {
    try {
        const record = readJson(recordFile());
        const there = metaIn(folder);
        return record && there && record.files && record.meta === there.text ? { record, meta: there.meta } : null;
    }
    catch {
        return null; // a record that cannot be read says nothing, so everything is looked at again
    }
}
const idsUpTo = (db, rowids) => digest(SYNC_FILES.map(({ table }) => db.prepare(`SELECT json_group_array(id) FROM (SELECT id FROM ${table} WHERE rowid <= ? ORDER BY id)`).pluck().get(rowids[table])).join(''));
/**
 * Whether the folder holds what this device exported last and the database still has every row it had then: an import
 * would add nothing, so it need not read the files.
 */
export function ownExportStillInDb(db, folder) {
    const last = lastExport(folder)?.record;
    if (!last || !SYNC_FILES.every(({ table }) => Number.isSafeInteger(last.last_rowids?.[table])))
        return false;
    return SYNC_FILES.every(({ name }) => last.files[name] !== undefined && last.files[name] === identityOf(path.join(folder, name)))
        && db.transaction(() => idsUpTo(db, last.last_rowids))() === last.db_ids;
}
/** The rows of a table as they are now, in the order of their ids: the same rows are the same bytes. */
function read(db, { table, rows, columns, derived = {} }) {
    const there = columnsOf(db, table);
    const members = Object.keys(columns).filter((c) => derived[c] ?? there.includes(c)).map((c) => `'${c}', ${derived[c] ?? c}`);
    // The plus keeps SQLite from walking an index on is_active and sorting whole rows afterwards: twice the time.
    const [body, count] = db.prepare(`
    SELECT CAST(coalesce(group_concat(line, char(10)), '') || char(10) AS BLOB), count(*)
    FROM (SELECT json_object(${members.join(', ')}) AS line FROM ${table} WHERE +(${rows}) ORDER BY id)`).raw().get();
    return contentOf(body, count);
}
/** The lines of a content for which `goes` holds. */
function only(content, goes) {
    const lines = linesOf(content.body).filter(goes);
    return contentOf(Buffer.from(`${lines.join('\n')}\n`), lines.length);
}
/**
 * Leave out the facts an import would refuse, and the relations of those. Judging all facts takes a second, so while
 * the judging code is the same an earlier judgment stands: all of it when no fact changed, and else for the lines that
 * are in the file.
 */
function withoutRefused([facts, domains, categories, relations], last, folder) {
    const rules = syncJudgmentFingerprint();
    const judged_by = rules && digest(`${rules} ${refusalOf}`);
    const before = judged_by !== null && last?.record.judged_by === judged_by ? last : null;
    /** What the last export made of the same content; its file has to be there still. */
    const asBefore = (i, content) => {
        const { name, count } = SYNC_FILES[i];
        if (!before || before.record.judged[i] !== content.sha256 || before.record.files[name] !== identityOf(path.join(folder, name)))
            return null;
        return { ...before.meta.files[name], rows: before.meta[count] };
    };
    let refused = before?.record.refused ?? [];
    let byReason = before?.meta.withheld_facts.by_reason ?? {};
    let going = asBefore(0, facts);
    if (!going) {
        const file = path.join(folder, FACTS.name);
        const old = before && identityOf(file) !== null ? fs.readFileSync(file) : null;
        const accepted = new Set(old && digest(old) === before.meta.files[FACTS.name].sha256 ? linesOf(old) : []);
        refused = [];
        byReason = {};
        going = only(facts, (line) => {
            if (accepted.has(line))
                return true;
            const fact = JSON.parse(line);
            const refusal = refusalOf(fact);
            if (!refusal)
                return true;
            refused.push(fact.id);
            byReason[refusal.reason] = (byReason[refusal.reason] ?? 0) + 1;
            return false;
        });
    }
    const gone = new Set(refused);
    const related = gone.size === 0 ? relations : (isDeepStrictEqual(refused, before?.record.refused) && asBefore(3, relations)) || only(relations, (line) => {
        const { source_fact_id, target_fact_id } = JSON.parse(line);
        return !gone.has(source_fact_id) && !gone.has(target_fact_id);
    });
    return {
        contents: [going, domains, categories, related], withheld: { count: refused.length, by_reason: byReason },
        judgment: { judged: [facts, domains, categories, relations].map(({ sha256 }) => sha256), judged_by, refused },
    };
}
/** Everything the files are made from, at one moment of the database: no line names a row that is not there. */
const collect = (db) => db.transaction(() => {
    const last_rowids = Object.fromEntries(SYNC_FILES.map(({ table }) => [table, db.prepare(`SELECT coalesce(max(rowid), 0) FROM ${table}`).pluck().get()]));
    return { contents: SYNC_FILES.map((file) => read(db, file)), ids: { last_rowids, db_ids: idsUpTo(db, last_rowids) } };
})();
/** Make a file hold its content, whole and in one step, and return what that file is known by. */
function publish(file, { sha256, body }, last, written) {
    const name = path.basename(file);
    const identity = fileIdentity(file);
    const isKnown = identity !== null && last?.record.files[name] === identity.whole && last.meta.files[name].sha256 === sha256;
    if (isKnown || (identity && digest(fs.readFileSync(file)) === sha256))
        return identity.known;
    if (!body)
        throw new Error(`sync-export: ${name} changed during publication`);
    written.push(name);
    return replaceFile(file, body);
}
/** Temp files of runs that died while they wrote. */
function removeOldTempFiles(folder) {
    for (const name of fs.readdirSync(folder).filter((n) => n.endsWith('.tmp'))) {
        const file = path.join(folder, name);
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (stat && Date.now() - stat.mtimeMs > STALE_TMP_MS)
            fs.rmSync(file, { force: true });
    }
}
/**
 * Write the active facts and their ontology into sync/ for the other devices. Only what changed is written, and
 * meta.json last.
 */
export function exportForSync() {
    const folder = getSyncDir();
    const db = initDatabase();
    try {
        removeOldTempFiles(folder);
        const last = lastExport(folder);
        const { contents: all, ids } = collect(db);
        const { contents, withheld, judgment } = withoutRefused(all, last, folder);
        const written = [];
        const left = SYNC_FILES.map(({ name }, i) => publish(path.join(folder, name), contents[i], last, written));
        const meta = {
            exported_at: new Date().toISOString(), hostname: os.hostname(),
            ...Object.fromEntries(SYNC_FILES.map(({ count }, i) => [count, contents[i].rows])),
            files: Object.fromEntries(SYNC_FILES.map(({ name }, i) => [name, { sha256: contents[i].sha256, bytes: contents[i].bytes }])),
            withheld_facts: withheld,
        };
        const there = metaIn(folder);
        const { exported_at, hostname } = meta;
        const isSame = written.length === 0 && there !== null && isDeepStrictEqual({ ...there.meta, exported_at, hostname }, meta);
        const text = isSame ? there.text : JSON.stringify(meta, null, 2);
        if (!isSame) {
            replaceFile(path.join(folder, 'meta.json'), text);
            written.push('meta.json');
        }
        // Whoever writes last looks last: when all is as this export left it, no other one has mixed its files into them.
        const now = SYNC_FILES.map(({ name }) => fileIdentity(path.join(folder, name)));
        if (!now.every((file, i) => file?.known === left[i]) || metaIn(folder)?.text !== text)
            throw new Error('sync-export: the folder changed during publication');
        const files = Object.fromEntries(SYNC_FILES.map(({ name }, i) => [name, now[i].whole]));
        const record = { meta: text, files, ...ids, ...judgment };
        if (!isDeepStrictEqual(record, last?.record)) {
            try {
                privateDir(path.dirname(recordFile()));
                replaceFile(recordFile(), JSON.stringify(record));
            }
            catch (error) {
                console.error('sync-export: could not record this export locally (the next import will read the files in full):', messageOf(error));
            }
        }
        if (!isSame && withheld.count > 0) {
            // Whoever calls is told when the export changed, not at every session end: kinds and numbers, never which.
            const kinds = Object.entries(withheld.by_reason).map(([reason, n]) => `${reason} ${n}`).join(', ');
            console.error(`sync-export: left out ${withheld.count} active fact(s) an import refuses (${kinds})${kinds.includes('secret-')
                ? ' — the credential-shaped ones are still active here: node scripts/redact-secret-facts.mjs lists them, --apply deactivates them' : ''}`);
        }
        return {
            facts: meta.facts_count, domains: meta.domains_count, categories: meta.categories_count, relations: meta.relations_count,
            written, withheld: withheld.count, withheldByReason: withheld.by_reason,
        };
    }
    finally {
        db.close();
    }
}
/** One line for a log, at every session end: what went, what was written, and how much stays here. */
export const describeExport = ({ facts, domains, relations, written, withheld }) => (written.length > 0 ? `${facts} facts, ${domains} domains, ${relations} relations (wrote ${written.join(', ')})` : `unchanged (${facts} facts) — nothing written`)
    + (withheld > 0 ? `; left out ${withheld} active fact(s) an import refuses (by reason: withheld_facts in sync/meta.json)` : '');
