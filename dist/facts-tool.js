import { getRevisions } from './fact-db.js';
import { searchFactsForQuery } from './fact-search.js';
import { hasTags, tagKey } from './fact-tags.js';
import { saidOn } from './fact-text.js';
import { categoryLabel } from './fact-validity.js';
import { getRelatedFacts, ontologyTree, placesOf } from './ontology-db.js';
import { clipLine, relationOf, summarizeRelated } from './related-format.js';
import { whileUnchanged } from './unchanged.js';
import { l2DistanceToSimilarity, VEC0_KNN_K_MAX } from './vectors.js';
/**
 * What the fact tools answer, given the vector of the question. An answer has a size of its own, however much the
 * database holds, and says what it leaves out.
 */
/** Conversations listed for a traced fact, which can name thousands. */
export const TRACE_MAX_SOURCES = 5; // configurable-ok
/** Connected facts listed for a seed of explore_graph, and the characters of each. */
export const EXPLORE_MAX_CONNECTED = 20; // configurable-ok
export const EXPLORE_FACT_CHARS = 300; // configurable-ok
const similarity = (distance) => l2DistanceToSimilarity(distance).toFixed(3);
const percent = (distance) => Math.round(l2DistanceToSimilarity(distance) * 100);
/** When the row was made, and when what it says now was said if that is another day. */
const datesOf = (fact) => `Created: ${fact.created_at}${saidOn(fact) === fact.created_at.slice(0, 10) ? '' : ` | Said: ${saidOn(fact)}`}`;
/** Facts of another project are not shown under one of this: they would read as decisions made here. */
const neighbours = (db, fact, project) => summarizeRelated(getRelatedFacts(db, fact.id, { project }));
const MORE = 'more related facts (explore_graph lists them)._\n';
export function formatFactSearch(db, embedding, params) {
    const { query, project, category, coding_agent: agent, limit } = params;
    const tags = (params.tags ?? []).map(tagKey).filter(Boolean);
    const agentOf = (fact) => fact.coding_agent || 'claude-code';
    // The search is told what it is for. To leave facts out of what it found would be to miss the ones behind them.
    const { results, truncated, examined } = searchFactsForQuery(db, query, embedding, {
        project, limit, foldSameText: true,
        filter: (fact) => (!category || categoryLabel(fact.category) === category) && (!agent || agentOf(fact) === agent) && hasTags(fact.tags, tags),
    });
    const places = placesOf(db, results.map(({ fact }) => fact));
    let output = `# Facts Search Results\n\nQuery: "${query}"\nProject: ${project}${agent ? ` | Agent: ${agent}` : ''}\nResults: ${results.length}\n\n`;
    if (results.length === 0)
        output += '_No matching facts found._\n';
    for (const { fact, distance, duplicateIds } of results) {
        const place = places.get(fact.id);
        output += `## [${fact.category}] ${fact.fact}\n- ID: ${fact.id}\n`;
        if (duplicateIds.length > 0)
            output += `- Same sentence also stored as: ${duplicateIds.join(', ')}\n`;
        if (fact.tags.length > 0)
            output += `- Tags: ${fact.tags.join(', ')}\n`;
        output += `- Scope: ${fact.scope_type}${fact.scope_project ? ` (${fact.scope_project})` : ''} | Agent: ${agentOf(fact)}\n`
            + `- Consolidated count: ${fact.consolidated_count} | Similarity: ${similarity(distance)}\n`
            + (place ? `- Ontology: ${place.domain}/${place.category}\n` : '')
            + `- ${datesOf(fact)}\n`;
        const revisions = params.include_revisions ? getRevisions(db, fact.id) : [];
        if (revisions.length > 0)
            output += '- Revisions:\n';
        for (const { created_at, previous_fact, new_fact, reason } of revisions)
            output += `  - ${created_at}: "${previous_fact}" → "${new_fact}" (${reason})\n`;
        const { shown, omitted } = neighbours(db, fact, project);
        if (shown.length > 0)
            output += `- Related:\n${shown.map(({ relationType, text }) => `  - [${relationType}] ${text}\n`).join('')}`;
        if (omitted > 0)
            output += `  - _…and ${omitted} ${MORE}`;
        output += '\n';
    }
    if (truncated) {
        output += `_Note: only the nearest ${examined} facts could be examined (vector ceiling ${VEC0_KNN_K_MAX}) and ${results.length} passed the project/category/agent/tag conditions — more may exist; narrow the query._\n`;
    }
    return output;
}
/** The conversations a fact was drawn from, the newest first. A fact can name thousands, so they are read by two statements. */
function sourcesOf(db, fact) {
    const named = [...new Set(fact.source_exchange_ids)];
    if (named.length === 0)
        return '\n_Source exchanges not available._\n\n';
    const ids = JSON.stringify(named);
    const indexed = db.prepare('SELECT COUNT(*) FROM exchanges WHERE id IN (SELECT value FROM json_each(?))').pluck().get(ids);
    const newest = db.prepare(`
    SELECT project, timestamp, substr(user_message, 1, 200) AS asked, archive_path, line_start, line_end FROM exchanges
    WHERE id IN (SELECT value FROM json_each(?)) ORDER BY timestamp DESC, id LIMIT ${TRACE_MAX_SOURCES}`)
        .all(ids);
    return `\n### Source Conversations\n\n${newest.map((turn) => `- **[${turn.project}, ${turn.timestamp.slice(0, 10)}]**\n`
        + `  "${turn.asked.replace(/\s+/g, ' ')}..."\n  Lines ${turn.line_start}-${turn.line_end} in ${turn.archive_path}\n\n`).join('')}`
        + (indexed > newest.length ? `_…and ${indexed - newest.length} more source exchanges (the newest ${newest.length} are shown)._\n\n` : '')
        + (indexed < named.length ? `_${named.length - indexed} recorded source ids are no longer in the index._\n\n` : '');
}
export function formatFactTrace(db, embedding, params) {
    const { results } = searchFactsForQuery(db, params.query, embedding, { project: params.project, limit: params.limit, threshold: 0.5 });
    if (results.length === 0)
        return 'No matching facts found to trace.';
    return `# Fact Provenance Trace\n\nQuery: "${params.query}"\n\n${results.map(({ fact, distance }) => {
        const revisions = getRevisions(db, fact.id).map(({ created_at, previous_fact, new_fact, reason }) => `- ${created_at.slice(0, 10)}: "${previous_fact}" → "${new_fact}" (${reason})\n`).join('');
        const { shown, omitted } = neighbours(db, fact, params.project);
        const related = shown.map(({ relationType, text }) => `- **[${relationType}]** ${text}\n`).join('') + (omitted > 0 ? `- _…and ${omitted} ${MORE}` : '');
        return `## ${fact.fact}\n- Category: ${fact.category} | Scope: ${fact.scope_type}\n`
            + `- Similarity: ${similarity(distance)} | Consolidated count: ${fact.consolidated_count}\n- ${datesOf(fact)}\n${sourcesOf(db, fact)}`
            + (revisions && `### Revision History\n\n${revisions}\n`) + (related && `### Related Facts (1-hop)\n\n${related}\n`);
    }).join('')}`;
}
export function formatCrossProjectInsights(db, embedding, params) {
    const { query, currentProject: project, limit } = params;
    const { results } = searchFactsForQuery(db, query, embedding, { project, scope: 'other-projects', limit, threshold: 0.5 });
    if (results.length === 0)
        return `No cross-project insights found for "${query}". Similar decisions may not exist in other projects yet.`;
    const byProject = new Map();
    for (const { fact, distance } of results) {
        const line = `- **[${fact.category}]** ${fact.fact} _(${percent(distance)}% relevant, ${saidOn(fact)})_\n`;
        byProject.set(fact.scope_project, (byProject.get(fact.scope_project) ?? '') + line);
    }
    return `# Cross-Project Insights\n\nQuery: "${query}"\nExcluding: ${project}\n\n${[...byProject].map(([name, lines]) => `## Project: ${name}\n\n${lines}\n`).join('')}`;
}
/** The facts it begins with are of the project. What they are connected to is followed into others: that is what the tool is for. */
export function formatGraphExploration(db, embedding, params) {
    const { results: seeds } = searchFactsForQuery(db, params.query, embedding, { project: params.project ?? null, limit: 3, threshold: 0.5 });
    if (seeds.length === 0)
        return `No facts found related to "${params.query}" to start graph exploration.`;
    const related = seeds.map(({ fact }) => getRelatedFacts(db, fact.id, { hops: params.hops }));
    const places = placesOf(db, [...seeds, ...related.flat()].map(({ fact }) => fact));
    const placeOf = ({ id }) => `[${places.get(id)?.domain ?? '?'}/${places.get(id)?.category ?? '?'}]`;
    const discovered = new Set();
    const lineOf = (one) => `- **[${relationOf(one)}]** ${clipLine(one.fact.fact, EXPLORE_FACT_CHARS)}\n`
        + `  ${placeOf(one.fact)} ${one.fact.category} | ${saidOn(one.fact)}\n${one.relation.reasoning ? `  _${clipLine(one.relation.reasoning, EXPLORE_FACT_CHARS)}_\n` : ''}`;
    const parts = seeds.map(({ fact, distance }, i) => {
        discovered.add(fact.id);
        const connected = related[i].filter(({ fact: { id } }) => !discovered.has(id));
        for (const { fact: { id } } of connected)
            discovered.add(id);
        const [more, above] = [connected.length - EXPLORE_MAX_CONNECTED, related[i].length - connected.length];
        return `## Seed: ${fact.fact}\n- ${placeOf(fact)} ${fact.category} | ${percent(distance)}% relevant\n\n${related[i].length === 0 ? '_No connected facts found._\n\n'
            : `### Connected Facts (${related[i].length} found, up to ${params.hops} hops${above > 0 ? `; ${above} of them named above` : ''})\n\n${connected.slice(0, EXPLORE_MAX_CONNECTED).map(lineOf).join('')}`
                + `${more > 0 ? `- _…and ${more} more connected facts (search_facts finds them by meaning)._\n` : ''}\n`}`;
    });
    return `# Knowledge Graph Exploration\n\nSeed: "${params.query}" | Depth: ${params.hops} hops\n\n${parts.join('')}\n_Total unique facts discovered: ${discovered.size}_\n`;
}
/** The totals of the whole graph. They are counted in indexes, and once for as long as nothing changes. */
export const formatGraphStats = (db) => whileUnchanged(db, 'graph stats', () => {
    const total = (from) => db.prepare(`SELECT COUNT(*) FROM ${from}`).pluck().get();
    const counted = (sql) => db.prepare(sql).raw().all();
    const list = (heading, rows, unit = '') => (rows.length === 0 ? '' : `## ${heading}\n\n${rows.map(([name, n]) => `- ${name}: ${n}${unit}\n`).join('')}\n`);
    const domains = ontologyTree(db).map(({ name, categories }) => [name, categories.reduce((sum, { facts }) => sum + facts, 0)]);
    return `# Knowledge Graph Statistics

| Metric | Count |
|--------|-------|
| Active Facts | ${total('facts WHERE is_active = 1')} |
| Domains | ${total('ontology_domains')} |
| Categories | ${total('ontology_categories')} |
| Relations | ${total('ontology_relations')} |
| Revisions | ${total('fact_revisions')} |

`
        // The plus sign: grouped in the index of the categories, not looked up in the one of the active facts.
        + list('Fact Categories', counted('SELECT category, COUNT(*) AS n FROM facts WHERE +is_active = 1 GROUP BY category ORDER BY n DESC'))
        + list('Top Domains', domains.filter(([, facts]) => facts > 0).sort((a, b) => b[1] - a[1]).slice(0, 10), ' facts')
        + list('Relation Types', counted('SELECT relation_type, COUNT(*) AS n FROM ontology_relations GROUP BY relation_type ORDER BY n DESC'));
});
