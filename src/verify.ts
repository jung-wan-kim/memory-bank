import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { archiveFileExists, archiveTrailingBytes, removeArchiveFile, resolveArchiveFile, summaryPathFor, writeSummary } from './archive-io.js';
import { listConversations } from './conversations.js';
import { initDatabase } from './db.js';
import { readJson, replaceFile } from './files.js';
import { shouldIndexExchange } from './noise.js';
import { getArchiveDir, getIndexDir, isExcludedProject } from './paths.js';
import { ownVersion } from './proc.js';
import { copiesOfExchanges, deleteBackedUp, newBackupPath, writeRowBackup } from './row-backup.js';
import { isSessionExcluded, parseForIndex } from './session-exclusion.js';
import { messageOf } from './text.js';
import type { ConversationExchange } from './types.js';

/** `index --verify` and `--repair`: does the index hold what the archive holds, and make it so. */

export interface Found {
  project: string;
  path: string;
  /** Whose conversation it is. Only the index says so, and nobody when it is Claude Code's. */
  agent?: string;
}
export interface Failure { path: string; error: string }

/** The same by every path that leads to a file, and another one after any change of it. '' when nothing is to be seen there. */
function stateOf(file: string): string {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = fs.statSync(resolveArchiveFile(file) ?? file, { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs].join(' ');
  } catch {
    return '';
  }
}

/**
 * The conversations of the archive, each under the path its rows have, and the paths in the index that are none of
 * them. The archive can be reached by more than one path (a link to another disk), and read under another one a turn
 * would get another id and a second row.
 */
export function archiveOf(db: Database.Database) {
  const listing = listConversations(getArchiveDir());
  // Written so that it is answered from the index over the agents: all the other rows are not looked at.
  const agents = new Map(db.prepare(`SELECT DISTINCT archive_path, coding_agent FROM exchanges
    WHERE coding_agent < 'claude-code' OR coding_agent > 'claude-code'`).raw().all() as Array<[string, string]>);
  /** `alsoAt`: other paths that rows of the file have. */
  const files = new Map(listing.files.map((file) =>
    [file.path, { ...file, agent: agents.get(file.path), alsoAt: [] as string[], state: stateOf(file.path) }]));
  const byState = new Map([...files.values()].map((file) => [file.state, file]));
  const indexed = new Set(db.prepare('SELECT DISTINCT archive_path FROM exchanges').pluck().all() as string[]);
  const elsewhere = [...indexed].filter((file) => !files.has(file)).filter((file) => {
    const state = stateOf(file);
    const same = state && byState.get(state);
    if (!same) return true;
    same.agent ??= agents.get(file);
    if (indexed.has(same.path)) same.alsoAt.push(file);
    else same.path = file;
    return false;
  });
  return { ...listing, files: [...files.values()], elsewhere };
}

async function contentsOf(db: Database.Database, file: Found) {
  const { exchanges, excluded, sessionId } = await parseForIndex(db, file.path, file.project, { readOnly: true });
  return {
    sessionId,
    excluded,
    /** The turns to be indexed: first line, last line, exchange id. */
    turns: (excluded ? [] : exchanges.filter(shouldIndexExchange)).map((turn) => [turn.lineStart, turn.lineEnd, turn.id] as const),
    /** The last line of any turn, also of one that is not indexed (a worker prompt, machine noise). */
    lastLine: exchanges.at(-1)?.lineEnd ?? 0,
    /** What follows the last complete zstd frame and is no frame. Nobody reads it. */
    trailingBytes: archiveTrailingBytes(file.path),
  };
}
type Contents = Awaited<ReturnType<typeof contentsOf>>;
/** `error`: why it cannot be read to its end. Nothing else is known about it then. */
export type Conversation = ReturnType<typeof archiveOf>['files'][number] & Contents & { error?: string };
const UNREAD: Contents = { sessionId: undefined, excluded: false, turns: [], lastLine: 0, trailingBytes: 0 };

const contentsFile = (): string => path.join(getIndexDir(), 'state', 'verified-files.json');
interface Remembered { version: string | null; files: Record<string, Contents & { state: string; agent?: string }> }

/** What was read so far, by this version of the code. When the file is lost or damaged, everything is read once more. */
function remembered(): Remembered['files'] {
  try {
    const state = readJson<Remembered>(contentsFile());
    return state?.version === ownVersion() ? state.files : {};
  } catch {
    return {};
  }
}

/**
 * Read conversations to their end. One that has not changed since it was last read so is not read again, unless
 * `fresh` asks for it: before rows are deleted that only the file can bring back.
 */
