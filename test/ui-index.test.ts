import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { initDatabase } from '../src/db.js';
import { WORKTREE_CONTAINERS } from '../src/project-family.js';
import * as queries from '../ui/queries.mjs';
import { esc, FACETS, Facts, isFiltering, mark, noFilter, wordsOf } from '../ui/relations/facts.js';
import { dataOf, projectName } from '../ui/relations/generate-data.mjs';
import { forAll } from './kit/property.js';
import { addFact } from './kit/rows.js';
import { emptyDb, machine, REPO, tempDir } from './kit/world.js';

/** What the dashboard says of an index: the same as a plain look at every row of it, however it is worked out. */

const SAID = ['a', 'A', 'b', '%', '_', '\\', '100%', '가', 'é', ' ', 'Warmup', '<command-name>', '<what_happened>', '<teammate-message x>', 'x'.repeat(2000)];
const anyText = fc.array(fc.constantFrom(...SAID), { minLength: 1, maxLength: 6 }).map((parts) => parts.join(''));
const FOLDERS = ['/home/me/app', '/home/me/other', '/home/me/app/.worktrees/w', '/home/me/가', null];
const anyTurn = fc.record({
  folder: fc.constantFrom(...FOLDERS), session: fc.constantFrom('s1', 's2', 's3', null), branch: fc.constantFrom('main', 'dev', '', null), at: fc.nat(20), user: anyText, assistant: anyText,
  tools: fc.array(fc.constantFrom('Bash', 'Read', 'Edit'), { maxLength: 3 }),
});
type Turn = typeof anyTurn extends fc.Arbitrary<infer T> ? T : never;
type Row = Record<string, any>;
const slugOf = (folder: string | null): string => (folder ?? '/').replace(/[^a-zA-Z0-9]/g, '-');
const timeOf = (at: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, at)).toISOString();

function put(db: Database.Database, turns: Turn[], from = 0): void {
  const turn = db.prepare(`INSERT INTO exchanges (id, project, cwd, session_id, git_branch, timestamp, user_message, assistant_message, archive_path, line_start, line_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '/a', ?, ?)`);
  const call = db.prepare(`INSERT INTO tool_calls (id, exchange_id, tool_name, timestamp) VALUES (?, ?, ?, '2026-01-01')`);
  for (const [i, { folder, session, branch, at, user, assistant, tools }] of turns.entries()) {
    const n = from + i;
    turn.run(`turn-${n}`, slugOf(folder), folder, session, branch, timeOf(at), user, assistant, n, n);
    for (const [k, tool] of tools.entries()) call.run(`${n}-${k}`, `turn-${n}`, tool);
  }
}
const indexOf = (turns: Turn[]): Database.Database => { const db = emptyDb(); put(db, turns); return db; };
const inOrder = (rows: Row[]): string[] => rows.map((row) => JSON.stringify(row)).sort();

