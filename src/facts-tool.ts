import type Database from 'better-sqlite3';
import { l2DistanceToSimilarity } from './db.js';
import { getRevisions, FACT_KNN_MAX } from './fact-db.js';
import { searchFactsForQuery } from './fact-ranking.js';
import { listDomains, listCategories, getRelatedFacts } from './ontology-db.js';
import { clipLine, summarizeRelated } from './related-format.js';
import type { Fact } from './types.js';

/**
 * Text of the fact tools (search_facts, trace_fact, cross_project_insights, explore_graph), given the query
 * embedding. Kept out of mcp-server.ts — that module starts the server when imported — so the tools' output
 * can be tested: what they filter, what they cap, and what they say they left out.
 */

/** Source conversations listed per traced fact (a fact can record thousands of source ids). */
export const TRACE_MAX_SOURCES = 5; // Bounded trace response. // configurable-ok
/** Connected facts listed per seed in explore_graph, and the characters of each. */
export const EXPLORE_MAX_CONNECTED = 20; // Graph output contract. // configurable-ok
export const EXPLORE_FACT_CHARS = 300; // Graph preview width. // configurable-ok

// getRelatedFacts defaults, spelled out because the scope argument comes after them.
const RELATED_DECAY = 0.6; // Shared relation lookup policy. // configurable-ok
const RELATED_MIN_RELEVANCE = 0.2; // Shared relation lookup policy. // configurable-ok

const similarityOf = (distance: number): string => l2DistanceToSimilarity(distance).toFixed(3);

export interface FactSearchParams {
  query: string;
  project: string;
  category?: string;
  coding_agent?: string;
  tags?: string[];
  include_revisions?: boolean;
  limit: number;
}

export function formatFactSearch(db: Database.Database, queryEmbedding: number[], params: FactSearchParams): string {
  // Normalize tags the same way the writer does, so "Mobile" matches "mobile".
  const wantedTags = (params.tags ?? [])
    .map((t) => t.trim().replace(/\s+/g, '-').toLowerCase())
    .filter(Boolean);
  // Category, agent and tag conditions go INTO the search: applied after its cut they turned facts that
  // exist into "no matching facts".
  const filter = (fact: Fact): boolean => {
    if (params.category && fact.category !== params.category) return false;
    if (params.coding_agent && (fact.coding_agent || 'claude-code') !== params.coding_agent) return false;
    if (wantedTags.length) {
      const have = new Set(fact.tags ?? []);
      if (!wantedTags.every((t) => have.has(t))) return false;
    }
    return true;
  };
  const { results, truncated, examined } = searchFactsForQuery(db, params.query, queryEmbedding, {
    project: params.project,
    limit: params.limit,
    filter,
    foldSameText: true,
  });

  const agentLabel = params.coding_agent ? ` | Agent: ${params.coding_agent}` : '';
  let output = `# Facts Search Results\n\nQuery: "${params.query}"\nProject: ${params.project}${agentLabel}\nResults: ${results.length}\n\n`;

  if (results.length === 0) {
    output += '_No matching facts found._\n';
  }

  // Build ontology lookup
  const domainMap = new Map(listDomains(db).map((d) => [d.id, d.name]));
  const catMap = new Map(listCategories(db).map((c) => [c.id, { name: c.name, domainId: c.domain_id }]));

  for (const { fact, distance, duplicateIds } of results) {
    const catInfo = fact.ontology_category_id ? catMap.get(fact.ontology_category_id) : undefined;
    const domainName = catInfo ? (domainMap.get(catInfo.domainId) ?? '') : '';
    const catName = catInfo ? catInfo.name : '';

    output += `## [${fact.category}] ${fact.fact}\n`;
    output += `- ID: ${fact.id}\n`;
    // The same sentence stored under other ids: shown once, the copies named so they can be handled together.
    if (duplicateIds.length) output += `- Same sentence also stored as: ${duplicateIds.join(', ')}\n`;
    if (fact.tags && fact.tags.length) output += `- Tags: ${fact.tags.join(', ')}\n`;
    const factAgent = fact.coding_agent || 'claude-code';
    output += `- Scope: ${fact.scope_type}${fact.scope_project ? ` (${fact.scope_project})` : ''} | Agent: ${factAgent}\n`;
    output += `- Consolidated count: ${fact.consolidated_count} | Similarity: ${similarityOf(distance)}\n`;
    if (domainName) output += `- Ontology: ${domainName}/${catName}\n`;
    output += `- Created: ${fact.created_at}\n`;

    if (params.include_revisions) {
      const revisions = getRevisions(db, fact.id);
      if (revisions.length > 0) {
        output += '- Revisions:\n';
        for (const rev of revisions) {
          output += `  - ${rev.created_at}: "${rev.previous_fact}" → "${rev.new_fact}" (${rev.reason})\n`;
        }
      }
    }

    // Graph relations of this fact — within the searched project's scope, a few, short.
    const related = summarizeRelated(getRelatedFacts(db, fact.id, 1, RELATED_DECAY, RELATED_MIN_RELEVANCE, params.project));
    if (related.shown.length > 0) {
      output += `- Related:\n`;
      for (const rel of related.shown) output += `  - [${rel.relationType}] ${rel.text}\n`;
      if (related.omitted > 0) output += `  - _…and ${related.omitted} more related facts (explore_graph lists them)._\n`;
    }

    output += '\n';
  }

  if (truncated) {
    output += `_Note: only the nearest ${examined} facts could be examined (vector ceiling ${FACT_KNN_MAX}) and ${results.length} passed the project/category/agent/tag conditions — more may exist; narrow the query._\n`;
  }

  return output;
}

