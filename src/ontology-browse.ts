import type Database from 'better-sqlite3';
import { getRelatedFacts, ontologyTree, topFactsOf, type CategoryCount, type ShownFact } from './ontology-db.js';
import { clipLine, summarizeRelated } from './related-format.js';

/** Most characters one answer of `search_ontology` has. Unlimited, the largest filter gave millions. */
export const ONTOLOGY_MAX_OUTPUT_CHARS = 20_000; // configurable-ok: part of the tool's contract
/** Kept of that for what follows the last category: closing lines, none of which holds a name. */
const CLOSING_CHARS = 600; // configurable-ok: longer than all of them together
/** Kept of the room of a category for its count and its closing line. */
const FRAME_CHARS = 200; // configurable-ok: longer than both together
const FACT_CHARS = 300; // configurable-ok: the established length of a line
export const ONTOLOGY_MAX_CATEGORIES = 200; // configurable-ok: the tool's schema says so too
/** Categories listed for each domain unless the call says how many. */
const LISTED = { overview: 8, domain: ONTOLOGY_MAX_CATEGORIES, withFacts: 20 }; // configurable-ok: the established defaults
const FACTS_WITH_CATEGORY_FILTER = 5; // configurable-ok: the established default

export interface OntologyBrowseParams {
  /** Parts of names, in any case. */
  domain?: string;
  category?: string;
  include_relations?: boolean;
  /** Facts shown for each category. 0: names and counts. */
  facts_per_category?: number;
  /** Categories listed for each domain, the largest first, after `category_offset` of them. */
  max_categories?: number;
  category_offset?: number;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const factsIn = (categories: CategoryCount[]): number => categories.reduce((sum, { facts }) => sum + facts, 0);
const contains = (name: string, part?: string): boolean => !part || name.toLowerCase().includes(part.toLowerCase());

/** The lines of a fact, with the relations it has. */
function factLines(db: Database.Database, fact: ShownFact, withRelations: boolean): string {
  let lines = `- **[${fact.category}]** ${clipLine(fact.fact, FACT_CHARS)}\n`
    + `  - ID: ${fact.id} | Consolidated count: ${fact.consolidated_count} | ${fact.created_at.slice(0, 10)}\n`;
  if (!withRelations) return lines;
  const { shown, omitted } = summarizeRelated(getRelatedFacts(db, fact.id, 1));
  for (const { relationType, text } of shown) lines += `  - ↔ [${relationType}] "${text}"\n`;
  return omitted > 0 ? `${lines}  - _…and ${omitted} more related facts (explore_graph lists them)._\n` : lines;
}

/** A category with as many of `facts` as fit into `room`: null when none does, `cutShort` when some do not. */
function categoryBlock(
  db: Database.Database, category: CategoryCount, facts: ShownFact[], withRelations: boolean, room: number,
): { text: string; cutShort: boolean } | null {
  const heading = `### ${category.name}${category.description ? ` — ${clipLine(category.description, FACT_CHARS)}` : ''}`;
  let body = '';
  let shown = 0;
  for (const fact of facts) {
    const lines = factLines(db, fact, withRelations);
    if (heading.length + FRAME_CHARS + body.length + lines.length > room) break;
    body += lines;
    shown++;
  }
  if (shown === 0) return null;
  const cutShort = shown < facts.length;
  const why = cutShort ? 'not shown (output limit) — narrow the filter or use search_facts' : '— raise `facts_per_category` or use search_facts';
  const rest = shown < category.facts ? `- _…and ${category.facts - shown} more facts ${why}._\n` : '';
  return { text: `${heading}\n(${count(category.facts, 'fact')}${rest ? `, top ${shown} shown` : ''})\n\n${body}${rest}\n`, cutShort };
}

/**
 * The answer of `search_ontology`: domains with their largest categories, and with a `category` filter (or
 * `facts_per_category`) the facts confirmed most. It says what was left out and how to get at it. `locale` is the one
 * of the session that reads it.
 */
export function formatOntologyBrowse(db: Database.Database, params: OntologyBrowseParams, locale?: string): string {
  const perCategory = params.facts_per_category ?? (params.category ? FACTS_WITH_CATEGORY_FILTER : 0);
  const withFacts = perCategory > 0;
  const listed = params.max_categories ?? LISTED[withFacts ? 'withFacts' : params.domain ? 'domain' : 'overview'];
  const offset = params.category_offset ?? 0;
  const filtered = Boolean(params.domain || params.category);
  // The largest first, so that what does not fit is the smallest.
  const domains = ontologyTree(db, locale).filter(({ name }) => contains(name, params.domain)).map((domain) => {
    const categories = domain.categories.filter(({ name }) => contains(name, params.category));
    const filled = categories.filter(({ facts }) => facts > 0);
    return { domain, filled, page: filled.slice(offset, offset + listed), facts: factsIn(filled), empty: categories.length - filled.length };
  }).filter(({ filled, empty }) => !params.category || filled.length + empty > 0).sort((a, b) => b.facts - a.facts);
  let output = '# Ontology Tree\n\n';
  if (domains.length === 0) {
    return `${output}${filtered ? '_No domain or category matches the filter._' : '_No ontology data found. Facts are classified automatically as they are extracted._'}\n`;
  }
  const all = domains.flatMap(({ filled }) => filled);
  output += `${count(domains.length, 'domain')} · ${count(all.length, 'category', 'categories')} · ${count(factsIn(all), 'active fact')}${filtered ? ' match the filter' : ''}\n\n`;

  const blockOf = (category: CategoryCount, room: number): { text: string; cutShort: boolean } | null => {
    if (withFacts) return categoryBlock(db, category, topFactsOf(db, category.id, perCategory), params.include_relations === true, room);
    const text = `- ${category.name} (${category.facts})\n`;
    return text.length <= room ? { text, cutShort: false } : null;
  };

  const room = (): number => ONTOLOGY_MAX_OUTPUT_CHARS - CLOSING_CHARS - output.length;
  const cut = { domains: 0, categories: 0, facts: 0 };
  let full = false;
  for (const { domain, filled, page, facts: inDomain, empty } of domains) {
    let header = `## ${domain.name} — ${count(inDomain, 'fact')} in ${count(filled.length, 'category', 'categories')}\n`;
    if (domain.description) header += `> ${clipLine(domain.description, FACT_CHARS)}\n`;
    if (offset > 0) {
      header += page.length > 0 ? `_Largest first: categories ${offset + 1}-${offset + page.length} of ${filled.length}._\n`
        : `_category_offset ${offset} is past the last of this domain's ${count(filled.length, 'category', 'categories')}._\n`;
    }
    full ||= header.length + 1 > room();
    const begun = !full;
    if (begun) output += `${header}\n`;
    let shown = 0;
    while (!full && shown < page.length) {
      const block = blockOf(page[shown], room());
      if (block) {
        output += block.text;
        shown++;
      }
      full = block === null || block.cutShort; // a category cut short says itself what is missing
    }
    const rest = filled.slice(offset + shown);
    if (full) {
      cut.domains += Number(!begun || rest.length > 0);
      cut.categories += rest.length;
      cut.facts += factsIn(rest);
      continue;
    }
    let tail = '';
    if (rest.length > 0) {
      const raise = listed < ONTOLOGY_MAX_CATEGORIES ? ', raise `max_categories`' : '';
      tail += `- _…and ${count(rest.length, 'more category', 'more categories')} (${count(factsIn(rest), 'fact')}) — narrow with \`category\`${raise}, or list the next ones with \`category_offset: ${offset + listed}\`._\n`;
    }
    if (empty > 0) tail += `- _${count(empty, 'empty category', 'empty categories')} not listed._\n`;
    if (!withFacts || tail) output += `${tail}\n`;
  }

  if (full) {
    const reached = `---\n_Output limit (${ONTOLOGY_MAX_OUTPUT_CHARS} chars) reached`;
    if (cut.categories === 0) return `${output}${reached} inside the last category shown — narrow the \`category\` filter or lower \`facts_per_category\`._\n`;
    const missing = `${count(cut.categories, 'category', 'categories')} (${count(cut.facts, 'fact')}) in ${count(cut.domains, 'domain')}`;
    return `${output}${reached}: ${missing} not shown — narrow the \`domain\` / \`category\` filter._\n`;
  }
  if (withFacts) return output;
  return `${output}---\n_Names and counts only. Pass \`domain\` to list more of one domain's categories, \`category\` to read the top facts of the matching categories (\`facts_per_category\` sets how many)._\n`;
}
