import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { removeAllSummaries } from './archive-io.js';
import { putVectorBytes, vectorFormat } from './cleanup-backup.js';
import { consolidateLockPath } from './consolidate-health.js';
import { deleteExchanges, ensureExchangeTurnIndex, initDatabase, isExchangeCurrent, pauseForOtherWriters } from './db.js';
import { EMBEDDING_VERSION } from './embedding-version.js';
import { moveSources } from './fact-sources.js';
import { getArchiveDir } from './paths.js';
import { takeLock } from './pid-lock.js';
import { copiesOfExchanges, deleteBackedUp, IN_LIST, newBackupPath, writeRowBackup, type Progress } from './row-backup.js';
import { inBatches } from './sql.js';
import { archiveOf, ensureTextIndex, readConversations, repair, verify, type Conversation } from './verify.js';

/**
 * `index --rebuild`: make the conversation index anew from the archive, inside the database as it is. The facts, their
 * revisions, the ontology and the extraction log are in no archive, and other processes have the file open: the file
 * stays, and of those tables only the source ids change that name a turn which gets another row.
 */
const FACT_LAYER_TABLES = ['facts', 'fact_revisions', 'ontology_domains', 'ontology_categories', 'ontology_relations', 'extraction_log'];

export const backupFactLayer = (db: Database.Database, file: string): Record<string, number> =>
  writeRowBackup(db, file, FACT_LAYER_TABLES.map((table) => ({ table, select: `SELECT * FROM main.${table}` })));

/** `unlisted`: the files of exchanges that are not among the conversations. */
function describeRebuild(db: Database.Database, conversations: number, unlisted: string[]): string[] {
  const count = (rows: string, ...params: unknown[]) => db.prepare(`SELECT count(*) FROM ${rows}`).pluck().get(...params) as number;
  const tagged = count(`facts WHERE tags IS NOT NULL AND tags NOT IN ('', '[]')`);
  const exchanges = count('exchanges');
  const lost = count(`exchanges WHERE archive_path ${IN_LIST}`, JSON.stringify(unlisted));
  return [
    `Preserved: ${count('facts')} facts (${count('facts WHERE is_active = 1')} active, ${tagged} tagged), ${count('ontology_relations')} relations, `
      + `${count('fact_revisions')} revisions, ${count('ontology_domains')} domains / ${count('ontology_categories')} categories, `
      + `${count('extraction_log')} extraction log rows`,
    `Cleared: ${exchanges} exchanges, ${count('tool_calls')} tool calls, ${count('vec_exchanges_rowids')} vectors`,
    `Re-index source: ${conversations} archive conversation(s) — at most ${exchanges - lost} of the `
      + `${exchanges} cleared exchanges are indexed from them and can be re-created`,
    `  (fewer when today's indexing rules skip some of them: agent warm-up turns, observer sessions and the plugin's own worker prompts are not indexed again)`,
    `Cleared and NOT re-created (file not among them): ${lost} exchanges from ${unlisted.length} file(s)`,
  ];
}

/** Nothing was changed: the rebuild was not confirmed or cannot begin now, or it would lose exchanges and nobody has said that they may go. */
export class RebuildNotConfirmedError extends Error {}
export class RebuildWouldLoseIndexError extends Error {
  constructor(conversations: number, lost: Turn[], damaged: Turn[]) {
    const from = (turns: Turn[]): number => new Set(turns.map(({ file }) => file)).size;
    const unread = `, or it cannot be read to the end (${damaged.length} exchange(s) from ${from(damaged)} damaged file(s))`;
    super(`rebuild refused — nothing was changed. ${lost.length} indexed exchange(s) from ${from(lost)} file(s) cannot be re-created: their file is not `
      + `among the ${conversations} archive conversation(s) the re-index reads (it is in an excluded project, gone, or shorter than what is indexed), or marked not to be indexed`
      + `${damaged.length > 0 ? unread : ''}. Pass --allow-index-loss to clear them anyway (they are backed up first).`);
  }
}

/** What a vector is made of: the question, the answer and the names of the tools, in the order of the calls. */
const TURN_TEXT = `turn_text(e.user_message, e.assistant_message,
  (SELECT group_concat(tool_name, char(10)) FROM (SELECT tool_name FROM main.tool_calls WHERE exchange_id = e.id ORDER BY rowid)))`;

/**
 * Note what the archive does not say about the turns in the index: the vector of a text, and when it was first
 * indexed. A text that comes back is not embedded again, which takes a hundred times as long as all the rest.
 */
