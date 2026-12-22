import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { archiveConversation, type Archived } from './archive-copy.js';
import { archivedIdentity, archiveFileExists, identityOf, statOf, summaryPathFor, writeSummary } from './archive-io.js';
import { recordIndexed, recordsOf, removeMark, setMark, type Indexed, type Records } from './archive-progress.js';
import { listConversations } from './conversations.js';
import { shouldIndexExchange } from './noise.js';
import { getAgentSources, getArchiveDir, getDbPath, getIndexDir, getProjectsDir, type AgentSource } from './paths.js';
import { takeLock } from './pid-lock.js';
import { isSessionExcluded, parseForIndex, SESSION_ID } from './session-exclusion.js';
import { messageOf } from './text.js';
import type { ConversationExchange } from './types.js';

/**
 * From the folders where agents keep their transcripts into the archive and the index. Copying comes first, for the
 * transcripts are deleted after some weeks; then the text of all that is new, which is found by its words from then on;
 * then the vectors; and the summaries last, for they take a call to a model each. What is new is decided by what the
 * index has a record of (archive-progress.ts). Without anything new only folders are read. What needs more than that is
 * loaded when it is needed.
 */

export interface SyncResult {
  copied: number;
  skipped: number;
  /** Conversations of which turns were put into the index. */
  indexed: number;
  summarized: number;
  errors: Array<{ file: string; error: string }>;
}
export interface SyncRun extends SyncResult {
  /** Where the conversations that the agents have now are archived. */
  files: string[];
  /** Those that were read, and how many turns they have there; excluded ones are not among them. */
  read: string[];
  turns: number;
  excluded: string[];
}

export interface SyncOptions {
  /** Only the first conversation that has this in its name. */
  sessionId?: string;
  /** Only this transcript: for who knows which one has changed. The other folders are not looked into. */
  only?: string;
  /** Read all of them from the first line, whatever the index has a record of. */
  again?: boolean;
  /** Leave it to the caller to write down that a session is excluded. */
  readOnly?: boolean;
}

/** One conversation to be read into the index, and what its source and its file in the archive were before that. */
interface Work extends Omit<Archived, 'copied'> { project: string; codingAgent?: string }

export const conversationSources = (): AgentSource[] =>
  (process.env.TEST_PROJECTS_DIR ? [{ name: 'claude-code', sourceDir: getProjectsDir() }] : getAgentSources());

export async function syncConversations(sources: readonly AgentSource[], options: SyncOptions = {}): Promise<SyncRun> {
  const run: SyncRun = { copied: 0, skipped: 0, indexed: 0, summarized: 0, errors: [], files: [], read: [], turns: 0, excluded: [] };
  const archive = getArchiveDir();
  const records = options.again ? NO_RECORDS : readRecords(archive);
  const work = await copyNew(sources, archive, records, options, run);
  const isLookedThrough = isOld(records.lookedAt) && !options.sessionId && !options.only;
  if (isLookedThrough) {
    // Conversations of which only the archive is left. What it has and the index knows nothing of comes in here.
    const { files, temporary } = listed(archive, run);
    for (const at of temporary) await attempt(run, at, () => removeOld(at));
    const seen = new Set(run.files);
    for (const { project, path: file } of files) {
      if (seen.has(file)) continue;
      const archived = archivedIdentity(file);
      if (records.files.get(file) !== archived) work.push({ project, file, source: 'archive', archived, before: archived });
    }
  }
  if (work.length > 0 || isLookedThrough) await indexWork(work, archive, isLookedThrough ? Date.now() : records.lookedAt, options, run);
  return run;
}

const HOUR_MS = 60 * 60 * 1000;
/** More than a day ago; or in a time to come, for a clock may be set back. */
const isOld = (time: number): boolean => Math.abs(Date.now() - time) > 24 * HOUR_MS;

/** Something that a killed program left in the archive. By the time at which the disk took it: a copy has the one of its source. */
function removeOld(temporary: string): void {
  const stat = statOf(temporary);
  if (stat && isOld(Number(stat.ctimeMs))) fs.rmSync(temporary, { recursive: true, force: true });
}