export async function readConversations(
  db: Database.Database, files: ReturnType<typeof archiveOf>['files'], onRead: (count: number) => void, { fresh = false } = {},
): Promise<Conversation[]> {
  const known = remembered();
  const state: Remembered = { version: ownVersion(), files: {} };
  const conversations: Conversation[] = [];
  for (const file of files) {
    const kept = known[file.path];
    const isAsKept = !fresh && file.state !== '' && kept?.state === file.state;
    const contents: Contents & { error?: string } = isAsKept ? { ...kept, excluded: isSessionExcluded(db, kept.sessionId) }
      : await contentsOf(db, file).catch((error: unknown) => ({ ...UNREAD, error: messageOf(error) }));
    const agent = file.agent ?? kept?.agent; // an interrupted rebuild has left no row that says whose it is
    conversations.push({ ...file, ...contents, agent });
    if (contents.error === undefined && !contents.excluded) state.files[file.path] = { ...contents, state: file.state, agent };
    onRead(conversations.length);
  }
  try {
    fs.mkdirSync(path.dirname(contentsFile()), { recursive: true, mode: 0o700 });
    replaceFile(contentsFile(), JSON.stringify(state));
  } catch (error) {
    console.error(`What was read could not be noted, so the next run reads it all again: ${messageOf(error)}`);
  }
  return conversations;
}

/** The transcript of a sub-agent is part of its session, which has the summary. */
const hasSummary = (file: string): boolean => !file.split(path.sep).includes('subagents');

/**
 * Whether a conversation was deleted. A link to something that is not there (a disk that is not connected) says
 * nothing about the files behind it, and a folder that must not be entered throws.
 */
function isGone(file: string): boolean {
  if ([file, `${file}.zst`].some((name) => fs.lstatSync(name, { throwIfNoEntry: false }))) return false;
  return fs.statSync(path.dirname(file), { throwIfNoEntry: false }) !== undefined || isGone(path.dirname(file));
}

export async function verify(db: Database.Database) {
  const { files, elsewhere, excluded, unreadable } = archiveOf(db);
  for (const project of excluded) console.log(`\nSkipping excluded project: ${project}`);
  const conversations = await readConversations(db, files, (count) => { if (count % 100 === 0) console.log(`  Checked ${count} conversations...`); });
  console.log(`Verified ${conversations.length} conversations.`);
  const trailingBytes = conversations.map((conversation) => conversation.trailingBytes).filter((bytes) => bytes > 0).sort((a, b) => a - b);
  if (trailingBytes.length > 0) {
    console.log(`Compressed files with bytes after their last complete zstd frame: ${trailingBytes.length} `
      + `(${trailingBytes[0]} to ${trailingBytes.at(-1)} bytes each) — read up to that frame; the bytes after it are not a frame and are ignored`);
  }

  /** Without a summary, without a row, and with a turn that is not indexed or not to its end. */
  const [missingSummary, notIndexed, outdated]: Found[][] = [[], [], []];
  /** What could not be read. Nothing is concluded about it. */
  const corrupted: Failure[] = [...unreadable];
  let indexable = 0;
  const isIndexed = db.prepare('SELECT 1 FROM exchanges WHERE id = ?');
  const isIndexedLonger = db.prepare('SELECT 1 FROM exchanges WHERE archive_path = ? AND line_start = ? AND line_end > ?');
  const idsOf = db.prepare('SELECT id FROM exchanges WHERE archive_path = ?').pluck();
  for (const conversation of conversations) {
    const { path: file, error, turns } = conversation;
    if (error !== undefined) corrupted.push({ path: file, error });
    if (conversation.excluded || turns.length === 0) continue; // nothing a repair would index or summarize
    indexable++;
    if (hasSummary(file) && !archiveFileExists(summaryPathFor(file))) missingSummary.push(conversation);
    const isComplete = turns.every(([first, last, id]) => isIndexed.get(id) || isIndexedLonger.get(file, first, last));
    if (!isComplete) (idsOf.get(file) ? outdated : notIndexed).push(conversation);
  }

  const orphaned: Array<{ uuid: string; path: string }> = [];
  // Whoever does not find the archive makes an empty one, so a disk that is not connected can look like this.
  const isEmpty = unreadable.length === 0 && fs.readdirSync(getArchiveDir()).length === 0;
  if (isEmpty && elsewhere.length > 0) {
    corrupted.push({ path: getArchiveDir(), error: `empty, though ${elsewhere.length} conversation(s) of it are indexed — is its disk connected?` });
  }
  for (const file of isEmpty ? [] : elsewhere) {
    if (unreadable.some((folder) => file.startsWith(folder.path + path.sep))) continue; // said already
    try {
      if (isGone(file)) orphaned.push(...(idsOf.all(file) as string[]).map((uuid) => ({ uuid, path: file })));
    } catch (error) {
      corrupted.push({ path: file, error: messageOf(error) });
    }
  }
  const totals = { exchanges: db.prepare('SELECT count(*) FROM exchanges').pluck().get() as number, conversations: conversations.length, indexable };
  return { missingSummary, notIndexed, outdated, orphaned, corrupted, trailingBytes, totals };
}
export type VerificationResult = Awaited<ReturnType<typeof verify>>;