describe('the numbers of the first page', () => {
  /** Up to version 1.7.9 these were the statements. The third joins the turns with each other: 4.5 billion pairs in one archive. */
  const PLAIN = {
    projects: `SELECT project, COUNT(*) AS exchanges, COUNT(DISTINCT session_id) AS sessions, MIN(timestamp) AS first_seen, MAX(timestamp) AS last_seen, COUNT(DISTINCT git_branch) AS branches FROM exchanges GROUP BY project`,
    toolUsage: `SELECT e.project, t.tool_name, COUNT(*) AS cnt FROM tool_calls t JOIN exchanges e ON t.exchange_id = e.id GROUP BY 1, 2`,
    connections: `SELECT a.project AS source, b.project AS target, COUNT(*) AS strength FROM exchanges a JOIN exchanges b ON a.session_id = b.session_id AND a.project < b.project GROUP BY 1, 2 HAVING strength > 2`,
    allTools: `SELECT tool_name, COUNT(*) AS cnt FROM tool_calls GROUP BY 1`,
  };
  forAll('are those of the plain statements, the largest first, with a folder of each project', [fc.array(anyTurn, { maxLength: 25 })], (turns) => {
    const db = indexOf(turns);
    const numbers: Row = queries.graph(db);
    const folders = numbers.projects.map(({ project, real_path: folder }: Row) => [project, folder]);
    for (const [project, folder] of folders) expect(turns.filter((turn) => slugOf(turn.folder) === project).map((turn) => turn.folder)).toContain(folder);
    const shown = { ...numbers, projects: numbers.projects.map(({ real_path: _, ...rest }: Row) => rest) } as Row;
    for (const [name, sql] of Object.entries(PLAIN)) expect(inOrder(shown[name]), name).toEqual(inOrder(db.prepare(sql).all() as Row[]));
    for (const [name, count] of [['projects', 'exchanges'], ['toolUsage', 'cnt'], ['allTools', 'cnt']]) {
      const counts = shown[name].map((row: Row) => row[count]);
      expect(counts).toEqual([...counts].sort((a: number, b: number) => b - a));
    }
  }, { runs: 200 });

  it('take a look at each turn, not at each pair of them', () => {
    const db = indexOf(Array.from({ length: 300 }, (_, n) => ({ folder: FOLDERS[n % 2], session: 's1', branch: null, at: 0, user: '', assistant: '', tools: [] })));
    let looks = 0;
    db.function('look', (value) => { looks++; return value; });
    db.exec('CREATE TEMP VIEW exchanges AS SELECT rowid AS rowid, id, project, cwd, git_branch, timestamp, look(session_id) AS session_id FROM main.exchanges');
    expect(queries.graph(db).connections).toEqual([{ source: slugOf(FOLDERS[0]), target: slugOf(FOLDERS[1]), strength: 150 * 150 }]);
    expect(looks).toBeLessThan(5 * 300);
  });

  it('are of one moment, whatever is written meanwhile, and are worked out again when something was', () => {
    const { dbFile } = machine();
    const writer = initDatabase();
    let written = 0;
    const write = (): void => writer.transaction(() => {
      put(writer, ['app', 'other'].map((name) => ({ folder: `/home/me/${name}`, session: 's1', branch: 'main', at: written, user: 'x', assistant: 'x', tools: ['Bash'] })), 2 * written);
      addFact(writer, { fact: `fact ${++written}` });
    })();
    for (let i = 0; i < 3; i++) write();
    let isBusy = true;
    const db = new Database(dbFile, { verbose: () => { if (isBusy) write(); } });
    const during: Row = queries.graph(db);
    const n = during.projects[0].exchanges;
    expect(during).toMatchObject({ projects: [{ exchanges: n }, { exchanges: n }], connections: [{ strength: n * n }], allTools: [{ cnt: 2 * n }], toolUsage: [{ cnt: n }, { cnt: n }] });
    expect(during.facts).toHaveLength(n);
    isBusy = false;
    const after: Row = queries.graph(db);
    expect([written > n, after.projects[0].exchanges, queries.graph(db) === after]).toEqual([true, written, true]);
    for (const open of [db, writer]) open.close();
  });
});