/** When this fails for one conversation, that is reported, and the others have their turn. */
async function attempt(run: SyncRun, file: string, step: () => unknown): Promise<void> {
  try { await step(); } catch (error) { run.errors.push({ file, error: messageOf(error) }); }
}

/** The conversations under a root. What cannot be read there is reported, and the rest goes on. */
function listed(root: string, run: SyncRun, only?: string): ReturnType<typeof listConversations> {
  const listing = listConversations(root, undefined, only);
  run.errors.push(...listing.unreadable.map(({ path: file, error }) => ({ file, error })));
  return listing;
}

/** What the index says, for which no more than SQLite has to be loaded. */
function ask<T>(question: (db: Database.Database) => T): T {
  const db = new Database(getDbPath(), { readonly: true, fileMustExist: true });
  try { return question(db); } finally { db.close(); }
}

const NO_RECORDS: Records = { sources: new Map(), files: new Map(), lookedAt: 0 };
/** None when they cannot be read - no index yet, or one of an older version: then every conversation is looked at. */
function readRecords(archive: string): Records {
  try { return ask((db) => recordsOf(db, archive)); } catch { return NO_RECORDS; }
}

/** Archive what the index has no record of. */
async function copyNew(sources: readonly AgentSource[], archive: string, records: Records, { sessionId, only }: SyncOptions, run: SyncRun): Promise<Work[]> {
  const work: Work[] = [];
  const looked = new Set<string>();
  const taken = new Set<string>();
  for (const { name, sourceDir } of sources) {
    const { files, excluded } = listed(sourceDir, run, only);
    for (const project of excluded) console.error(`\nSkipping excluded project: ${project}`);
    for (const { project, path: source } of files) {
      if (sessionId && (run.files.length > 0 || !path.basename(source).includes(sessionId))) continue;
      await attempt(run, source, async () => {
        const stat = statOf(source);
        if (!stat?.isFile()) return; // deleted since it was listed, or compressed, which no agent does
        const state = identityOf(stat);
        if (looked.has(state)) return; // two agents name the same folder
        looked.add(state);
        let file = records.sources.get(state);
        if (file && records.files.get(file) === archivedIdentity(file)) {
          run.skipped++;
        } else {
          removeMark(archive);
          const { copied, ...archived } = await archiveConversation(source, path.join(archive, path.relative(sourceDir, source)), taken);
          run[copied ? 'copied' : 'skipped']++;
          file = archived.file;
          work.push({ project, codingAgent: name, ...archived });
        }
        taken.add(file);
        run.files.push(file);
      });
    }
  }
  return work;
}

/** What is kept of a turn once it is written. Its text is not: a first run would hold all that was ever said. */
const whereabouts = ({ id, lineStart, lineEnd }: ConversationExchange): Indexed['turns'][number] => ({ id, lineStart, lineEnd });

/** With this work done, the index has a record of every conversation that was in the archive at `lookedAt`, unless that is 0. */
async function indexWork(work: readonly Work[], archive: string, lookedAt: number, { again, readOnly }: SyncOptions, run: SyncRun): Promise<void> {
  const { initDatabase, isExchangeCurrent } = await import('./db.js');
  const { fillVectors, indexExchanges } = await import('./index-exchanges.js');
  const db = initDatabase();
  try {
    const written: Indexed[] = [];
    for (const { project, file, source, archived, before, codingAgent } of work) {
      await attempt(run, file, async () => {
        const { exchanges, excluded, from, lastTurn } = await parseForIndex(db, file, project, { readOnly, before: again ? undefined : before });
        const turns = excluded ? [] : exchanges.filter(shouldIndexExchange);
        const { indexed } = await indexExchanges(db, turns, { codingAgent, vectorsLater: true });
        if (indexed > 0) run.indexed++;
        run[excluded ? 'excluded' : 'read'].push(file);
        run.turns += turns.length;
        if (excluded && readOnly) lookedAt = 0;
        else written.push({ file, source, archived, from, turns: turns.map(whereabouts), lastTurn: excluded ? undefined : lastTurn });
      });
    }
    for (const conversation of written) {
      await attempt(run, conversation.file, async () => {
        await fillVectors(db, { ids: conversation.turns.map(({ id }) => id).filter((id) => !isExchangeCurrent(db, id)) });
        if (!recordIndexed(db, conversation)) lookedAt = 0; // another process has changed it: the next run reads it again
      });
    }
    if (lookedAt > 0 && run.errors.length === 0) setMark(db, archive, lookedAt);
  } finally {
    db.close();
  }
}