export function formatFactTrace(
  db: Database.Database,
  queryEmbedding: number[],
  params: { query: string; project: string; limit: number },
): string {
  // Scope decided inside the search (see formatFactSearch): a project's fact behind other projects' nearer
  // facts was "no matching facts".
  const { results } = searchFactsForQuery(db, params.query, queryEmbedding, { project: params.project, limit: params.limit, threshold: 0.5 });

  if (results.length === 0) {
    return 'No matching facts found to trace.';
  }

  let output = `# Fact Provenance Trace\n\nQuery: "${params.query}"\n\n`;

  // One statement per fact for its sources, however many ids it records (a fact can carry thousands):
  // how many of them are still indexed, and the newest few with a 200-char look at the question.
  const sourceCount = db.prepare(
    `SELECT COUNT(*) AS n FROM exchanges WHERE id IN (SELECT value FROM json_each(?))`
  );
  const sourceRows = db.prepare(`
    SELECT project, timestamp, substr(user_message, 1, 200) AS user_head, archive_path, line_start, line_end
    FROM exchanges
    WHERE id IN (SELECT value FROM json_each(?))
    ORDER BY timestamp DESC, id
    LIMIT ?
  `);

  for (const { fact, distance } of results) {
    output += `## ${fact.fact}\n`;
    output += `- Category: ${fact.category} | Scope: ${fact.scope_type}\n`;
    output += `- Similarity: ${similarityOf(distance)} | Consolidated count: ${fact.consolidated_count}\n`;
    output += `- Created: ${fact.created_at}\n`;

    // Trace back to source exchanges
    const sourceIds = [...new Set(fact.source_exchange_ids ?? [])];
    if (sourceIds.length > 0) {
      const idsJson = JSON.stringify(sourceIds);
      const indexed = (sourceCount.get(idsJson) as { n: number }).n;
      const shown = sourceRows.all(idsJson, TRACE_MAX_SOURCES) as Array<{
        project: string; timestamp: string; user_head: string; archive_path: string; line_start: number; line_end: number;
      }>;
      output += `\n### Source Conversations\n\n`;
      for (const exchange of shown) {
        output += `- **[${exchange.project}, ${exchange.timestamp.slice(0, 10)}]**\n`;
        output += `  "${exchange.user_head.replace(/\s+/g, ' ')}..."\n`;
        output += `  Lines ${exchange.line_start}-${exchange.line_end} in ${exchange.archive_path}\n\n`;
      }
      if (indexed > shown.length) {
        output += `_…and ${indexed - shown.length} more source exchanges (the newest ${shown.length} are shown)._\n\n`;
      }
      if (indexed < sourceIds.length) {
        output += `_${sourceIds.length - indexed} recorded source ids are no longer in the index._\n\n`;
      }
    } else {
      output += `\n_Source exchanges not available._\n\n`;
    }

    // Show ontology context
    const revisions = getRevisions(db, fact.id);
    if (revisions.length > 0) {
      output += `### Revision History\n\n`;
      for (const rev of revisions) {
        output += `- ${rev.created_at.slice(0, 10)}: "${rev.previous_fact}" → "${rev.new_fact}" (${rev.reason})\n`;
      }
      output += '\n';
    }

    // Show graph relations — within the traced project's scope, a few, short.
    const related = summarizeRelated(getRelatedFacts(db, fact.id, 1, RELATED_DECAY, RELATED_MIN_RELEVANCE, params.project));
    if (related.shown.length > 0) {
      output += `### Related Facts (1-hop)\n\n`;
      for (const rel of related.shown) output += `- **[${rel.relationType}]** ${rel.text}\n`;
      if (related.omitted > 0) output += `- _…and ${related.omitted} more related facts (explore_graph lists them)._\n`;
      output += '\n';
    }
  }

  return output;
}