function noteTurns(db: Database.Database): void {
  db.function('turn_text', { deterministic: true }, (question, answer, tools) =>
    createHash('sha256').update(JSON.stringify([question, answer, tools])).digest('base64'));
  db.exec(`
    DROP TABLE IF EXISTS temp.old_turns;
    CREATE TEMP TABLE old_turns AS
      SELECT e.id, e.archive_path AS file, e.line_start AS first, e.line_end AS last, e.last_indexed, ${TURN_TEXT} AS text,
        (SELECT v.embedding FROM main.vec_exchanges v WHERE v.id = e.id AND e.embedding_version = ${EMBEDDING_VERSION}) AS vector
      FROM main.exchanges e;
    CREATE INDEX temp.old_turns_id ON old_turns(id);
    CREATE INDEX temp.old_turns_text ON old_turns(text)`);
}

/** Give an indexed turn back what was noted about it, if it has the same text. False when it still needs a vector. */
const recallTurn = (db: Database.Database, id: string, format: string): boolean => db.transaction(() => {
  // The time tells which extractions can have read the turn, and making the index anew does not change that.
  db.prepare(`
    UPDATE main.exchanges AS e SET last_indexed = o.last_indexed FROM temp.old_turns o
    WHERE e.id = ? AND o.id = e.id AND o.text = ${TURN_TEXT}`).run(id);
  const vector = db.prepare(`
    SELECT vector FROM temp.old_turns
    WHERE vector IS NOT NULL AND text = (SELECT ${TURN_TEXT} FROM main.exchanges e WHERE e.id = ?) LIMIT 1`).pluck().get(id) as Buffer | undefined;
  if (!vector) return false;
  putVectorBytes(db, 'vec_exchanges', id, vector, format);
  db.prepare('UPDATE exchanges SET embedding_version = ? WHERE id = ?').run(EMBEDDING_VERSION, id);
  return true;
}).immediate();

interface Turn { id: string; file: string; first: number; last: number }
/** What becomes of each noted turn: its row is made again from its file, maybe under another id, or it is lost. */
function judgeTurns(db: Database.Database, conversations: readonly Conversation[]) {
  const fileAt = new Map(conversations.flatMap((conversation) => [conversation.path, ...conversation.alsoAt].map((file) => [file, conversation])));
  const turns = db.prepare('SELECT id, file, first, last FROM temp.old_turns').all() as Turn[];
  const again: string[] = [];
  const moved = new Map<string, string>();
  const lost = turns.filter(({ id, file, first, last }) => {
    const conversation = fileAt.get(file);
    if (!conversation || conversation.error !== undefined || conversation.excluded || last > conversation.lastLine) return true;
    again.push(id);
    const turn = conversation.turns.find(([from, to]) => from <= first && first <= to);
    if (turn && turn[2] !== id) moved.set(id, turn[2]);
    return false;
  });
  return { again, moved, lost, damaged: lost.filter(({ file }) => fileAt.get(file)?.error !== undefined) };
}

/**
 * Take exchanges out of the index with all that was made of them: `ids`, and those of `backedUp` that its file holds as
 * they stand. The index is right after each transaction, so that nothing is left to put in order when the process dies.
 */
export function clearConversationIndex(
  db: Database.Database, ids: string[], { backedUp, onBatch }: Progress & { backedUp?: { ids: string[]; file: string } } = {},
): { exchanges: number; toolCalls: number } {
  const calls = db.prepare('SELECT count(*) FROM tool_calls').pluck();
  const callsBefore = calls.get() as number;
  let exchanges = 0;
  inBatches(db, ids, (id) => { exchanges += deleteExchanges(db, [id]); }, { onBatch });
  pauseForOtherWriters();
  if (backedUp) exchanges += deleteBackedUp(db, backedUp.ids, backedUp.file);
  // An interrupted rebuild of an older version has left vectors without a row.
  const vectors = db.prepare('SELECT id FROM vec_exchanges_rowids WHERE id NOT IN (SELECT id FROM exchanges)').pluck().all() as string[];
  const drop = db.prepare('DELETE FROM vec_exchanges WHERE id = @id AND NOT EXISTS (SELECT 1 FROM exchanges WHERE id = @id)');
  inBatches(db, vectors, (id) => drop.run({ id }));
  ensureExchangeTurnIndex(db); // costs nothing while the table is empty
  return { exchanges, toolCalls: callsBefore - (calls.get() as number) };
}

/** The consolidation asks the turns of two facts which was said later. For a while they are not there, so it has to wait. */
function lockConsolidation(): () => void {
  const lock = takeLock(consolidateLockPath());
  if (lock.acquired) return lock.release;
  throw new RebuildNotConfirmedError('rebuild not started — nothing was changed. '
    + (lock.problem ? `The lock of the consolidation cannot be taken: ${lock.problem}`
      : `Facts are being consolidated (pid ${lock.holder?.pid ?? 'unknown'}), which needs the indexed turns. Run it again when that has ended.`));
}

/**
 * Without `yes` it says what it would do. `allowIndexLoss`: go ahead although some exchanges cannot be made again (they
 * are backed up). `resetSummaries`: delete the summaries too; sync and --repair make new ones, a model call each.
 */
