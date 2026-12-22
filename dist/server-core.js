/**
 * The memory-bank MCP tools: what they are called, what they take, and what they answer.
 * Importing this module starts nothing; createMemoryBankServer() builds one MCP server for one session.
 */
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { generateEmbedding, initEmbeddings } from './embeddings.js';
import { addFactTags, findFactsByTags, listTags, removeFactTags, setFactTags } from './fact-tags.js';
import { saidOn } from './fact-text.js';
import { formatCrossProjectInsights, formatFactSearch, formatFactTrace, formatGraphExploration, formatGraphStats } from './facts-tool.js';
import { formatOntologyBrowse, ONTOLOGY_MAX_CATEGORIES, ONTOLOGY_MAX_OUTPUT_CHARS } from './ontology-browse.js';
import { getAgentSources, getArchiveDir } from './paths.js';
import { ownVersion } from './proc.js';
import { ACCESS_DENIED_MESSAGE, resolveReadableConversation } from './read-guard.js';
import { clipLine, RELATED_MAX_CHARS } from './related-format.js';
import { closestToConcepts, formatKnowledgeContext, formatMultiConceptResults, formatResults, getKnowledgeContext, getSearchDb, multiConceptResultsToJson, searchConversationsDetailed, searchMultipleConcepts, searchResultsToJson, } from './search.js';
import { sessionLlmEnv, sessionProject } from './session-context.js';
import { READ_MAX_BLOCK_CHARS, READ_MAX_OUTPUT_CHARS, readConversationRange } from './show.js';
import { isLocked } from './sql.js';
import { head, messageOf } from './text.js';
/** Related decisions listed under an ask_avatar answer. */
const AVATAR_MAX_RELATED_LISTED = 10;
/** The longest answer of a tool, except for JSON, which is made of a limited number of clipped texts. */
export const ANSWER_MAX_CHARS = 100_000; // configurable-ok
const LOCK_WAIT_MS = 5_000; // configurable-ok
// Every text has a limit: a server of many sessions must not work for minutes on what one of them passes.
const question = (what = 'Query') => z.string()
    .min(2, `${what} must be at least 2 characters`)
    .max(10000, `${what} too long (max 10000 chars)`);
const name = () => z.string().max(200).optional();
const codingAgent = () => name().describe('Filter by coding agent (e.g., "claude-code", "codex", "opencode")');
const date = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format').optional();
const count = (min, max) => (max === undefined ? z.number().int().min(min) : z.number().int().min(min).max(max));
const project = () => z.string().max(500).optional();
/** Tags are 64 characters long at most, but for some that other programs gave: `longest` is for the ones that are only looked for. */
const tagList = (longest = 64) => z.array(z.string().min(1).max(longest)).max(32).optional();
/** Ties the type of `run`'s parameters to the schema the tool is called with. */
function tool(definition) {
    return definition;
}
/** The fact tools: embed the query, then format what the database answers. */
async function aboutFacts(query, format) {
    await initEmbeddings();
    const embedding = await generateEmbedding(query, 'query');
    return { text: format(getSearchDb(), embedding) };
}
/**
 * Write all of it or nothing. When another process has the write lock, this waits between its attempts and not inside
 * one: the other sessions of this server are answered meanwhile.
 */
