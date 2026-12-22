/** The data of the page (data.json, by generate-data.mjs), and what can be asked of it without a picture. */

export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => `&#${character.charCodeAt()};`);

/** What a query looks for: every one of its words has to be there. */
export const wordsOf = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);

/** A text as HTML, with every place marked that has one of the words. */
export function mark(text, words) {
  if (words.length === 0) return esc(text);
  const pattern = new RegExp(`(${words.map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|')})`, 'gi');
  return String(text).split(pattern).map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join('');
}

/** What facts are picked by: where its number stands in a fact, and what it is called. */
export const FACETS = {
  domains: { at: 0, label: '도메인' },
  cats: { at: 1, label: '카테고리' },
  projects: { at: 6, label: '프로젝트' },
  kinds: { at: 5, label: '유형' },
};
export const noFilter = () => ({ query: '', picked: { domains: new Set(), cats: new Set(), kinds: new Set(), projects: new Set() }, connected: false });
export const isFiltering = ({ query, picked, connected }) => query.trim() !== '' || connected || Object.values(picked).some((set) => set.size > 0);

export class Facts {
  constructor({ meta, domains, cats, facts, rel, relTypes, kinds, projects }) {
    // A file made by an older version ends a fact after its number of relations.
    const older = { kinds: ['decision', 'pattern', 'constraint', 'preference', 'knowledge'].map((name, i) => ({ name, facts: i === 4 ? facts.length : 0 })), projects: [{ name: 'Global (전역)', facts: facts.length }] };
    /** [domain, category, text, relations, English text, kind, project, date, tags] */
    this.rows = facts.map((row) => ['', '', '', 0, '', 4, 0, '', ''].map((none, i) => row[i] ?? none));
    Object.assign(this, { meta, domains, cats, relTypes, relations: rel, kinds: kinds ?? older.kinds, projects: projects ?? older.projects });
    this.texts = this.rows.map((row) => [row[2], row[4], ...Object.values(this.namesOf(row)), row[8]].join('\n').toLowerCase());
    this.catsOf = this.domains.map((_, domain) => this.cats.map((_, i) => i).filter((i) => this.cats[i].dom === domain).sort((a, b) => this.cats[b].facts - this.cats[a].facts));
    /** Of each fact: the fact at the other end, the type, and whether the relation leads away from it. */
    this.linksOf = this.rows.map(() => []);
    for (const [from, to, type] of rel) {
      this.linksOf[from].push({ to, type, isOut: true });
      this.linksOf[to].push({ to: from, type, isOut: false });
    }
  }

  namesOf(row) {
    return Object.fromEntries(Object.entries(FACETS).map(([facet, { at }]) => [facet, this[facet][row[at]]?.name ?? '']));
  }

  /**
   * What a filter leaves: the facts, `shown` with a 1 for each of them, and when words are searched for the `hits`, those
   * with the whole phrase first and then those with most relations. `everywhere` is how many have the words, picked or not.
   * A fact is where it was picked to be when its domain or its category is, for one lies in the other.
   */
  select({ query, picked, connected }) {
    const [words, phrase] = [wordsOf(query), query.trim().toLowerCase()];
    const isPicked = (facet, row) => picked[facet].size === 0 || picked[facet].has(row[FACETS[facet].at]);
    const shown = new Uint8Array(this.rows.length);
    let everywhere = 0;
    this.rows.forEach((row, i) => {
      if (!words.every((word) => this.texts[i].includes(word))) return;
      everywhere++;
      const isInPlace = picked.domains.size + picked.cats.size === 0 || picked.domains.has(row[0]) || picked.cats.has(row[1]);
      if (isInPlace && isPicked('kinds', row) && isPicked('projects', row) && (!connected || row[3] > 0)) shown[i] = 1;
    });
    const left = this.rows.map((_, i) => i).filter((i) => shown[i]);
    const hasPhrase = left.map((i) => words.length > 0 && [this.rows[i][2], this.rows[i][4]].some((text) => text.toLowerCase().includes(phrase)));
    const byRelations = (list) => list.toSorted((a, b) => this.rows[b][3] - this.rows[a][3]);
    const hits = words.length > 0 ? [true, false].flatMap((has) => byRelations(left.filter((_, i) => hasPhrase[i] === has))) : [];
    return { shown, left, hits, everywhere, words };
  }
}