export function formatCrossProjectInsights(
  db: Database.Database,
  queryEmbedding: number[],
  params: { query: string; currentProject: string; limit: number },
): string {
  // Facts of OTHER projects only, decided inside the search: taking limit×3 neighbours and dropping the
  // global and own-project ones afterwards left one result when 14 of the 15 nearest were global.
  const { results } = searchFactsForQuery(db, params.query, queryEmbedding, {
    project: params.currentProject,
    scope: 'other-projects',
    limit: params.limit,
    threshold: 0.5,
  });

  if (results.length === 0) {
    return `No cross-project insights found for "${params.query}". Similar decisions may not exist in other projects yet.`;
  }

  // Group by project
  const byProject = new Map<string, Array<{ fact: Fact; distance: number }>>();
  for (const { fact, distance } of results) {
    const proj = fact.scope_project || 'global';
    if (!byProject.has(proj)) byProject.set(proj, []);
    byProject.get(proj)!.push({ fact, distance });
  }

  let output = `# Cross-Project Insights\n\nQuery: "${params.query}"\nExcluding: ${params.currentProject}\n\n`;

  for (const [project, facts] of byProject) {
    output += `## Project: ${project}\n\n`;
    for (const { fact, distance } of facts) {
      const similarity = Math.round(l2DistanceToSimilarity(distance) * 100);
      output += `- **[${fact.category}]** ${fact.fact} _(${similarity}% relevant, ${fact.created_at.slice(0, 10)})_\n`;
    }
    output += '\n';
  }

  return output;
}