async function inOneWrite(write) {
    for (const until = Date.now() + LOCK_WAIT_MS;;) {
        const db = getSearchDb();
        db.pragma('busy_timeout = 0');
        try {
            return db.transaction(() => write(db)).immediate();
        }
        catch (error) {
            if (!isLocked(error) || Date.now() > until)
                throw error;
        }
        finally {
            db.pragma(`busy_timeout = ${LOCK_WAIT_MS}`);
        }
        await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
}
/**
 * The file `read` opens: checked again until the answer settles, because the reader picks between the plain
 * and the `.zst` variant once more and that pick may be a link out of the archive.
 */
function resolveReadTarget(requestedPath, roots, baseDir) {
    let file = resolveReadableConversation(requestedPath, roots, baseDir);
    for (let hop = 0; hop < 8; hop++) {
        const again = resolveReadableConversation(file, roots, baseDir);
        if (again === file)
            return file;
        file = again;
    }
    throw new Error(ACCESS_DENIED_MESSAGE);
}
const TOOLS = [
    tool({
        name: 'search',
        title: 'Search Episodic Memory',
        description: `Gives you memory across sessions. You don't automatically remember past conversations - this tool restores context by searching them. Use BEFORE every task to recover decisions, solutions, and avoid reinventing work. Single string for semantic + keyword search or array of 2-5 concepts for AND matching. Returns at most \`limit\` ranked results with project, date, the passages that match, word for word and each with its line ("L301: …" — often this already is the answer), and "Lines A-B in <path>" — pass those to the read tool for the whole message, or the "whole turn" lines for the exchange from question to answer. "N% match" is a semantic hit, "keyword match" a keyword-only hit. The percentage is the cosine similarity of the embeddings: with this model even unrelated text scores 85-89% and a strong hit about 90% — use it to compare the hits of one answer, not as a confidence. Machine-generated turns (sub-agent warm-ups, other plugins' observer prompts) are left out unless include_noise is true. A closing "Note:" line means the search was cut short, not that nothing exists.`,
        input: z.object({
            query: z.union([
                question(),
                z.array(question('Concept'))
                    .min(2, 'Must provide at least 2 concepts for multi-concept search')
                    .max(5, 'Cannot search more than 5 concepts at once'),
            ]),
            mode: z.enum(['vector', 'text', 'both']).default('both'),
            limit: count(1, 50).default(10),
            after: date(),
            before: date(),
            coding_agent: codingAgent(),
            include_noise: z.boolean().default(false)
                .describe('Also return machine-generated turns (sub-agent "Warmup" turns, other plugins\' observer prompts)'),
            response_format: z.enum(['markdown', 'json']).default('markdown'),
        }).strict(),
        run: async ({ query, mode, response_format, ...options }) => {
            const json = response_format === 'json';
            if (Array.isArray(query)) {
                const results = await searchMultipleConcepts(query, options);
                const closest = await closestToConcepts(query, options, results);
                return { text: json ? multiConceptResultsToJson(results, query, closest) : await formatMultiConceptResults(results, query, closest) };
            }
            const { results, meta } = await searchConversationsDetailed(query, { ...options, mode });
            if (json)
                return { text: searchResultsToJson(results, meta, mode) };
            return { text: await formatResults(results, meta) + await relatedKnowledge(query) };
        },
    }),
    tool({
        name: 'read',
        title: 'Show Full Conversation',
        description: `Read a conversation (or a line range of it) after finding relevant results with search. Essential for understanding the complete rationale, evolution, and gotchas behind past decisions. Pass the "Lines A-B" range a search result reports as startLine/endLine (1-indexed, inclusive). One call returns at most ${READ_MAX_OUTPUT_CHARS} characters: a longer range ends with "Output truncated … Continue with startLine=N" — call again with every value that line names. When the answer stopped inside one message longer than the limit, the line also names startChar=M (without it the message starts over), so a message of any length can be read to its end. Tool inputs/results longer than ${READ_MAX_BLOCK_CHARS} characters are clipped ("…[+N chars not shown …]") unless full is true. A range outside the file is an error that names the file's line count.`,
        input: z.object({
            path: z.string().min(1, 'Path is required').max(4096),
            startLine: count(1).optional(),
            endLine: count(1).optional(),
            startChar: count(0).optional()
                .describe('Characters to skip of the first message shown — the value a truncated answer names when it stopped inside one long message'),
            full: z.boolean().default(false).describe('Show tool inputs and results whole instead of clipping each'),
        }).strict(),
        run: async ({ path: requested, ...range }, ctx) => {
            const roots = [getArchiveDir(), path.join(os.homedir(), '.claude', 'projects'), ...getAgentSources().map((s) => s.sourceDir)];
            const file = resolveReadTarget(requested, roots, ctx.cwd);
            return { text: await readConversationRange(file, { ...range, locale: ctx.locale }) };
        },
    }),
    tool({
        name: 'search_facts',
        title: 'Search Facts',
        description: 'Search extracted facts from past conversations. Returns project-scoped and global facts. Facts are long-term knowledge automatically extracted and consolidated from conversations.',
        input: z.object({
            query: question().describe('Search query for facts'),
            project: project().describe("Project path to scope the search (defaults to the session's working directory)"),
            category: z.enum(['decision', 'preference', 'pattern', 'knowledge', 'constraint']).optional().describe('Filter by fact category'),
            coding_agent: codingAgent(),
            tags: tagList(500).describe('Filter to facts carrying ALL of these user tags (see list_tags)'),
            include_revisions: z.boolean().default(false).describe('Include revision history'),
            limit: count(1, 50).default(10).describe('Max results'),
        }).strict(),
        run: (params, ctx) => {
            const scope = sessionProject(ctx, params.project);
            return aboutFacts(params.query, (db, embedding) => formatFactSearch(db, embedding, { ...params, project: scope }));
        },
    }),
    tool({
        name: 'tag_fact',
        title: 'Tag Fact',
        description: 'Attach or remove user tags on a fact. Tags are the one labelling axis the user controls directly — the ontology (domain/category) is LLM-generated and not user-addressable. Use for review layers ("verified", "needs-check"), grouping that crosses project scope ("mobile", "billing"), or case collection ("bug-report"). Get fact ids from search_facts.',
        annotations: { readOnlyHint: false },
        input: z.object({
            fact_id: z.string().min(1).max(200).describe('Fact id shown in search_facts results'),
            add: tagList().describe('Tags to add'),
            remove: tagList(500).describe('Tags to remove'),
            set: tagList().describe('Replace all tags; [] clears'),
        }).strict(),
        run: ({ fact_id, add, remove, set }) => {
            if (!add && !remove && !set)
                return { text: 'Nothing to do: pass add, remove, or set.', isError: true };
            return inOneWrite((db) => {
                const lines = [];
                let tags = [];
                if (set) {
                    tags = setFactTags(db, fact_id, set);
                    lines.push(`Set tags: ${tags.join(', ') || '(cleared)'}`);
                }
                if (add) {
                    const result = addFactTags(db, fact_id, add);
                    tags = result.tags;
                    lines.push(`Added: ${result.added.join(', ') || '(already present)'}`);
                }
                if (remove) {
                    const result = removeFactTags(db, fact_id, remove);
                    tags = result.tags;
                    lines.push(`Removed: ${result.removed.join(', ') || '(none matched)'}`);
                    if (result.absent.length)
                        lines.push(`Not present: ${result.absent.join(', ')}`);
                }
                return { text: `# Tagged ${fact_id}\n\n${lines.join('\n')}\n\nCurrent tags: ${tags.join(', ') || '(none)'}\n` };
            });
        },
    }),
    tool({
        name: 'list_tags',
        title: 'List Tags',
        description: 'Browse user tags. With no arguments, returns the tag index (tag -> fact count). With `tags`, returns the facts carrying them — this is how a tag becomes a custom group that ignores project scope.',
        input: z.object({
            project: project().describe("Project path to scope by (defaults to the session's working directory)"),
            tags: tagList(500).describe('List facts carrying these tags'),
            match: z.enum(['all', 'any']).default('all'),
            limit: count(1, 200).default(50),
        }).strict(),
        run: ({ tags, match, limit, ...params }, ctx) => {
            const scope = sessionProject(ctx, params.project);
            if (!tags?.length) {
                const index = listTags(getSearchDb(), { project: scope, locale: ctx.locale });
                const body = index.map(({ tag, count: facts }) => `- ${tag} (${facts})\n`).join('')
                    || '_No tags yet. Tags are user-assigned — the automatic pipeline never creates them._\n';
                return { text: `# Tag index\n\nProject: ${scope}\nDistinct tags: ${index.length}\n\n${body}` };
            }
            const facts = findFactsByTags(getSearchDb(), tags, { project: scope, match, limit });
            const body = facts.map((fact) => `## [${fact.category}] ${fact.fact}\n- ID: ${fact.id}\n- Tags: ${(fact.tags ?? []).join(', ')}\n`
                + `- Scope: ${fact.scope_type}${fact.scope_project ? ` (${fact.scope_project})` : ''}\n\n`).join('') || '_No facts carry these tags._\n';
            const title = tags.join(match === 'any' ? ' OR ' : ' AND ');
            return { text: `# Facts tagged ${title}\n\nProject: ${scope}\nResults: ${facts.length}\n\n${body}` };
        },
    }),
    tool({
        name: 'search_ontology',
        title: 'Search Ontology',
        description: `Browse the ontology hierarchy (Domain > Category > Facts) level by level. Without a filter: every domain with its largest categories and their fact counts (no fact text). With \`domain\`: up to ${ONTOLOGY_MAX_CATEGORIES} of that domain's categories (\`category_offset\` lists the ones after them). With \`category\` (or facts_per_category > 0): the top facts of each matching category. One answer is at most ${ONTOLOGY_MAX_OUTPUT_CHARS} characters and states what it left out — narrow the domain/category filter to reach it; use search_facts to find facts by meaning.`,
        input: z.object({
            domain: name().describe('Filter by domain name (partial, case-insensitive)'),
            category: name().describe('Filter by category name (partial, case-insensitive)'),
            include_relations: z.boolean().default(false).describe('Include 1-hop relations for each fact shown (at most 5 per fact)'),
            facts_per_category: count(0, 50).optional()
                .describe('Facts shown per category, most confirmed first (0 = names and counts only). Default: 5 with a category filter, otherwise 0'),
            max_categories: count(1, ONTOLOGY_MAX_CATEGORIES).optional()
                .describe('Categories listed per domain, largest first. Default: 8 (200 with a domain filter) without facts, 20 with'),
            category_offset: count(0).optional()
                .describe('Categories to skip per domain (largest first) — lists the ones behind max_categories. Default 0'),
        }).strict(),
        run: (params, ctx) => ({ text: formatOntologyBrowse(getSearchDb(), params, ctx.locale) }),
    }),
    tool({
        name: 'ask_avatar',
        title: 'Ask Avatar',
        description: 'Ask the user\'s technical alter ego a question. Returns an answer grounded in past decisions and preferences, with cited sources and confidence level.',
        annotations: { idempotentHint: false },
        input: z.object({
            question: question('Question').describe('Question to ask'),
            project: project().describe('Project path to scope the search (optional)'),
        }).strict(),
        run: (params, ctx) => {
            const scope = sessionProject(ctx, params.project);
            const llmEnv = sessionLlmEnv(ctx);
            return answerAsAvatar(getSearchDb(), params, scope, llmEnv);
        },
    }),
    tool({
        name: 'trace_fact',
        title: 'Trace Fact Provenance',
        description: 'Trace a fact back to its source conversations. Shows the original exchanges that led to a knowledge graph fact, providing full provenance and context.',
        input: z.object({
            query: question().describe('Search query to find the fact to trace'),
            project: project().describe('Project path to scope the search (optional)'),
            limit: count(1, 10).default(3).describe('Max facts to trace'),
        }).strict(),
        run: (params, ctx) => {
            const scope = sessionProject(ctx, params.project);
            return aboutFacts(params.query, (db, embedding) => formatFactTrace(db, embedding, { ...params, project: scope }));
        },
    }),
    tool({
        name: 'graph_stats',
        title: 'Knowledge Graph Stats',
        description: 'Get knowledge graph statistics: total facts, domains, categories, relations, and top domains by fact count. Useful for understanding what knowledge has been accumulated. The totals are always of the whole graph (every project).',
        input: z.object({
            project: project().describe('Accepted for compatibility and not applied: the totals always cover the whole graph'),
        }).strict(),
        run: (params) => ({
            text: formatGraphStats(getSearchDb())
                + (params.project === undefined ? '' : '_Note: `project` is not applied: these totals cover the whole graph (every project)._\n'),
        }),
    }),
    tool({
        name: 'cross_project_insights',
        title: 'Cross-Project Insights',
        description: 'Find similar decisions and patterns from OTHER projects. Useful for knowledge transfer — see how similar problems were solved in different projects.',
        input: z.object({
            query: question().describe('Topic or decision to find cross-project insights for'),
            current_project: project().describe('Current project path (results from this project are excluded)'),
            limit: count(1, 20).default(5).describe('Max results'),
        }).strict(),
        run: (params, ctx) => aboutFacts(params.query, (db, embedding) => formatCrossProjectInsights(db, embedding, {
            ...params, currentProject: sessionProject(ctx, params.current_project, 'current_project'),
        })),
    }),
    tool({
        name: 'explore_graph',
        title: 'Explore Knowledge Graph',
        description: 'Explore the knowledge graph starting from a fact or topic. Performs multi-hop traversal to discover indirectly connected knowledge, patterns, and decision chains.',
        input: z.object({
            query: question().describe('Starting topic or fact to explore from'),
            hops: count(1, 3).default(2).describe('Graph traversal depth (1-3 hops)'),
            project: project().describe('Project scope (optional)'),
        }).strict(),
        run: (params) => aboutFacts(params.query, (db, embedding) => formatGraphExploration(db, embedding, params)),
    }),
];
async function relatedKnowledge(query) {
    try {
        return formatKnowledgeContext(await getKnowledgeContext(query, null, 3));
    }
    catch (error) {
        const message = messageOf(error);
        console.error(`memory-bank search: related knowledge unavailable: ${message}`);
        return `\n---\n_Related knowledge unavailable: ${message}_\n`;
    }
}
const CONFIDENCE_LABELS = [[0.9, 'HIGH'], [0.7, 'MEDIUM'], [0.5, 'LOW'], [-Infinity, 'INSUFFICIENT']];
async function answerAsAvatar(db, params, project, llmEnv) {
    const { askAvatar } = await import('./avatar-responder.js'); // with it comes the Agent SDK, which only this tool needs
    const result = await askAvatar(db, params.question, project, { childEnv: llmEnv });
    const [, label] = CONFIDENCE_LABELS.find(([from]) => result.confidence >= from);
    let text = `# Avatar Response\n\n**Question:** ${params.question}\n\n**Answer:** ${result.answer}\n\n`
        + `**Confidence:** ${(result.confidence * 100).toFixed(0)}% (${label})\n\n`;
    if (result.sources.length > 0) {
        text += '## Supporting Decisions\n\n' + result.sources.map(({ domain, category, fact, relevance }) => `- **[${domain}/${category}]** ${fact.fact}\n`
            + `  - Relevance: ${(relevance * 100).toFixed(0)}% | Date: ${saidOn(fact)}\n`).join('') + '\n';
    }
    if (result.relatedDecisions.length > 0) {
        const listed = result.relatedDecisions.slice(0, AVATAR_MAX_RELATED_LISTED);
        const more = result.relatedDecisions.length - listed.length;
        text += '## Related Decisions\n\n' + listed.map(({ fact, relation }) => `- **[${relation}]** ${clipLine(fact.fact, RELATED_MAX_CHARS)} _(${saidOn(fact)})_\n`).join('');
        if (more > 0)
            text += `- _…and ${more} more related decisions._\n`;
    }
    return result.failure ? { text, isError: true } : { text };
}
/** The schema clients see: what a call may contain. */
function inputSchemaOf(input) {
    const { $schema, ...schema } = z.toJSONSchema(input, {
        io: 'input',
        override: ({ jsonSchema }) => {
            if (jsonSchema.type === 'integer')
                jsonSchema.type = 'number';
            if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER)
                delete jsonSchema.maximum;
            if (jsonSchema.anyOf) {
                jsonSchema.oneOf = jsonSchema.anyOf;
                delete jsonSchema.anyOf;
            }
        },
    });
    return schema;
}
const describeTools = () => TOOLS.map(({ name, title, description, input, annotations }) => ({
    name,
    description,
    inputSchema: inputSchemaOf(input),
    annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, ...annotations },
}));
let described;
function fitted(text) {
    if (text.length <= ANSWER_MAX_CHARS)
        return text;
    const note = `…\n\n_Output truncated: ${text.length} characters is more than one answer holds. Ask for less: a smaller limit or a narrower filter._\n`;
    return head(text, ANSWER_MAX_CHARS - note.length) + note;
}
let turn = Promise.resolve();
/** Every call starts in a turn of the event loop of its own: between two of them the server hears its other sessions. */
const ownTurn = () => {
    turn = turn.then(() => new Promise((resolve) => { setImmediate(resolve); }));
    return turn;
};
/** Errors are answered within the result, not as protocol errors. */
async function handleCallTool(ctx, request) {
    const { name, arguments: args = {} } = request.params;
    await ownTurn();
    try {
        const called = TOOLS.find((t) => t.name === name);
        if (!called)
            throw new Error(`Unknown tool: ${name}`);
        const { text, isError } = await called.run(called.input.parse(args), ctx);
        return { content: [{ type: 'text', text: args.response_format === 'json' ? text : fitted(text) }], ...(isError ? { isError } : {}) };
    }
    catch (error) {
        return { content: [{ type: 'text', text: fitted(`Error: ${messageOf(error)}`) }], isError: true };
    }
}
/** One MCP server for one session: the project, LLM settings and locale its tools use are the session's, never this process's. */
export function createMemoryBankServer(ctx) {
    const server = new Server({ name: 'memory-bank', version: ownVersion() ?? 'unknown' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: (described ??= describeTools()) }));
    server.setRequestHandler(CallToolRequestSchema, (request) => handleCallTool(ctx, request));
    return server;
}
