import { summarizeConversations } from './summaries.js';
import { conversationSources, syncConversations, type SyncRun } from './sync.js';

/** The commands that index on request (index-cli.ts): a sync, of all conversations or some, and as many summaries as it takes. */

/** Write the summaries that are wanted, and say what could not be done. */
async function finish(run: SyncRun, files: readonly string[], concurrency: number, noSummaries: boolean): Promise<SyncRun> {
  if (noSummaries) console.log('⚠️  Running in no-summaries mode (skipping AI summaries)');
  else await summarizeConversations(files, run, { limit: Infinity, width: concurrency, quietMs: 0 });
  for (const { file, error } of run.errors) console.error(`  ✗ ${file}: ${error}`);
  return run;
}

/** Everything, whatever the index has already. */
export async function indexConversations(concurrency = 1, noSummaries = false): Promise<SyncRun> {
  console.log('Scanning for conversation files...');
  const run = await syncConversations(conversationSources(), { again: true });
  await finish(run, run.files, concurrency, noSummaries);
  console.log(`\n✅ Indexing complete! Conversations: ${run.read.length}, Exchanges: ${run.turns}`);
  return run;
}

/** What the index does not have. */
export async function indexUnprocessed(concurrency = 1, noSummaries = false): Promise<SyncRun> {
  console.log('Finding unprocessed conversations...');
  const run = await syncConversations(conversationSources());
  if (run.read.length === 0 && run.errors.length === 0) {
    console.log('✅ All conversations are already processed!');
    return run;
  }
  console.log(`Found ${run.read.length} unprocessed conversations`);
  await finish(run, run.read, concurrency, noSummaries);
  console.log(`\n✅ Processed ${run.read.length} conversations`);
  return run;
}

export async function indexSession(sessionId: string, concurrency = 1, noSummaries = false): Promise<SyncRun> {
  console.log(`Indexing session: ${sessionId}`);
  const run = await syncConversations(conversationSources(), { sessionId });
  await finish(run, run.excluded.length > 0 ? [] : run.files, concurrency, noSummaries);
  if (run.excluded.length > 0) console.log(`Session ${sessionId} carries an exclusion marker — not indexed`);
  else if (run.files.length > 0) console.log(`✅ Indexed session ${sessionId}: ${run.turns} exchanges`);
  else console.log(`Session ${sessionId} not found`);
  return run;
}
