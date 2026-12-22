#!/usr/bin/env node
import { EventEmitter } from 'node:events';
import { parseCliArgs } from './cli-args.js';
import { indexConversations, indexSession, indexUnprocessed } from './indexer.js';
import { rebuildConversationIndex, RebuildNotConfirmedError, RebuildWouldLoseIndexError } from './rebuild.js';
import { messageOf } from './text.js';
import { RepairAbortedError, repairIndex, verifyIndex } from './verify.js';

// For the calls that write summaries, of which up to 16 run at once.
process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = '20000';
EventEmitter.defaultMaxListeners = 20;

interface Given { has: (flag: string) => boolean; concurrency: number }

/** What a command is given. An argument it does not know stops it: a mistyped flag would pass for one that is not there. */
function argumentsOf(command: string, argv: string[], flags: string[]): Given {
  try {
    const given = parseCliArgs(argv, { flags, values: ['--concurrency', '-c'] });
    const concurrency = given.values['--concurrency'] ?? given.values['-c'] ?? '1';
    if (!/^([1-9]|1[0-6])$/.test(concurrency)) throw new Error(`--concurrency takes a number from 1 to 16, not ${concurrency}`);
    return { has: (flag) => given.flags.has(flag), concurrency: Number(concurrency) };
  } catch (error) {
    console.error(`Error: ${messageOf(error)}`);
    console.error(`Accepted for ${command}: ${flags.join(' ')} --concurrency <n>`);
    process.exit(1);
  }
}

async function verify(): Promise<boolean> {
  console.log('Verifying conversation index...');
  const { notIndexed, outdated, missingSummary, orphaned, corrupted, totals } = await verifyIndex();
  console.log('\n=== Verification Results ===');
  console.log(`Not indexed: ${notIndexed.length}`);
  console.log(`Outdated files: ${outdated.length}`);
  console.log(`Missing summaries: ${missingSummary.length}`);
  console.log(`Index rows whose file is gone: ${orphaned.length} (of ${totals.exchanges})`);
  console.log(`Unreadable files: ${corrupted.length}`);
  const details = {
    'Not indexed': notIndexed.map(({ path }) => path),
    'Missing summaries': missingSummary.map(({ path }) => path),
    'Unreadable files': corrupted.map(({ path, error }) => `${path}: ${error}`),
  };
  for (const [title, lines] of Object.entries(details)) {
    if (lines.length > 0) console.log([`\n${title}:`, ...lines].join('\n  '));
  }
  if ([notIndexed, outdated, missingSummary, orphaned, corrupted].every((found) => found.length === 0)) {
    console.log('\n✅ Index is healthy!');
    return true;
  }
  console.log('\nRun with --repair to re-index and summarize; it prints its plan (rows, files, LLM calls) first.');
  console.log('Rows whose file is gone are only reported. --repair --prune-missing backs them up and deletes them.');
  return false;
}

async function repair(given: Given): Promise<boolean> {
  const options = { pruneMissing: given.has('--prune-missing'), yes: given.has('--yes'), noSummaries: given.has('--no-summaries') };
  console.log('Verifying conversation index...');
  const issues = await verifyIndex();
  const { notIndexed, outdated, missingSummary, orphaned } = issues;
  const work = [notIndexed, outdated, options.noSummaries ? [] : missingSummary, options.pruneMissing ? orphaned : []];
  if (work.some((found) => found.length > 0)) return (await repairIndex(issues, options)).failed.length === 0;
  if (orphaned.length > 0) {
    console.log(`${orphaned.length} index row(s) point at a file that is gone — kept (run with --prune-missing to back them up and delete them)`);
  }
  console.log('✅ No issues to repair!');
  return true;
}

async function rebuild(given: Given): Promise<boolean> {
  console.log('Rebuilding the conversation index (facts, ontology and tags are preserved)...');
  const { reindex } = await rebuildConversationIndex({
    yes: given.has('--yes'), allowIndexLoss: given.has('--allow-index-loss'), resetSummaries: given.has('--reset-summaries'),
  });
  if (reindex.failed.length > 0) console.error('Some conversations failed to index. Run --repair to retry them.');
  return reindex.failed.length === 0;
}

const indexing = (index: typeof indexConversations) => async (given: Given): Promise<boolean> =>
  (await index(given.concurrency, given.has('--no-summaries'))).errors.length === 0;

/** The flags a command takes, and what it does. */
const COMMANDS: Record<string, [flags: string[], run: (given: Given) => Promise<boolean>]> = {
  'verify': [[], verify],
  'repair': [['--prune-missing', '--yes', '--no-summaries'], repair],
  'rebuild': [['--yes', '--no-summaries', '--reset-summaries', '--allow-index-loss'], rebuild],
  'index-cleanup': [['--no-summaries'], indexing(indexUnprocessed)],
};

/** Runs the command and says whether all went well. */
async function main([command = 'index-all', ...argv]: string[]): Promise<boolean> {
  let [flags, run] = COMMANDS[command] ?? [['--no-summaries'], indexing(indexConversations)];
  if (command === 'index-session') {
    const sessionId = argv.shift();
    if (!sessionId) {
      console.error('Usage: index-cli index-session <session-id>');
      return false;
    }
    run = indexing((...how) => indexSession(sessionId, ...how));
  }
  return run(argumentsOf(command, argv, flags));
}

try {
  if (!await main(process.argv.slice(2))) process.exit(1);
} catch (error) {
  const isAnswer = [RepairAbortedError, RebuildNotConfirmedError, RebuildWouldLoseIndexError].some((kind) => error instanceof kind);
  if (isAnswer) console.error(`Error: ${messageOf(error)}`);
  else console.error('Error:', error);
  process.exit(1);
}
