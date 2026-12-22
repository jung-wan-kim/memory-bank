#!/usr/bin/env node
/** memory-bank <command>: runs the program of that command, in this process. */
import { fileURLToPath } from 'node:url';
import { ensureNativeAbi } from '../dist/node-abi.js';

const PROGRAMS = {
  sync: ['../dist/sync-cli.js'],
  index: ['./index-conversations.js'],
  search: ['../dist/search-cli.js'],
  show: ['../dist/show-cli.js'],
  stats: ['../dist/stats-cli.js'],
  analyze: ['../dist/analyze-cli.js'],
  tag: ['../dist/tag-cli.js'],
  tags: ['../dist/tag-cli.js', '--browse'],
};
const HELP = `memory-bank - Manage and search Claude Code conversations

USAGE:
  memory-bank <command> [options]

COMMANDS:
  sync        Sync conversations from ~/.claude/projects and index them
  index       Index conversations for search
  search      Search indexed conversations
  show        Display a conversation in readable format
  stats       Show index statistics
  analyze     Analyze full conversation history (coverage, projects, facts)
  tag, tags   Label facts, and browse the labels

Run 'memory-bank <command> --help' for command-specific help.

EXAMPLES:
  memory-bank index --cleanup                                       # index what is not indexed yet
  memory-bank search "React Router auth"
  memory-bank show path/to/conversation.jsonl
  memory-bank show --format html conversation.jsonl > output.html`;

const [command, ...args] = process.argv.slice(2);
if (command === undefined || command === '--help' || command === '-h') {
  console.log(HELP);
} else if (!Object.hasOwn(PROGRAMS, command)) {
  console.error(`Unknown command: ${command}\nTry: memory-bank --help`);
  process.exitCode = 1;
} else {
  ensureNativeAbi('memory-bank');
  const [program, ...first] = PROGRAMS[command];
  process.argv = [process.execPath, fileURLToPath(new URL(program, import.meta.url)), ...first, ...args];
  await import(program);
}
