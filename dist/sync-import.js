import fs from 'node:fs';
import path from 'node:path';
import { initDatabase } from './db.js';
import { filesInSync, noteFilesRead } from './due.js';
import { EMBEDDING_VERSION } from './embedding-version.js';
import { deactivateFact, updateFact } from './fact-db.js';
import { normalizeCategory, ontologyNameRejectReason } from './fact-validity.js';
import { appendJsonLog } from './files.js';
import { instructionLikeReason } from './import-guard.js';
import { createRelation, ontologyNameKey, RelationRefusedError } from './ontology-db.js';
import { canonicalizeProject } from './project-canon.js';
import { hasTable, putRows } from './sql.js';
import { ownExportStillInDb } from './sync-export.js';
import { CATEGORIES, DOMAINS, FACTS, getSyncDir, refusalOf, RELATIONS, rowOf, syncFilesNotMatchingMeta } from './sync-files.js';
import { messageOf, sentenceKey } from './text.js';
import { putVector } from './vectors.js';
/** The confirmations of a fact put it ahead in the block a session starts with, so a line cannot claim just any number. */
export const MAX_IMPORTED_CONSOLIDATED_COUNT = 100; // configurable-ok: no fact has more than half of it
/** What became of the lines. Every line that says something is counted once, unless its row is here already. */
const nothing = () => ({
    newFacts: 0, newDomains: 0, newCategories: 0, newRelations: 0,
    /** Facts here whose sentence was changed later, where the files come from. */
    rewordedFacts: 0,
    /** Lines that are no row at all: torn ones, or with a value no row can have. */
    malformedLines: 0, malformedLinesByFile: {},
    /** Refused by the rules the export has too, and categories of a refused domain. */
    rejectedJunk: 0, rejectedSecrets: 0, rejectedSecretReasons: {},
    rejectedInstructionLike: 0, rejectedInstructionLikeSamples: [],
    /** The same sentence is here under another id. */
    duplicateFacts: 0,
    /** Switched off here and not said again since, but active in the files. */
    inactiveHere: 0,
    /** Could not be embedded or written; the next import tries again. */
    failedFacts: 0, failedFactErrors: [],
    skippedRelations: 0, skippedRelationReasons: {},
    /** Of the new facts: those stored with another category name, another count, or without the category the line names. */
    foldedCategories: 0, clampedCounts: 0, detachedCategoryRefs: 0,
    filesNotMatchingMeta: [],
});
const keyOf = ({ fact, scope_type, scope_project }) => JSON.stringify([sentenceKey(fact), scope_type, scope_project ?? '']);
class FactsHere {
    rows;
    now;
    byId = new Map();
    bySentence = null; // made when a line is not here by its id
    constructor(rows, now) {
        this.rows = rows;
        this.now = now;
        for (const row of rows)
            if (!this.byId.has(row.id))
                this.byId.set(row.id, row);
    }
    static read = (db) => db.prepare(`
    SELECT id, fact, scope_type, scope_project, is_active, updated_at,
           coalesce((SELECT max(created_at) FROM fact_revisions WHERE fact_id = facts.id), created_at) AS worded_at FROM facts
    UNION ALL
    SELECT f.id, previous_fact, scope_type, scope_project, 0, r.created_at, r.created_at FROM fact_revisions r JOIN facts f ON f.id = fact_id`).all();
    get = (id) => this.byId.get(id);
    link(row) {
        const alike = this.bySentence.get(keyOf(row));
        if (alike)
            alike.push(row);
        else
            this.bySentence.set(keyOf(row), [row]);
    }
    /** The active fact with the sentence of this line, or else the one that was switched off last. */
    twinOf(line) {
        if (!this.bySentence) {
            this.bySentence = new Map();
            for (const row of this.rows)
                this.link(row);
        }
        const rank = (row) => `${row.is_active}${row.updated_at}`;
        return this.bySentence.get(keyOf(line))?.reduce((a, b) => (rank(a) < rank(b) ? b : a));
    }
    find(line) {
        const id = line.id;
        const same = this.byId.get(id);
        if (same?.is_active === 0)
            return { is: 'off', id };
        const at = line.reworded_at; // a moment that has not come yet says nothing about which wording is the later one
        if (same && (line.fact === same.fact || at === null || at <= same.worded_at || at >= this.now))
            return { is: 'here', id };
        const twin = this.twinOf(line);
        const saidAt = line.statement_window?.split('/')[1] ?? line.content_at ?? at ?? line.created_at;
        if (twin?.is_active === 0 && saidAt <= twin.updated_at)
            return { is: 'off', id: same ? id : twin.id };
        if (same)
            return { is: 'reworded', id };
        return twin?.is_active ? { is: 'duplicate', id: twin.id } : { is: 'new', id };
    }
    /** The sentence of this line is here now. */
    add(line) {
        const before = this.byId.get(line.id);
        if (before) {
            for (const [row, updated_at] of [[this.twinOf(line), this.now], [before, line.reworded_at]])
                if (row?.is_active)
                    Object.assign(row, { is_active: 0, updated_at });
        }
        const row = { ...line, is_active: 1, worded_at: line.reworded_at ?? line.created_at };
        this.byId.set(row.id, row);
        this.rows.push(row);
        if (this.bySentence)
            this.link(row);
    }
}
function insert(db, table, row) {
    const names = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map((name) => `:${name}`).join(', ')})`).run(row);
}
const confirmationsOf = ({ consolidated_count: said }) => (Number.isInteger(said) && Number(said) >= 1 ? Math.min(Number(said), MAX_IMPORTED_CONSOLIDATED_COUNT) : 1);
/** One import: names, then facts, then the relations between them. */
class Intake {
    db;
    folder;
    result;
    now = new Date().toISOString();
    /** The facts here, and what the database was when they were read: it is asked again before each write. */
    facts;
    seen;
    /** For each fact in the files: which one here that is, and whether it has another sentence here, or why there is none. */
    placed = new Map();
    constructor(db, folder, result) {
        this.db = db;
        this.folder = folder;
        this.result = result;
        this.seen = this.state();
        this.facts = new FactsHere(FactsHere.read(db), this.now);
    }
    /** Changes with every write, by whichever process. */
    state = () => this.db.prepare(`SELECT data_version || '/' || total_changes() FROM pragma_data_version`).pluck().get();
    count(by, what) {
        const counts = this.result[by];
        counts[what] = (counts[what] ?? 0) + 1;
    }
    unreadable(file) {
        this.result.malformedLines++;
        this.count('malformedLinesByFile', file.name);
    }
    refuse(label, { kind, reason }) {
        const { result } = this;
        if (kind === 'validity')
            result.rejectedJunk++;
        else if (kind === 'secret') {
            result.rejectedSecrets++;
            this.count('rejectedSecretReasons', reason);
        }
        else if (++result.rejectedInstructionLike <= 5)
            result.rejectedInstructionLikeSamples.push(`${label}: ${reason}`);
    }
    *rowsIn(file) {
        const from = path.join(this.folder, file.name);
        if (!fs.existsSync(from))
            return;
        for (const line of fs.readFileSync(from, 'utf8').split('\n')) {
            if (line.trim() === '')
                continue;
            const row = rowOf(line, file, this.now);
            if (row)
                yield row;
            else
                this.unreadable(file);
        }
    }
    /**
     * The domains, or the categories in `domains`. A name that is here already, or that was merged into another one here,
     * means that row: it does not come back beside it.
     */
    takeNames(file, domains) {
        const { db, result } = this;
        const rows = db.prepare(`SELECT * FROM ${file.table} ORDER BY created_at DESC, id DESC`).all();
        const places = new Map(rows.map(({ id }) => [id, id]));
        if (domains && hasTable(db, 'category_merge_log')) {
            const merges = db.prepare('SELECT source_id, target_id FROM category_merge_log ORDER BY rowid DESC').raw().all();
            for (const [from, into] of merges)
                if (!places.has(from) && places.has(into))
                    places.set(from, places.get(into));
        }
        const nameOf = (name, domain = null) => `${domain ?? ''}\n${ontologyNameKey(name)}`;
        let byName = null;
        for (const row of this.rowsIn(file)) {
            const id = row.id;
            if (places.has(id))
                continue;
            const domain = domains?.get(row.domain_id);
            const junk = domain === null ? 'refused domain' : ontologyNameRejectReason(row.name);
            const guard = junk ? null : instructionLikeReason(row.name);
            if (junk ?? guard) {
                this.refuse(`${domains ? 'category' : 'domain'} ${id}`, junk ? { kind: 'validity', reason: junk } : { kind: 'instruction-like', reason: guard });
                places.set(id, null);
            }
            else if (domains && !domain)
                this.unreadable(file);
            else {
                byName ??= new Map(rows.map((r) => [nameOf(r.name, r.domain_id), r.id])); // the oldest of each name
                const name = nameOf(row.name, domain);
                if (!byName.has(name)) {
                    insert(db, file.table, domain ? { ...row, domain_id: domain } : row);
                    byName.set(name, id);
                    result[domains ? 'newCategories' : 'newDomains']++;
                }
                places.set(id, byName.get(name));
            }
        }
        return places;
    }
    store(line, category, embedding, embeddingKr) {
        const { db } = this;
        // Asked again: another import may have been faster while the sentence was embedded.
        const rows = this.state() === this.seen ? null : FactsHere.read(db);
        const facts = rows ? new FactsHere(rows, this.now) : this.facts;
        const found = facts.find(line);
        const { id, reworded_at, ...columns } = line;
        if (found.is === 'new') {
            insert(db, 'facts', {
                id, ...columns, category: normalizeCategory(line.category).category, consolidated_count: confirmationsOf(line), ontology_category_id: category,
                embedding: Buffer.from(new Float32Array(embedding).buffer), embedding_version: EMBEDDING_VERSION,
            });
            putVector(db, 'vec_facts', id, embedding);
            if (embeddingKr)
                putVector(db, 'vec_facts_kr', id, embeddingKr);
        }
        else if (found.is === 'reworded') {
            const twin = facts.twinOf(line);
            if (twin?.is_active)
                deactivateFact(db, twin.id);
            // As where it was changed: at that moment, and with no category and no relation that was judged for the old sentence.
            updateFact(db, id, {
                fact: line.fact, reason: 'reworded on another device', at: reworded_at,
                embedding, fact_kr: line.fact_kr, embedding_kr: embeddingKr,
            });
            db.prepare(`UPDATE facts SET updated_at = :updated_at, content_at = :content_at, statement_window = :statement_window,
                  ontology_category_id = NULL, ontology_attempts = 0 WHERE id = :id`).run(line);
            db.prepare(`DELETE FROM ontology_relations WHERE (source_fact_id = :id OR target_fact_id = :id) AND relation_type <> 'SUPERSEDES'`).run(line);
        }
        // Its sentence is from elsewhere, and so are the turns it names.
        if (found.is === 'new' || found.is === 'reworded')
            putRows(db, 'fact_origins', { fact_id: id, origin: 'sync-import', recorded_at: this.now });
        return { found, rows, seen: this.state() };
    }
    async takeFacts(categories) {
        const { db, placed, result } = this;
        const store = db.transaction((...given) => this.store(...given));
        let model = null;
        const sentences = new Map();
        for (const line of this.rowsIn(FACTS)) {
            const id = line.id;
            if (sentences.has(id)) {
                if (sentences.get(id) === line.fact)
                    result.duplicateFacts++;
                else
                    this.unreadable(FACTS);
                continue;
            }
            sentences.set(id, line.fact);
            if (line.scope_project)
                line.scope_project = canonicalizeProject(db, line.scope_project);
            let found = this.facts.find(line);
            if (found.is === 'new' || found.is === 'reworded') {
                const refusal = refusalOf(line);
                if (refusal) {
                    this.refuse(id, refusal);
                    placed.set(id, { reason: 'endpoint-refused' });
                    continue;
                }
                if (!model) { // loaded when there is something to embed: that takes longer than all the rest
                    model = await import('./embeddings.js');
                    await model.initEmbeddings();
                }
                const category = categories.get(line.ontology_category_id) ?? null;
                try {
                    const embedding = await model.generateEmbedding(line.fact);
                    const stored = store.immediate(line, category, embedding, line.fact_kr ? await model.generateEmbedding(line.fact_kr) : null);
                    if (stored.rows)
                        this.facts = new FactsHere(stored.rows, this.now);
                    ({ found, seen: this.seen } = stored);
                }
                catch (error) {
                    placed.set(id, { reason: 'endpoint-failed' });
                    if (++result.failedFacts <= 5)
                        result.failedFactErrors.push(`${id}: ${messageOf(error)}`);
                    console.error(`sync-import: failed to import fact ${id}:`, messageOf(error));
                    continue;
                }
                if (found.is === 'new' || found.is === 'reworded')
                    this.facts.add(line);
                if (found.is === 'new') {
                    if (!normalizeCategory(line.category).known)
                        result.foldedCategories++;
                    if (confirmationsOf(line) !== line.consolidated_count)
                        result.clampedCounts++;
                    if (line.ontology_category_id && !category)
                        result.detachedCategoryRefs++;
                }
            }
            placed.set(id, { id: found.id, isReworded: keyOf(this.facts.get(found.id)) !== keyOf(line) });
            if (found.is !== 'here')
                result[COUNTER[found.is]]++;
        }
    }
    /**
     * The relations between the facts here that have the sentences of the two in the file. They were judged by those:
     * between others only SUPERSEDES holds, which is about the times.
     */
    takeRelations() {
        const { db, placed, result } = this;
        const known = new Set(db.prepare('SELECT id FROM ontology_relations').pluck().all());
        const triple = 'source_fact_id = ? AND relation_type = ? AND target_fact_id = ?';
        const add = db.transaction((row, source, target) => {
            const type = row.relation_type;
            if (db.prepare(`SELECT 1 FROM ontology_relations WHERE ${triple}`).get(source, type, target))
                return false;
            createRelation(db, source, type, target, row.reasoning ?? undefined);
            db.prepare(`UPDATE ontology_relations SET id = ?, created_at = ? WHERE ${triple}`).run(row.id, row.created_at, source, type, target);
            return true;
        });
        const skip = (reason) => {
            result.skippedRelations++;
            this.count('skippedRelationReasons', reason);
        };
        for (const row of this.rowsIn(RELATIONS)) {
            if (known.has(row.id))
                continue;
            known.add(row.id);
            const reason = instructionLikeReason(row.reasoning);
            if (reason) {
                this.refuse(`relation ${row.id}`, { kind: 'instruction-like', reason });
                continue;
            }
            const [source, target] = [row.source_fact_id, row.target_fact_id].map((id) => placed.get(id) ?? (this.facts.get(id) ? { id } : { reason: 'endpoint-missing' }));
            if ('reason' in source)
                skip(source.reason);
            else if ('reason' in target)
                skip(target.reason);
            else if (source.id === target.id)
                skip('endpoint-duplicate');
            else if ((source.isReworded || target.isReworded) && row.relation_type !== 'SUPERSEDES')
                skip('endpoint-reworded');
            else
                try {
                    if (add.immediate(row, source.id, target.id))
                        result.newRelations++;
                }
                catch (error) {
                    if (!(error instanceof RelationRefusedError))
                        throw error;
                    skip(error.reason);
                }
        }
    }
}
const COUNTER = { new: 'newFacts', reworded: 'rewordedFacts', duplicate: 'duplicateFacts', off: 'inactiveHere' };
/**
 * What was passed over goes to logs/sync-import.jsonl, by cause and without the text of any fact: nobody sees the
 * output of the hook. Most of it stays in the files and is told again at every import, until the device that writes
 * them stops.
 */
function tell(r) {
    const counts = (by) => Object.entries(by).map(([name, n]) => `${name} ${n}`).join(', ');
    const causes = [
        [r.failedFacts, 'failed_facts', { count: r.failedFacts, errors: r.failedFactErrors }, 'fact(s) that could not be stored: the next import tries again'],
        [r.rejectedSecrets, 'rejected_secrets', r.rejectedSecretReasons, `fact(s) with a credential-shaped string (${counts(r.rejectedSecretReasons)})`],
        [r.rejectedInstructionLike, 'refused_instruction_like', { count: r.rejectedInstructionLike, samples: r.rejectedInstructionLikeSamples },
            `instruction-like row(s), that is facts, ontology names and reasons of relations (${r.rejectedInstructionLikeSamples.join(', ')})`],
        [r.rejectedJunk, 'rejected_validity', r.rejectedJunk, 'row(s) that say nothing (template residue, prompt example, session environment)'],
        [r.malformedLines, 'malformed_lines', r.malformedLinesByFile, `unreadable line(s) (${counts(r.malformedLinesByFile)})`],
        [r.skippedRelations, 'skipped_relations', r.skippedRelationReasons, `relation(s) whose fact is not here, or not with that sentence (${counts(r.skippedRelationReasons)})`],
        [r.duplicateFacts, 'duplicate_facts', r.duplicateFacts, 'fact(s) whose sentence is already here under another id'],
        [r.inactiveHere, 'inactive_here', r.inactiveHere, 'fact(s) that are switched off on this device only'],
        [r.foldedCategories, 'folded_categories', r.foldedCategories, "fact(s) stored as 'knowledge' (category outside the five names)"],
        [r.clampedCounts, 'clamped_counts', r.clampedCounts, 'confirmation count(s) out of range'],
        [r.detachedCategoryRefs, 'detached_category_refs', r.detachedCategoryRefs, 'fact(s) whose category is missing here: they are classified again'],
        [r.filesNotMatchingMeta.length, 'files_not_matching_meta', r.filesNotMatchingMeta, `file(s) of another size than meta.json says (${r.filesNotMatchingMeta.join(', ')})`],
    ];
    const told = causes.filter(([count]) => count > 0);
    if (told.length === 0)
        return;
    console.error(`sync-import: passed over ${told.map(([count, , , said]) => `${count} ${said}`).join('; ')}`);
    appendJsonLog('sync-import', { action: 'skipped', new_facts: r.newFacts, ...Object.fromEntries(told.map(([, name, recorded]) => [name, recorded])) });
}
/**
 * Take over what another device put into sync/: facts whose sentence is not here, later wordings of those that are,
 * and the ontology around them. The files are not trusted, and doing it twice changes nothing.
 */
export async function importFromSync() {
    const folder = getSyncDir();
    const result = nothing();
    const db = fs.existsSync(path.join(folder, FACTS.name)) ? initDatabase() : null;
    const files = filesInSync(); // before they are read: what is written meanwhile is for the next import
    try {
        const isOwn = db !== null && ownExportStillInDb(db, folder);
        if (!isOwn)
            result.filesNotMatchingMeta = syncFilesNotMatchingMeta(folder);
        if (db && !isOwn) {
            const intake = new Intake(db, folder, result);
            const domains = intake.takeNames(DOMAINS);
            await intake.takeFacts(intake.takeNames(CATEGORIES, domains));
            intake.takeRelations();
        }
    }
    finally {
        db?.close();
    }
    tell(result);
    if (result.failedFacts === 0)
        noteFilesRead(files);
    return result;
}