export interface RepairOptions {
  /** Back up and delete the rows of files that were deleted. Without it they are only reported. */
  pruneMissing?: boolean;
  /** Make no summary, which is a model call each. */
  noSummaries?: boolean;
  /** Go ahead although the plan is a large one. */
  yes?: boolean;
}

/** A plan is large when one of its numbers is over both this share of its total and the floor. Chosen, not measured. */
export const REPAIR_THRESHOLD_RATIO = 0.05; // configurable-ok: documented repair confirmation policy
export const REPAIR_THRESHOLD_FLOOR = 20; // configurable-ok: documented repair confirmation policy
/** So many summaries are a large plan in any archive: each takes a model 10 to 14 s. */
export const REPAIR_LLM_CALLS_MAX = 100; // configurable-ok: fixed ceiling before explicit confirmation

/** What a repair would do, and what of it is so much that it has to be confirmed. */
export function planRepair({ notIndexed, outdated, missingSummary, orphaned, totals }: VerificationResult, { pruneMissing, noSummaries }: RepairOptions = {}) {
  const byPath = (found: Found[]): Map<string, Found> => new Map(found.map((conversation) => [conversation.path, conversation]));
  const reindex = byPath([...notIndexed, ...outdated]);
  // The summary of one that is indexed again is stale.
  const summarize = byPath(noSummaries ? [] : [...missingSummary, ...outdated.filter(({ path: file }) => hasSummary(file))]);
  const fate = pruneMissing ? `${orphaned.length} will be backed up, then deleted (--prune-missing)`
    : 'kept (reported only; pass --prune-missing to back them up and delete them)';
  const lines = [
    'Repair plan:',
    `  index rows whose file is gone: ${orphaned.length}${orphaned.length > 0 ? ` — ${fate}` : ''}`,
    `  conversations to re-index: ${reindex.size}`,
    `  summary (LLM) calls: ${summarize.size}${noSummaries ? ' (--no-summaries)' : ''}`,
    `  index size: ${totals.exchanges} exchanges, ${totals.conversations} archived conversations (${totals.indexable} with something to index)`,
  ];
  const overThreshold: string[] = [];
  const check = (count: number, total: number, what: string, of: string, most = Infinity): void => {
    const share = Number.isFinite(total) ? Math.floor(total * REPAIR_THRESHOLD_RATIO) : 0;
    const limit = Math.min(Math.max(REPAIR_THRESHOLD_FLOOR, share), most);
    const ceiling = most === Infinity ? '' : `, at most ${most}`;
    if (count <= limit) return;
    overThreshold.push(`${what}: ${count} is over ${limit} (${REPAIR_THRESHOLD_RATIO * 100}% of ${total} ${of}, at least ${REPAIR_THRESHOLD_FLOOR}${ceiling})`);
  };
  check(pruneMissing ? orphaned.length : 0, totals.exchanges, 'rows to delete', 'indexed exchanges');
  // Not of all files: most of an archive can be warm-ups and observer sessions, and a share of those stops nothing.
  check(reindex.size, totals.indexable, 'conversations to re-index', 'conversations with something to index');
  check(summarize.size, totals.indexable, 'summary (LLM) calls', 'conversations with something to index', REPAIR_LLM_CALLS_MAX);
  return { reindex, summarize, lines, overThreshold };
}

/** Nothing was changed: the plan is a large one and `yes` was not given. */
export class RepairAbortedError extends Error {}

/** Make the text index of the turns if it is marked as not built, as older versions leave it. The search does without it until then. */
export function ensureTextIndex(db: Database.Database): void {
  if (db.prepare(`SELECT value FROM fts_meta WHERE key = 'exchanges_fts_built'`).pluck().get() === '1') return;
  db.transaction(() => {
    db.exec(`INSERT INTO exchanges_fts(exchanges_fts) VALUES('rebuild')`);
    db.prepare(`INSERT OR REPLACE INTO fts_meta (key, value) VALUES ('exchanges_fts_built', '1')`).run();
  }).immediate();
  console.log('Built the text index, which was marked as not built');
}