export function formatGraphExploration(
  db: Database.Database,
  queryEmbedding: number[],
  params: { query: string; hops: number; project?: string },
): string {
  const { results: seedFacts } = searchFactsForQuery(db, params.query, queryEmbedding, { project: params.project ?? null, limit: 3, threshold: 0.5 });

  if (seedFacts.length === 0) {
    return `No facts found related to "${params.query}" to start graph exploration.`;
  }

  // Build domain/category maps
  const domainMap = new Map(listDomains(db).map((d) => [d.id, d.name]));
  const categoryMap = new Map(listCategories(db).map((c) => [c.id, { name: c.name, domainId: c.domain_id }]));

  let output = `# Knowledge Graph Exploration\n\nSeed: "${params.query}" | Depth: ${params.hops} hops\n\n`;

  const allDiscovered = new Set<string>();

  for (const { fact: seedFact, distance } of seedFacts) {
    const similarity = Math.round(l2DistanceToSimilarity(distance) * 100);
    const catInfo = seedFact.ontology_category_id ? categoryMap.get(seedFact.ontology_category_id) : undefined;
    const domainName = catInfo ? (domainMap.get(catInfo.domainId) ?? '?') : '?';
    const catName = catInfo ? catInfo.name : '?';

    output += `## Seed: ${seedFact.fact}\n`;
    output += `- [${domainName}/${catName}] ${seedFact.category} | ${similarity}% relevant\n\n`;

    allDiscovered.add(seedFact.id);

    // Multi-hop traversal (cross-project by design)
    const related = getRelatedFacts(db, seedFact.id, params.hops);

    if (related.length === 0) {
      output += `_No connected facts found._\n\n`;
      continue;
    }

    // Group by hop distance (approximate via order)
    output += `### Connected Facts (${related.length} found, up to ${params.hops} hops)\n\n`;

    // Most relevant first (getRelatedFacts order); a hub can have hundreds, each of any length.
    let listed = 0;
    let unlisted = 0;
    for (const { fact: relFact, relation } of related) {
      if (allDiscovered.has(relFact.id)) continue;
      allDiscovered.add(relFact.id);
      if (listed >= EXPLORE_MAX_CONNECTED) {
        unlisted++;
        continue;
      }
      listed++;

      const relCatInfo = relFact.ontology_category_id ? categoryMap.get(relFact.ontology_category_id) : undefined;
      const relDomain = relCatInfo ? (domainMap.get(relCatInfo.domainId) ?? '?') : '?';
      const relCat = relCatInfo ? relCatInfo.name : '?';

      output += `- **[${relation.relation_type}]** ${clipLine(relFact.fact, EXPLORE_FACT_CHARS)}\n`;
      output += `  [${relDomain}/${relCat}] ${relFact.category} | ${relFact.created_at.slice(0, 10)}\n`;
      if (relation.reasoning) {
        output += `  _${clipLine(relation.reasoning, EXPLORE_FACT_CHARS)}_\n`;
      }
    }
    if (unlisted > 0) {
      output += `- _…and ${unlisted} more connected facts (search_facts finds them by meaning)._\n`;
    }
    output += '\n';
  }

  output += `\n_Total unique facts discovered: ${allDiscovered.size}_\n`;

  return output;
}

/** What the `graph_stats` tool answers: totals of the whole graph. */
export function formatGraphStats(db: Database.Database): string {
  const total = (from: string) => db.prepare(`SELECT COUNT(*) FROM ${from}`).pluck().get();
  const list = (heading: string, rows: Array<{ name: string; n: number }>, unit = '') => (rows.length === 0 ? ''
    : `## ${heading}\n\n${rows.map(({ name, n }) => `- ${name}: ${n}${unit}\n`).join('')}\n`);
  const rowsOf = (sql: string) => db.prepare(sql).all() as Array<{ name: string; n: number }>;
  return `# Knowledge Graph Statistics

| Metric | Count |
|--------|-------|
| Active Facts | ${total('facts WHERE is_active = 1')} |
| Domains | ${total('ontology_domains')} |
| Categories | ${total('ontology_categories')} |
| Relations | ${total('ontology_relations')} |
| Revisions | ${total('fact_revisions')} |

`
    + list('Fact Categories', rowsOf('SELECT category AS name, COUNT(*) AS n FROM facts WHERE is_active = 1 GROUP BY category ORDER BY n DESC'))
    + list('Top Domains', rowsOf(`
      SELECT d.name AS name, COUNT(f.id) AS n FROM ontology_domains d
      JOIN ontology_categories c ON c.domain_id = d.id
      JOIN facts f ON f.ontology_category_id = c.id AND f.is_active = 1
      GROUP BY d.id ORDER BY n DESC LIMIT 10
    `), ' facts')
    + list('Relation Types', rowsOf('SELECT relation_type AS name, COUNT(*) AS n FROM ontology_relations GROUP BY relation_type ORDER BY n DESC'));
}
