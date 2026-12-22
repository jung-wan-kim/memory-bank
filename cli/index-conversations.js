#!/usr/bin/env node
/** The same as `memory-bank index`: which command of dist/index-cli.js an option stands for. */
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ensureNativeAbi } from '../dist/node-abi.js';

const COMMANDS = { '--session': 'index-session', '--cleanup': 'index-cleanup', '--verify': 'verify', '--repair': 'repair', '--rebuild': 'rebuild' };
const HELP = `index-conversations - Index and manage conversation archives

USAGE:
  index-conversations [COMMAND] [OPTIONS]

COMMANDS:
  (default)      Index all conversations
  --cleanup      Process only unindexed conversations (fast, cheap)
  --session ID   Index specific session (used by hook)
  --verify       Check index health (read-only)
  --repair       Re-index and summarize what --verify found (prints its plan first)
  --rebuild      Empty the conversation index and re-create it from the archive.
                 Facts, ontology and tags are preserved (requires confirmation)

OPTIONS:
  --concurrency N, -c N  Parallel summarization (1-16, default: 1)
  --no-summaries         Skip AI summary generation (free, but no summaries in results)
  --help, -h             Show this help

REPAIR OPTIONS:
  --prune-missing    Also delete index rows whose archive file is gone (they are
                     backed up first; without it they are only reported)
  --yes              Go ahead although a count of the plan is over its limit: 5% of
                     the exchanges to delete, of the conversations to re-index or to
                     summarize (each at least 20), or more than 100 summary (LLM)
                     calls. Without it the repair changes nothing and says which.

REBUILD OPTIONS:
  --allow-index-loss Clear exchanges that cannot be re-created too (they are backed
                     up first). A rebuild re-reads the files directly inside each
                     project folder of the archive; when others are indexed it is
                     refused without this.
  --reset-summaries  Also delete every summary file (re-made later, one LLM call
                     each). Without it a rebuild makes no call and keeps them.
  Close the other Claude Code sessions first: when one of them indexes a file while
  the backup is written, it ends with "rebuild stopped — nothing was cleared".

EXAMPLES:
  index-conversations --cleanup --concurrency 8    # initial setup, 8 summaries at a time
  index-conversations --cleanup --no-summaries     # free, fast
  index-conversations --verify                     # now and then; then --repair if issues are found

SEE ALSO:
  docs/index-maintenance.md (in the plugin repository) - what --verify, --repair
  and --rebuild read, change and refuse to do`;

const WARNING = `⚠️  This will EMPTY the conversation index (exchanges, tool calls, vectors, text index)
   and re-create it from the conversation archive.
   If some indexed exchanges cannot be re-created from the archive, the rebuild
   stops before changing anything and says how many (--allow-index-loss overrides).
   Facts are preserved — facts, ontology, relations and tags are not touched,
   and a backup of them is written first. Only the conversation index is regenerated.
   Close the other Claude Code sessions first: if another process indexes while the
   backup is being written, the rebuild ends with "rebuild stopped — nothing was cleared".`;

/** Whether "yes" is typed; the end of the input is a no. */
const isConfirmed = () => new Promise((resolve) => {
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  ask.on('close', () => resolve(false));
  ask.question('Are you sure? [yes/NO]: ', (answer) => {
    resolve(answer.trim().toLowerCase() === 'yes');
    ask.close();
  });
});

const given = process.argv.slice(2);
const command = Object.hasOwn(COMMANDS, given[0] ?? '') ? COMMANDS[given.shift()] : 'index-all';
if (given.includes('--help') || given.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}
if (command === 'rebuild') {
  console.log(WARNING);
  if (!await isConfirmed()) {
    console.log('Cancelled');
    process.exit(0);
  }
  given.splice(0, given.length, '--yes', ...given.filter((arg) => arg !== '--yes'));
}
ensureNativeAbi('index-conversations');
const program = '../dist/index-cli.js';
process.argv = [process.execPath, fileURLToPath(new URL(program, import.meta.url)), command, ...given];
await import(program);
