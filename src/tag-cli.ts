import { initDatabase } from './db.js';
import { addFactTags, findFactsByTags, getFactTags, listTags, removeFactTags, setFactTags } from './fact-tags.js';
import { messageOf } from './text.js';

const HELP = `
Usage: memory-bank tag <fact-id> [tags...] [options]
       memory-bank tags [options]

You control the labels on a fact. They survive reclassification and re-embedding.
When consolidation changes the wording, the previous verified review moves to
history. The new wording keeps its other labels.

TAG A FACT
  memory-bank tag <fact-id> verified reviewed   Add tags
  memory-bank tag <fact-id> --remove draft      Remove tags
  memory-bank tag <fact-id> --set a b           Replace all tags
  memory-bank tag <fact-id> --clear             Remove every tag
  memory-bank tag <fact-id>                     Show current tags

BROWSE
  memory-bank tags                              Tag index (tag -> count)
  memory-bank tags --project <path>             Scope the index to a project
  memory-bank tags --find mobile billing        Facts carrying ALL these tags
  memory-bank tags --find mobile --any          Facts carrying ANY of them
  memory-bank tags --find verified --limit 100

NOTES
  - Tags are normalized: trimmed, inner spaces become '-', lowercased.
    "Needs Check" and "needs-check" are the same tag.
  - Allowed characters: letters (Korean included), digits, - _ . / :
  - Max 64 chars per tag, 32 tags per fact.
  - Get fact ids from: memory-bank search, or the MCP search_facts tool.
`;

const args = process.argv.slice(2);
const isBrowsing = args.includes('--browse');
/** The words after a flag up to the next one, or undefined when it is not there. */
function after(flag: string): string[] | undefined {
  if (!args.includes(flag)) return undefined;
  const rest = args.slice(args.indexOf(flag) + 1);
  const end = rest.findIndex((word) => word.startsWith('--'));
  return end < 0 ? rest : rest.slice(0, end);
}
const listed = (tags: readonly string[] = []): string => tags.join(', ') || '(none)';

function browse(db: ReturnType<typeof initDatabase>): string[] {
  const project = after('--project')?.[0] || process.cwd();
  const wanted = after('--find');
  if (wanted) {
    if (wanted.length === 0) throw new Error('--find needs at least one tag');
    const limit = after('--limit')?.[0] ?? '50';
    if (!/^[1-9]\d*$/.test(limit)) throw new Error(`--limit needs a number, not "${limit}"`);
    const match = args.includes('--any') ? 'any' : 'all';
    const facts = findFactsByTags(db, wanted, { project, match, limit: Number(limit) });
    return [`Facts tagged ${wanted.join(match === 'any' ? ' OR ' : ' AND ')} — ${facts.length} result(s)\n`, ...facts.map((fact) =>
      `[${fact.category}] ${fact.fact}\n  id:    ${fact.id}\n  tags:  ${listed(fact.tags)}\n  scope: ${fact.scope_type}${fact.scope_project ? ` (${fact.scope_project})` : ''}\n`)];
  }
  const index = listTags(db, { project });
  if (index.length === 0) {
    return ['No tags yet.\n', 'Tags are user-assigned — the extraction pipeline never creates them.', 'Start with:  memory-bank tag <fact-id> <your-label>'];
  }
  const width = Math.max(...index.map(({ tag }) => tag.length));
  return [`${index.length} distinct tag(s) — project: ${project}\n`, ...index.map(({ tag, count }) => `  ${tag.padEnd(width)}  ${count}`)];
}

function tagFact(db: ReturnType<typeof initDatabase>): string[] {
  const [factId, ...words] = args;
  if (factId.startsWith('--')) throw new Error('Usage: memory-bank tag <fact-id> [tags...]');
  const unknown = words.find((word) => word.startsWith('--') && !['--clear', '--set', '--remove'].includes(word));
  if (unknown) throw new Error(`unknown option ${unknown}`);
  const now = (tags: string[]): string => `Tags on ${factId}: ${listed(tags)}`;
  if (args.includes('--clear')) {
    setFactTags(db, factId, []);
    return [`Cleared all tags on ${factId}`];
  }
  const [set, drop] = [after('--set'), after('--remove')];
  if (set) return [now(setFactTags(db, factId, set))];
  if (drop) {
    const { tags, removed, absent } = removeFactTags(db, factId, drop);
    return [...(removed.length > 0 ? [`Removed: ${removed.join(', ')}`] : []), ...(absent.length > 0 ? [`Not present: ${absent.join(', ')}`] : []), now(tags)];
  }
  if (words.length === 0) return [now(getFactTags(db, factId))];
  const { tags, added } = addFactTags(db, factId, words);
  return [`Added: ${added.join(', ') || '(already present)'}`, now(tags)];
}

if (args.includes('--help') || args.includes('-h') || args.length === 0) {
  console.log(HELP);
  process.exit(0);
}
const db = initDatabase();
try {
  for (const line of isBrowsing ? browse(db) : tagFact(db)) console.log(line);
} catch (error) {
  console.error(`Error: ${messageOf(error)}`);
  process.exitCode = 1;
} finally {
  db.close();
}