/** Back up and delete the rows whose file is still gone; the look at the archive may be minutes old. */
function pruneMissingRows(db: Database.Database, orphaned: VerificationResult['orphaned']): void {
  const ids = orphaned.filter((row) => isGone(row.path)).map((row) => row.uuid);
  if (ids.length === 0) return;
  const file = newBackupPath('prune-missing');
  const held = writeRowBackup(db, file, copiesOfExchanges(ids));
  console.log(`Backed up ${held.exchanges} exchange row(s) and ${held.tool_calls} tool call(s) to ${file}`);
  console.log(`Deleted ${deleteBackedUp(db, ids, file, { spare: (archived) => !isGone(archived) })} index row(s) whose archive file is gone`);
}

/** Write the summary of a conversation. That it fails never keeps the turns from being indexed. */
async function summarize(db: Database.Database, file: string, turns: ConversationExchange[], sessionId: string | undefined): Promise<void> {
  const { summarizeConversation, REFUSED_SUMMARY } = await import('./summarizer.js');
  const summaryPath = summaryPathFor(file);
  try {
    const summary = await summarizeConversation(turns);
    if (isSessionExcluded(db, sessionId)) return;
    if (summary === REFUSED_SUMMARY && archiveFileExists(summaryPath)) return console.log('  Summary refused, keeping the existing one');
    writeSummary(summaryPath, summary);
    console.log(`  Created summary: ${summary.split(/\s+/).length} words`);
  } catch (error) {
    // A stale summary must go: while it is there nobody makes another.
    if (!isSessionExcluded(db, sessionId)) removeArchiveFile(summaryPath);
    console.error(`  Summary failed (re-indexing continues; the summary is redone later): ${messageOf(error)}`);
  }
}

/**
 * Index and summarize what `verify` has found missing. Returns the conversations with which that failed. A rebuild
 * passes `addVectors`: it still has the vectors of most turns.
 */
export async function repair(
  db: Database.Database, issues: VerificationResult, options: RepairOptions = {}, addVectors?: (ids: string[]) => Promise<void>,
): Promise<{ failed: Failure[] }> {
  const plan = planRepair(issues, options);
  for (const line of plan.lines) console.log(line);
  if (plan.overThreshold.length > 0 && !options.yes) {
    throw new RepairAbortedError(`repair stopped before changing anything — ${plan.overThreshold.join('; ')}. Re-run with --yes to go ahead.`);
  }
  console.log('Repairing index...');
  ensureTextIndex(db);
  if (options.pruneMissing) pruneMissingRows(db, issues.orphaned);
  else if (issues.orphaned.length > 0) {
    console.log(`${issues.orphaned.length} index row(s) point at a file that is gone — kept (run with --prune-missing to back them up and delete them)`);
  }

  const { indexExchanges } = await import('./index-exchanges.js'); // brings the embedding runtime, which verify does without
  const failed: Failure[] = [];
  for (const { project, path: file, agent } of new Map([...plan.reindex, ...plan.summarize]).values()) {
    console.log(`${plan.reindex.has(file) ? 'Re-indexing' : 'Summarizing'}: ${file}`);
    try {
      const { exchanges, excluded, sessionId } = await parseForIndex(db, file, project);
      const turns = exchanges.filter(shouldIndexExchange);
      const reason = (isExcludedProject(project) && 'excluded project') || (excluded && 'exclusion marker') || (turns.length === 0 && 'no exchanges');
      if (reason) {
        console.log(`  Skipped (${reason})`);
        continue;
      }
      if (plan.summarize.has(file)) await summarize(db, file, turns, sessionId);
      if (!plan.reindex.has(file) || isSessionExcluded(db, sessionId)) continue; // opted out while the model was at work
      const { indexed, unchanged } = await indexExchanges(db, turns, { codingAgent: agent, vectorsLater: addVectors !== undefined });
      await addVectors?.(turns.map((turn) => turn.id));
      console.log(`  Indexed ${indexed} exchanges (${unchanged} already current)`);
    } catch (error) {
      failed.push({ path: file, error: messageOf(error) });
      console.error(`Failed to re-index ${file}:`, error);
    }
  }
  if (issues.corrupted.length > 0) {
    console.log('\n⚠️  Unreadable files (manual review needed):');
    for (const { path: file, error } of issues.corrupted) console.log(`  ${file}: ${error}`);
  }
  console.log(failed.length > 0 ? `⚠️  Repair finished with ${failed.length} failed conversation(s).` : '✅ Repair complete.');
  return { failed };
}

async function withDatabase<T>(work: (db: Database.Database) => Promise<T>): Promise<T> {
  const db = initDatabase();
  try { return await work(db); } finally { db.close(); }
}
export const verifyIndex = (): Promise<VerificationResult> => withDatabase(verify);
export const repairIndex = (issues: VerificationResult, options?: RepairOptions) => withDatabase((db) => repair(db, issues, options));
