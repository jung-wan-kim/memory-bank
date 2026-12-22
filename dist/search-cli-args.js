import { parseCliArgs } from './cli-args.js';
/**
 * Arguments of `memory-bank search`. What is not known, or cannot be used, is an error before anything is searched, and
 * never a word to search for.
 */
export const SEARCH_USAGE = `
Usage: memory-bank search [OPTIONS] <query> [query2 ...]

Search indexed conversations by meaning, by keyword, or both.

MODES (one query):
  --both         Semantic + keyword, merged (default)
  --vector       Semantic similarity only
  --text         Keyword only: turns with every word of the query, and when there are none, with some of them
                 (word by word, not an exact phrase — use it for identifiers, error codes, SHAs)

OPTIONS:
  --after DATE     Only conversations on or after YYYY-MM-DD
  --before DATE    Only conversations before YYYY-MM-DD
  --limit N        Max results, 1-50 (default: 10)
  --include-noise  Also return machine-generated turns (sub-agent warm-ups, other plugins' observer prompts)
  --               Everything after this is a query, even if it starts with a dash
  --help, -h       Show this help

EXAMPLES:
  # Semantic + keyword search
  memory-bank search "React Router authentication errors"

  # Find an identifier
  memory-bank search --text "a1b2c3d4e5f6"

  # Time filtering
  memory-bank search --after 2025-09-01 "refactoring"

  # Explicit combined mode
  memory-bank search --both "React Router data loading"

  # Multi-concept search (AND - exchanges containing every word first, then conversations
  # semantically near every concept)
  memory-bank search "React Router" "authentication" "JWT"
`;
const MODES = { '--both': 'both', '--vector': 'vector', '--text': 'text' };
const WITH_VALUE = ['--after', '--before', '--limit'];
const FLAGS = [...Object.keys(MODES), '--include-noise'];
export function parseSearchArgs(argv) {
    const options = [];
    const queries = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--') {
            queries.push(...argv.slice(i + 1));
            break;
        }
        if (arg === '--help' || arg === '-h')
            return { kind: 'help' };
        if (arg === '-' || !arg.startsWith('-'))
            queries.push(arg);
        else if (WITH_VALUE.includes(arg))
            options.push(arg, ...argv.slice(++i, i + 1));
        else if (!FLAGS.includes(arg) && !WITH_VALUE.includes(arg.split('=')[0])) {
            throw new Error(`unknown option: ${arg} (a query that starts with a dash goes after --)`);
        }
        else if (!options.includes(arg))
            options.push(arg);
    }
    const { values, flags } = parseCliArgs(options, { values: WITH_VALUE, flags: FLAGS });
    const modes = [...flags].filter((flag) => flag in MODES);
    if (modes.length > 1)
        throw new Error(`use one of --vector, --text, --both (got ${modes[0]} and ${modes[1]})`);
    const limit = values['--limit'] ?? '10';
    if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 50) {
        throw new Error(`--limit must be an integer from 1 to 50 (got ${JSON.stringify(limit)})`);
    }
    for (const name of ['--after', '--before']) {
        if (name in values && !/^\d{4}-\d{2}-\d{2}$/.test(values[name])) {
            throw new Error(`${name} must be a date in YYYY-MM-DD form (got ${JSON.stringify(values[name])})`);
        }
    }
    if (queries.length === 0)
        throw new Error('no search query given');
    if (queries.length > 1 && modes.length > 0) {
        throw new Error(`${modes[0]} applies to one query; a multi-concept search (several queries) does not take a mode`);
    }
    return {
        kind: 'search', mode: modes.length > 0 ? MODES[modes[0]] : MODES['--both'], limit: Number(limit),
        after: values['--after'], before: values['--before'], includeNoise: flags.has('--include-noise'), queries,
    };
}