const RETRY_AT_MOST_MS = 7 * 24 * HOUR_MS; // configurable-ok

/**
 * Write the summaries that are missing, for sessions that have been quiet for a while (what is summarized while it goes
 * on is never brought up to date). At most `limit` conversations have calls made for them, `width` at a time; one with
 * nothing to summarize takes no place. One that failed waits an hour, then twice as long each time, behind the ones
 * that did not: so the same few cannot keep the others from theirs.
 */
export async function summarizeConversations(
  files: readonly string[], result: SyncResult, { limit = 10, width = 3, quietMs = HOUR_MS } = {}, // configurable-ok
): Promise<void> {
  const missing = files.filter((file) => SESSION_ID.test(path.basename(file, '.jsonl')) && !archiveFileExists(summaryPathFor(file)));
  const due = dueForSummary(missing, quietMs);
  if (due.length === 0) return;
  const lock = takeLock(path.join(getIndexDir(), 'sync-summaries.lock'));
  if (!lock.acquired) {
    if (lock.problem) result.errors.push({ file: getIndexDir(), error: `cannot take the lock for summaries: ${lock.problem}` });
    console.error('  (another run is writing summaries)');
    return;
  }
  const { initDatabase } = await import('./db.js');
  const { summarizeConversation } = await import('./summarizer.js');
  const db = initDatabase();
  try {
    const turnsOf = db.prepare(`
      SELECT user_message AS userMessage, assistant_message AS assistantMessage, is_sidechain AS isSidechain
      FROM exchanges WHERE archive_path = ? ORDER BY line_start`);
    const postpone = db.prepare('UPDATE archive_progress SET summary_failures = summary_failures + 1, summary_retry_at = ? WHERE archive_path = ?');
    let started = 0;
    let waiting = 0;
    const summarize = async ({ file, failures }: { file: string; failures: number }): Promise<void> => {
      const sessionId = path.basename(file, '.jsonl');
      try {
        const turns = (turnsOf.all(file) as ConversationExchange[]).filter(shouldIndexExchange);
        if (turns.length === 0 || isSessionExcluded(db, sessionId)) return;
        if (started >= limit) { waiting++; return; }
        started++;
        console.error(`  Summarizing ${path.basename(file)} (${turns.length} exchanges)...`);
        const summary = await summarizeConversation(turns);
        if (isSessionExcluded(db, sessionId)) return; // since the call
        writeSummary(summaryPathFor(file), summary);
        result.summarized++;
      } catch (error) {
        result.errors.push({ file, error: `Summary generation failed: ${messageOf(error)}` });
        postpone.run(Date.now() + Math.min(HOUR_MS * 2 ** failures, RETRY_AT_MOST_MS), file);
      }
    };
    const queue = due.values();
    await Promise.all(Array.from({ length: width }, async () => {
      for (const conversation of queue) await summarize(conversation);
    }));
    if (waiting > 0) console.error(`  (${waiting} more wait for a later run: ${limit} summaries are written in one)`);
  } finally {
    db.close();
    lock.release();
  }
}

/** The conversations that can be summarized now, the ones that failed least often first. */
function dueForSummary(files: readonly string[], quietMs: number): Array<{ file: string; failures: number }> {
  return files.length === 0 ? [] : ask((db) => {
    const failuresOf = db.prepare(`
      SELECT summary_failures FROM archive_progress AS p WHERE archive_path = ? AND summary_retry_at <= ?
        AND (SELECT max(timestamp) FROM exchanges WHERE archive_path = p.archive_path) <= ?`).pluck();
    const now = Date.now();
    const quietSince = new Date(now - quietMs).toISOString();
    return files.flatMap((file) => {
      const failures = failuresOf.get(file, now, quietSince) as number | undefined;
      return failures === undefined ? [] : [{ file, failures }];
    }).sort((a, b) => a.failures - b.failures);
  });
}