describe('the lists', () => {
  const lower = (text: string): string => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const page = (query: (db: Database.Database, params: URLSearchParams) => Row, db: Database.Database, asked: Record<string, string>): Row => query(db, new URLSearchParams(asked));
  forAll('hold what has the words as they are written, the newest first, and tell how many there are', [
    fc.uniqueArray(anyTurn, { selector: ({ at }) => at, maxLength: 20 }), fc.array(fc.constantFrom(...SAID.slice(0, 9)), { maxLength: 2 }).map((parts) => parts.join('')),
    fc.constantFrom('', '', slugOf(FOLDERS[0]), 'none'), fc.integer({ min: 1, max: 6 }), fc.nat(8),
  ], (turns, q, project, limit, offset) => {
    const db = indexOf(turns);
    const asked = { q, project, limit: String(limit), offset: String(offset) };
    const has = (...texts: string[]): boolean => texts.some((text) => lower(text).includes(lower(q)));
    const right = turns.map((turn, n) => ({ ...turn, id: `turn-${n}` })).filter((turn) => project === '' || slugOf(turn.folder) === project).sort((a, b) => b.at - a.at);
    const pageOf = (all: typeof right): Row => ({ total: all.length, limit, offset, results: all.slice(offset, offset + limit).map(({ id }) => expect.objectContaining({ id })) });
    expect(page(queries.search, db, asked)).toEqual(pageOf(right.filter(({ user, assistant }) => has(user, assistant))));
    const length = (text: string): number => [...text].length;
    expect(page(queries.prompts, db, asked)).toEqual(pageOf(right.filter(({ user }) => has(user) && length(user) >= 2 && length(user) < 5000 && !user.includes('<what_happened>'))));
    for (const [n, { at, user, folder }] of turns.entries()) addFact(db, { fact: `${n} ${user}`, project: folder, at: timeOf(at) });
    const facts = page(queries.search, db, { ...asked, project: '', type: 'facts' });
    expect([facts.total, facts.results.map(({ fact }: Row) => fact)]).toEqual([turns.filter(({ user }) => has(user)).length,
      turns.map((turn, n) => ({ ...turn, fact: `${n} ${turn.user}` })).filter(({ fact }) => has(fact)).sort((a, b) => b.at - a.at).slice(offset, offset + limit).map(({ fact }) => fact)]);
  }, { runs: 200 });

  forAll('name every project once, with the last thing that somebody said in it', [fc.array(anyTurn, { maxLength: 15 })], (turns) => {
    const isSaid = ({ user }: Turn): boolean => [...user].length >= 3 && [...user].length < 2000 && !/^Warmup|<command-|<what_happened>|<teammate-message/.test(user);
    const rows = queries.projects(indexOf(turns)) as Row[];
    expect(rows.map(({ project }) => project).sort()).toEqual([...new Set(turns.map(({ folder }) => slugOf(folder)))].sort());
    for (const { project, count, first_seen: first, last_seen: last, last_prompt: said } of rows) {
      const own = turns.filter(({ folder }) => slugOf(folder) === project);
      const times = own.map(({ at }) => timeOf(at)).sort();
      expect([count, first, last]).toEqual([own.length, times[0], times.at(-1)]);
      const [latest] = own.filter(isSaid).map(({ at }) => at).sort((a, b) => b - a);
      expect(latest === undefined ? [null] : own.filter((turn) => isSaid(turn) && turn.at === latest).map(({ user }) => user)).toContain(said);
    }
  }, { runs: 200 });

  forAll('show with a project, which a page names by its slug, the facts of its folder, and of all', [fc.array(fc.constantFrom(...FOLDERS), { maxLength: 8 })], (scopes) => {
    const db = indexOf([{ folder: '/home/me/app', session: 's1', branch: null, at: 0, user: 'x', assistant: 'x', tools: ['Bash'] }]);
    for (const [n, project] of scopes.entries()) addFact(db, { fact: `${n}`, project });
    const own = scopes.flatMap((scope, n) => (scope === '/home/me/app' ? [`${n}`] : []));
    const global = scopes.flatMap((scope, n) => (scope === null ? [`${n}`] : []));
    const shown = page(queries.project, db, { project: '-home-me-app' });
    expect([shown.facts.slice(0, own.length).map(({ fact }: Row) => fact).sort(), shown.facts.slice(own.length).map(({ fact }: Row) => fact).sort()]).toEqual([own, global]);
    expect(shown).toMatchObject({ info: { exchanges: 1, sessions: 1, branches: 0 }, toolUsage: [{ tool_name: 'Bash', cnt: 1 }] });
  });
});