export async function rebuildConversationIndex({ yes = false, allowIndexLoss = false, resetSummaries = false } = {}) {
  const db = initDatabase();
  let release: (() => void) | undefined;
  try {
    const { files, elsewhere } = archiveOf(db);
    for (const line of describeRebuild(db, files.length, elsewhere)) console.log(line);
    if (!yes) throw new RebuildNotConfirmedError('rebuild not confirmed — nothing was changed. Pass --yes to go ahead.');
    release = lockConsolidation();

    console.log('Reading the indexed conversations of the archive before anything is cleared...');
    const conversations = await readConversations(db, files, (count) => {
      if (count % 5000 === 0) console.log(`  read ${count} conversations...`);
    }, { fresh: true });
    for (const { path: file, error } of conversations) if (error !== undefined) console.log(`  cannot be read to the end: ${file} (${error})`);
    noteTurns(db);
    const { again, moved, lost, damaged } = judgeTurns(db, conversations);
    if (lost.length > 0 && !allowIndexLoss) throw new RebuildWouldLoseIndexError(files.length, lost, damaged);

    const factFile = newBackupPath('pre-rebuild-facts');
    const facts = Object.entries(backupFactLayer(db, factFile)).map(([table, rows]) => `${table} ${rows}`);
    console.log(`Backed up the fact layer to ${factFile} (${facts.join(', ')})`);
    const backedUp = lost.length > 0 ? { ids: lost.map(({ id }) => id), file: newBackupPath('pre-rebuild-unreachable-exchanges') } : undefined;
    if (backedUp) {
      const held = writeRowBackup(db, backedUp.file, copiesOfExchanges(backedUp.ids));
      console.log(`Backed up ${held.exchanges} exchange(s) and ${held.tool_calls} tool call(s) that will not be re-created to ${backedUp.file}`);
    }

    // A row that was replaced lately is still named by facts, and the one that replaced it can get another id now.
    const waiting = db.prepare('SELECT from_id, to_id FROM exchange_repoints WHERE from_id NOT IN (SELECT id FROM temp.old_turns)');
    for (const [from, to] of waiting.raw().all() as Array<[string, string]>) moved.set(from, moved.get(to) ?? to);
    // While the rows are there: after an interrupted rebuild the sources name the rows that --repair makes.
    const repointed = moveSources(db, moved);
    const { turns, older } = db.prepare(`SELECT count(*) AS turns, sum(n - 1) AS older FROM (
      SELECT count(*) AS n FROM temp.old_turns GROUP BY file, first HAVING n > 1)`).get() as { turns: number; older: number | null };
    if (turns > 0) {
      console.log(`Turns indexed more than once: ${turns} (${older} older copies) — `
        + `${repointed} fact(s) that named an older copy now name the copy the re-index re-creates`);
    }

    const format = vectorFormat(db, 'vec_exchanges');
    ensureTextIndex(db);
    let said = 0;
    const cleared = clearConversationIndex(db, again, { backedUp, onBatch: (done) => {
      if (done - said < 20_000) return;
      said = done;
      console.log(`  cleared ${done} exchanges rows...`);
    } });
    console.log(`Cleared ${cleared.exchanges} exchanges and ${cleared.toolCalls} tool calls`);
    if (resetSummaries) console.log(`Deleted ${removeAllSummaries(getArchiveDir())} summary files (--reset-summaries)`);

    console.log('Re-indexing all archived conversations...');
    const { fillVectors } = await import('./index-exchanges.js');
    const issues = await verify(db);
    const reindex = await repair(db, issues, { yes: true, noSummaries: true }, async (ids) => {
      await fillVectors(db, { ids: ids.filter((id) => !isExchangeCurrent(db, id) && !recallTurn(db, id, format)) });
    });
    // A file that could be read before its rows were deleted, and cannot be read now.
    const wereRead = new Set(conversations.filter(({ error }) => error === undefined).map((conversation) => conversation.path));
    reindex.failed.push(...issues.corrupted.filter((file) => wereRead.has(file.path)));
    // The last turn of a conversation may have grown since it was read, and has got yet another id then.
    const idAt = db.prepare('SELECT id FROM exchanges WHERE archive_path = ? AND line_start = ? AND id <> ?').pluck();
    const grown = conversations.flatMap(({ path: file, turns: read }) => read.slice(-1).map(([first, , id]) => [id, idAt.get(file, first, id)] as const));
    moveSources(db, new Map(grown.filter(([, now]) => now !== undefined) as Array<[string, string]>));
    if (issues.missingSummary.length > 0) {
      console.log(`${issues.missingSummary.length} conversation(s) have no summary — `
        + 'sync fills them in a few per run, or run --repair (it prints the LLM call count first).');
    }
    return { reindex };
  } finally {
    release?.();
    db.close();
  }
}