describe('the relations page', () => {
  const decoded = (html: string): string => html.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
  const anyWords = fc.string({ unit: fc.constantFrom('a', 'A', 'b', '&', '#', '3', '<', '"', "'", '.', '*', '(', ' ', '가') });
  forAll('marks the words it looks for and nothing else, and what it writes is text', [anyWords, anyWords], (text, query) => {
    expect(esc(text)).not.toMatch(/[<>"']|&(?!#\d+;)/);
    const html = mark(text, wordsOf(query));
    expect(decoded(html.replace(/<\/?mark>/g, ''))).toBe(text);
    const parts = html.split(/<\/?mark>/).map(decoded);
    for (const [i, part] of parts.entries()) {
      if (i % 2) expect(wordsOf(query)).toContain(part.toLowerCase());
      else expect(wordsOf(query).filter((word: string) => part.toLowerCase().includes(word))).toEqual([]);
    }
  }, { runs: 500 });

  const anyFact = fc.record({
    fact: fc.constantFrom('use tabs', 'tabs and spaces', 'Deploy on Friday'), kr: fc.constantFrom(null, '탭을 쓴다', 'use tabs'), kind: fc.constantFrom('decision', ' Pattern ', 'other', ''),
    cat: fc.option(fc.nat(3)), folder: fc.constantFrom('/home/me', '/home/me/app', '/work/Project', null, ...WORKTREE_CONTAINERS.map((container) => `/home/me/app${container}w1`)),
  });
  const anyLink = fc.tuple(fc.nat(12), fc.nat(12), fc.constantFrom('SUPPORTS', 'INFLUENCES', 'SUPERSEDES', 'CONTRADICTS'));
  forAll('has every fact with its names and relations, and shows of them what a filter says', [
    fc.array(anyFact, { maxLength: 10 }), fc.uniqueArray(anyLink, { selector: String, maxLength: 12 }), fc.constantFrom('', 'tabs', 'use tabs', 'DEPLOY friday', 'app', '탭'), fc.boolean(), fc.array(fc.tuple(fc.constantFrom(...Object.keys(FACETS)), fc.nat(3)), { maxLength: 3 }),
  ], (facts, links, query, connected, picks) => {
    const db = emptyDb();
    db.pragma('foreign_keys = OFF'); // an old index has relations of facts that are gone
    for (const d of [0, 1]) db.prepare('INSERT INTO ontology_domains (id, name, created_at) VALUES (?, ?, ?)').run(`d${d}`, `domain ${d}`, '');
    // Two categories of the same name in two domains are two.
    for (const c of [0, 1, 2, 3]) db.prepare('INSERT INTO ontology_categories (id, domain_id, name, created_at) VALUES (?, ?, ?, ?)').run(`c${c}`, `d${c % 2}`, `category ${c >> 1}`, '');
    const ids = facts.map(({ fact, kr, kind, cat, folder }) => {
      const id = addFact(db, { fact, kr, project: folder });
      db.prepare('UPDATE facts SET category = ?, ontology_category_id = ? WHERE id = ?').run(kind, cat === null ? null : `c${cat}`, id);
      return id;
    });
    for (const [n, [from, to, type]] of links.entries()) {
      db.prepare('INSERT INTO ontology_relations (id, source_fact_id, target_fact_id, relation_type, created_at) VALUES (?, ?, ?, ?, ?)').run(`r${n}`, ids[from] ?? `gone ${from}`, ids[to] ?? `gone ${to}`, type, '');
    }
    const data = JSON.parse(JSON.stringify(dataOf(db)));
    const left = links.filter(([from, to]) => Math.max(from, to) < facts.length && from !== to);
    expect(data.meta).toMatchObject({ relations: left.length, danglingSkipped: links.filter(([from, to]) => Math.max(from, to) >= facts.length).length });
    expect(data.rel.map(([from, to, type]: number[]) => `${from},${to},${data.relTypes[type]}`).sort()).toEqual(left.map(String).sort());
    const all = new Facts(data);
    const names = facts.map(({ cat, kind, folder }) => ({
      domains: cat === null ? 'Uncategorized' : `domain ${cat % 2}`, cats: cat === null ? 'Uncategorized' : `category ${cat >> 1}`,
      projects: folder === null ? 'Global (전역)' : { '/home/me': 'home/me', '/work/Project': 'work/Project' }[folder] ?? 'app', kinds: kind.trim().toLowerCase() || 'knowledge',
    }));
    expect(all.rows.map((row: unknown[]) => all.namesOf(row))).toEqual(names);
    expect(all.rows.map((row: unknown[], i: number) => [row[3], all.linksOf[i].length])).toEqual(facts.map((_, i) => { const n = left.filter((link) => link.slice(0, 2).includes(i)).length; return [n, n]; }));
    for (const facet of ['domains', 'cats', 'projects', 'kinds'] as const) {
      expect(data[facet].map((item: Row, n: number) => [item.name, item.facts, n]).filter(([, count]: number[]) => count > 0))
        .toEqual(data[facet].map((item: Row, n: number) => [item.name, all.rows.filter((row: number[]) => row[FACETS[facet].at] === n).length, n]).filter(([, count]: number[]) => count > 0));
    }
    const filter: Row & ReturnType<typeof noFilter> = { ...noFilter(), query, connected };
    for (const [facet, n] of picks) filter.picked[facet as 'kinds'].add(n);
    const { shown, left: visible, hits, everywhere } = all.select(filter);
    const hasWords = all.rows.map((row: string[], i: number) => query.toLowerCase().split(' ').every((word) => [row[2], row[4], ...Object.values(names[i])].join('\n').toLowerCase().includes(word)));
    const isRight = all.rows.map((row: number[], i: number) => hasWords[i] && (!connected || row[3] > 0) && (['kinds', 'projects'] as const).every((facet) => filter.picked[facet].size === 0 || filter.picked[facet].has(row[FACETS[facet].at]))
      && (filter.picked.domains.size + filter.picked.cats.size === 0 || filter.picked.domains.has(row[0]) || filter.picked.cats.has(row[1])));
    const expected = isRight.flatMap((is: boolean, i: number) => (is ? [i] : []));
    expect([[...shown], visible, everywhere]).toEqual([isRight.map(Number), expected, hasWords.filter(Boolean).length]);
    expect([...hits].sort((a: number, b: number) => a - b)).toEqual(query ? expected : []);
    expect(isFiltering(filter)).toBe(query !== '' || connected || picks.length > 0);
  }, { runs: 200 });

  it('names a project by its folder, with the one above where that says little', () => {
    expect(['/home/me', '/Users/me/', '/home/me/Project/app', '/home/me/Project', 'C:\\work\\app', '', null].map(projectName)).toEqual(['home/me', 'Users/me', 'app', 'me/Project', 'app', 'Global (전역)', 'Global (전역)']);
  });
});

describe('the server', () => {
  it('runs from wherever it was installed, answers with the index as it is now, and shows a tunnel the chat alone', async () => {
    const root = path.join(tempDir('install'), "o'dd (1) é");
    for (const part of ['dist', 'ui', 'docs/graph-3d.html', 'package.json']) fs.cpSync(path.join(REPO, part), path.join(root, part), { recursive: true });
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
    const { dir, dbFile, home } = machine();
    const server = spawn(process.execPath, [path.join(root, 'ui/server.cjs')], {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, MEMORY_BANK_CONFIG_DIR: dir, PORT: '0', HUE_OS_PUBLIC_PORT: '0', REPLACEMENT_OS_ACCESS_PASSWORD: '1234' }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    let said = '';
    while (!said.includes('public listener')) said += (await once(server.stdout, 'data'))[0];
    const [port, publicPort] = [...said.matchAll(/ on 127\.0\.0\.1:(\d+)/g)].map(([, found]) => found);
    const ask = async (at: string, init?: RequestInit, to = port) => {
      const reply = await fetch(`http://127.0.0.1:${to}${at}`, init);
      expect(Object.fromEntries(['x-frame-options', 'x-content-type-options', 'access-control-allow-origin', 'cache-control'].map((name) => [name, reply.headers.get(name)])))
        .toEqual({ 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'access-control-allow-origin': null, 'cache-control': 'no-store' });
      return { status: reply.status, text: await reply.text(), cookie: reply.headers.get('set-cookie')?.split(';')[0] ?? '' };
    };
    const seen = async (): Promise<unknown> => JSON.parse((await ask('/api/stats')).text);

    expect((await ask('/')).status, 'without an index').toBe(503);
    const fill = (file: string, turns: number): void => {
      vi.stubEnv('MEMORY_BANK_DB_PATH', file);
      const db = initDatabase();
      put(db, Array.from({ length: turns }, () => ({ folder: '/home/me/app', session: 's1', branch: null, at: 0, user: '</script>$&', assistant: '', tools: [] })));
      db.close();
    };
    fill(dbFile, 2);
    expect(await seen()).toMatchObject({ total: 2, projects: 1 });
    fill(`${dbFile}.backup`, 7);
    fs.renameSync(`${dbFile}.backup`, dbFile);
    expect(await seen(), 'another file is there now').toMatchObject({ total: 7 });

    const API = ['stats', 'projects', 'search?type=facts', 'exchange?id=turn-1', 'user-prompts?limit=1', 'project-detail?project=-home-me-app', 'graph-data'];
    for (const at of ['/', '/graph', '/dashboard', '/hue-os', ...API.map((name) => `/api/${name}`)]) expect([at, (await ask(at)).status]).toEqual([at, 200]);
    for (const at of ['/x', '/api/x', '/api/constructor', '/server.mjs']) expect([at, (await ask(at)).status]).toEqual([at, 404]);
    expect((await ask('/')).text).toContain('"project":"-home-me-app"');
    expect(await ask('/api/translate', { method: 'POST', body: `{"texts":["${'x'.repeat(2 ** 20)}"]}` })).toMatchObject({ status: 413 });
    expect(await ask('/api/translate', { method: 'POST', body: '{"texts":[]}' })).toMatchObject({ status: 200, text: '{"translated":[]}' });

    for (const at of ['/', '/dashboard', ...API.map((name) => `/api/${name}`)]) expect([at, (await ask(at, {}, publicPort)).status]).toEqual([at, 404]);
    const login = (password: string, ip: string) => ask('/api/hue-os/login', { method: 'POST', headers: { 'x-forwarded-for': ip }, body: JSON.stringify({ password }) }, publicPort);
    expect((await ask('/api/hue-os/profile', {}, publicPort)).status).toBe(401);
    const { cookie } = await login('1234', '1.1.1.1');
    expect(JSON.parse((await ask('/api/replacement-os/profile', { headers: { cookie } }, publicPort)).text)).toMatchObject({ quota: { used: 0, limit: 200 }, model: {} });
    for (let i = 0; i < 5; i++) expect(await login('nope', '2.2.2.2')).toMatchObject({ status: 200, text: '{"ok":false,"error":"invalid_password"}', cookie: '' });
    expect([(await login('1234', '2.2.2.2')).status, (await login('1234', '3.3.3.3')).status]).toEqual([429, 200]);
    vi.unstubAllEnvs();
    server.kill();
    await once(server, 'exit');
  });
});
