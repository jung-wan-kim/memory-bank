import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { withNumbers } from '../ui/access.mjs';
import { Access, pageFor } from '../ui/hue-os.mjs';
import * as queries from '../ui/queries.mjs';
import { type Element, openPage } from './kit/browser.js';
import { settled } from './kit/clock.js';
import { forAll } from './kit/property.js';
import { addFact } from './kit/rows.js';
import { emptyDb, REPO } from './kit/world.js';

/** The pages, each run as a browser would, on an index that anybody may have written into what they like. */
const pageOf = (file: string): string => fs.readFileSync(path.join(REPO, file), 'utf8');
const [GRAPH, DASHBOARD] = ['docs/graph-3d.html', 'ui/dashboard.html'].map(pageOf);

const anyText = fc.array(fc.constantFrom('a', 'B', '가', ' ', '"', "'", '<', '&', '%', '_', '$&', '&#39;', '</script>', '<img src=x onerror=y>', '\u2028', 'x'.repeat(150)), { maxLength: 4 })
  .map((parts) => parts.join(''));
const anyIndex = fc.record({
  /** Each is a folder with turns in some sessions; two folders can have names that are shown alike. */
  folders: fc.uniqueArray(fc.record({ name: fc.tuple(fc.constantFrom('/Users/me/', '/home/me/', '/home/me/Project/', '/opt/'), anyText).map((parts) => parts.join('') || '/'), sessions: fc.array(fc.nat(2), { minLength: 1, maxLength: 4 }) }),
    { selector: ({ name }) => name, minLength: 1, maxLength: 5 }),
  said: anyText, tool: fc.constantFrom('Bash', 'Agent', 'mcp__figma__get', 'mcp__supabase_db__sql', '<b>'),
});
type Index = typeof anyIndex extends fc.Arbitrary<infer T> ? T : never;

function indexWith({ folders, said, tool }: Index): Database.Database {
  const db = emptyDb();
  const turn = db.prepare(`INSERT INTO exchanges (id, project, timestamp, user_message, assistant_message, archive_path, line_start, line_end, session_id, git_branch, cwd)
    VALUES (?, ?, ?, ?, 'an answer', '/archive', ?, ?, ?, 'main', ?)`);
  let n = 0;
  for (const [f, { name, sessions }] of folders.entries()) {
    for (const session of sessions) {
      turn.run(`${n}"${said}`, `-${name}`, `2026-01-0${f + 1}T00:00:${String(n).padStart(2, '0')}Z`, `question ${n} ${said}`, n, n, `s${session}`, name);
      db.prepare('INSERT INTO tool_calls (id, exchange_id, tool_name, timestamp) VALUES (?, ?, ?, ?)').run(`t${n}`, `${n}"${said}`, tool, '2026-01-01');
      n++;
    }
    addFact(db, { fact: `fact ${f} ${said}`, project: f % 2 ? null : name });
  }
  return db;
}

/** Answers a page as the server does, in whatever order `later` says. It must not be sent anything that nobody reads. */
function serverOf(db: Database.Database, later: () => number) {
  const API: Record<string, (db: Database.Database, params: { get(name: string): string | null }) => unknown> = {
    stats: queries.stats, projects: queries.projects, search: queries.search, exchange: queries.exchange, 'user-prompts': queries.prompts, 'project-detail': queries.project,
  };
  const waiting: Array<() => void> = [];
  const asked: Array<Record<string, string>> = [];
  const fetch = (address: string): Promise<object> => {
    const { pathname, searchParams } = new URL(address, 'http://localhost');
    const read = new Set<string>();
    const body = JSON.stringify(API[pathname.slice(5)](db, { get: (name) => { read.add(name); return searchParams.get(name); } }));
    expect([...searchParams.keys()].filter((name) => !read.has(name)), `parameters of ${pathname} that the server does not read`).toEqual([]);
    asked.push({ to: pathname, ...Object.fromEntries(searchParams) });
    return new Promise((resolve) => { waiting.push(() => resolve({ ok: true, json: async () => JSON.parse(body) })); });
  };
  const answerAll = async (): Promise<void> => {
    for (await settled(); waiting.length > 0; await settled()) waiting.splice(later() % waiting.length, 1)[0]();
  };
  return { fetch, asked, waiting, answerAll };
}
const numbersFrom = (seed: number) => () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed; };

describe('the first page', () => {
  /** The page with a clock that the test moves, and a canvas that refuses what cannot be drawn. */
  function open(db: Database.Database, seed: number) {
    const random = numbersFrom(seed);
    const server = serverOf(db, random);
    const clock = { now: 1_000_000, timer: undefined as undefined | { at: number; act: () => void }, frame: () => {} };
    const page = openPage(withNumbers(GRAPH, queries.graph(db)).replace('<script>', '<script>Math.random = random;'), {
      fetch: server.fetch, random: () => random() / 2_147_483_648, Date: { now: () => clock.now },
      requestAnimationFrame: (draw: () => void) => { clock.frame = draw; },
      setTimeout: (act: () => void, ms: number) => { clock.timer = { at: clock.now + ms, act }; return clock.timer; },
      clearTimeout: (timer: unknown) => { if (timer === clock.timer) clock.timer = undefined; },
    });
    const pass = (ms: number): void => {
      clock.now += ms;
      if (clock.timer && clock.timer.at <= clock.now) { clock.timer.act(); clock.timer = undefined; }
    };
    return { ...page, server, pass, draw: () => clock.frame(), canvas: page.document.querySelector('#c')! };
  }

  const FASTEST = 0.0008 * Math.PI * 2;
  const at = fc.record({ x: fc.nat(1000), y: fc.nat(800) });
  const anyMove = fc.oneof(
    fc.record({ type: fc.constantFrom('mousemove', 'mousedown', 'mouseup', 'mouseleave', 'touchstart', 'touchmove', 'touchend', 'toNode'), at }),
    fc.record({ type: fc.constant('wheel'), by: fc.constantFrom(-1, 1) }), fc.record({ type: fc.constant('wait'), ms: fc.constantFrom(16, 3_000, 60_000) }),
  );
  forAll('turns no faster than it is dragged, whatever the pointer does, and draws all there is', [anyIndex, fc.nat(), fc.array(anyMove, { maxLength: 30, size: 'max' })], (index, seed, moves) => {
    const { run, canvas, pass, draw } = open(indexWith(index), seed);
    let [turned, dragged] = [run('rY'), 0];
    let from: { x: number; y: number } | undefined;
    for (const move of moves) {
      if ('ms' in move) pass(move.ms);
      else if ('by' in move) canvas.fire('wheel', { deltaY: move.by });
      else {
        const node = run('pj')(...['x', 'y', 'z'].map((axis) => run(`N[${move.at.x} % N.length].${axis}`)));
        const { x, y } = move.type === 'toNode' ? { x: node.sx, y: node.sy } : move.at;
        const type = move.type === 'toNode' ? 'mousemove' : move.type;
        if (from && /move$/.test(type)) dragged += Math.abs(x - from.x) * 0.003;
        if (/down$|start$/.test(type) || (from && /move$/.test(type))) from = { x, y };
        if (/up$|leave$|end$/.test(type)) from = undefined;
        canvas.fire(type, type.startsWith('touch') ? { touches: [{ clientX: x, clientY: y }] } : { clientX: x, clientY: y });
      }
      draw();
      expect(Math.abs(run('rY') - turned)).toBeLessThanOrEqual(dragged + FASTEST + 1e-9);
      expect([Math.abs(run('rX')) <= 1.1, run('zm') >= 1.5, run('zm') <= 12]).toEqual([true, true, true]);
      [turned, dragged] = [run('rY'), 0];
    }
    expect(run('N.length')).toBe(32 + index.folders.length);
  }, { runs: 60, examples: [[{ folders: Array.from({ length: 150 }, (_, n) => ({ name: `/opt/${n}`, sessions: [n % 3] })), said: '', tool: 'Bash' }, 1, []]] });

  /** What stands in the panel of a node, and in the list. */
  const shown = ({ document }: { document: Element }): string[] => ['#dp-name', '#dp-content', '#ov-title', '#ov-list'].map((place) => document.querySelector(place)!.textContent);
  forAll('shows of a node, and in a list, what was asked for last, and asks for a project by its own name', [
    anyIndex, fc.nat(), fc.array(fc.tuple(fc.constantFrom('node', 'node', 'list', 'search', 'language', 'answer'), fc.nat()), { minLength: 1, maxLength: 12, size: 'max' }),
  ], async (index, seed, steps) => {
    const page = open(indexWith(index), seed);
    const { document, run, server, canvas, draw } = page;
    const nav = document.querySelectorAll('.nav-a').slice(1);
    let last: { project?: string } | undefined;
    for (const [what, n] of steps) {
      if (what === 'node') {
        const node = run(`N[${n} % N.length]`);
        // A click opens the node under the pointer, which may be one that lies on top of it.
        const { sx: clientX, sy: clientY } = run('pj')(node.x, node.y, node.z);
        canvas.fire('mousemove', { clientX, clientY });
        draw();
        last = run('hov');
        for (const type of ['mousedown', 'mouseup']) canvas.fire(type, { clientX, clientY });
        if ((last as unknown as { t: string }).t === 'project') expect(server.asked.at(-1)).toEqual({ to: '/api/project-detail', project: run('hov.dt.raw') });
      } else if (what === 'list') nav[n % nav.length].click();
      else if (what === 'search') {
        document.querySelector('#ov-q')!.value = ['question', 'fact', '%'][n % 3];
        run('doSearch()');
      } else if (what === 'language') document.querySelectorAll('.lang-btn')[n % 2].click();
      else server.waiting.splice(n % (server.waiting.length + 1), 1)[0]?.();
      await settled();
    }
    await server.answerAll();
    const before = shown(page);
    expect(before.join()).not.toMatch(/Loading|로딩|API Error|API 오류/);
    if (last) run('openNodeDetail')(last);
    await server.answerAll();
    expect(shown(page)[1]).toBe(before[1]);
  }, { runs: 60 });
});

describe('the dashboard', () => {
  /** The tags and attributes that the page writes itself. What an index holds is text and makes none. */
  const [TAGS, ATTRIBUTES] = [/<(\w+)/g, /\s([\w-]+)="/g].map((pattern) => new Set([...DASHBOARD.matchAll(pattern)].map(([, name]) => name)));
  for (const name of ['sort', 'offset', 'choose', 'project', 'id', 'tab']) ATTRIBUTES.add(`data-${name}`);
  const homeless = (folder: string): string => folder.replace(/^\/(Users|home)\/me\//, '~/');

  forAll('shows what the index holds as it is, asks for what was clicked by its own name, and leads back to where it came from', [
    anyIndex, fc.nat(), fc.array(fc.tuple(fc.nat(), fc.constantFrom('', 'question', '%', '</b>')), { maxLength: 15, size: 'max' }),
  ], async (index, seed, steps) => {
    const db = indexWith(index);
    const server = serverOf(db, numbersFrom(seed));
    const { document } = openPage(DASHBOARD, { fetch: server.fetch, URLSearchParams, addEventListener() {} });
    await server.answerAll();
    const said = new Map((db.prepare('SELECT id, user_message FROM exchanges').all() as Array<{ id: string; user_message: string }>).map((turn) => [turn.id, turn.user_message]));
    let list = '';
    for (const [n, words] of steps) {
      const all = document.querySelectorAll('#content')[0].querySelectorAll(Array.from(ATTRIBUTES).filter((name) => name.startsWith('data-')).map((name) => `[${name}]`).join()).concat(document.querySelectorAll('.tab,.btn'));
      const element = all[n % all.length];
      if (document.querySelector('.search-input')) document.querySelector('.search-input')!.value = words;
      if ('id' in element.dataset) list = document.querySelector('#content')!.textContent;
      const isBack = element.id === 'detailBack';
      element.click();
      await server.answerAll();
      const { project, id } = element.dataset;
      if (project !== undefined) expect(index.folders.map(({ name }) => `-${name}`)).toContain(server.asked.at(-1)!.project);
      if (id !== undefined) expect(server.asked.at(-1)).toEqual({ to: '/api/exchange', id });
      if (isBack) expect(document.querySelector('#content')!.textContent).toBe(list);
      for (const shown of document.querySelectorAll('#content')[0].querySelectorAll([...TAGS].join())) expect([shown.tag, Object.keys(shown.attributes).filter((name) => !ATTRIBUTES.has(name))]).toEqual([shown.tag, []]);
      const isTag = new RegExp(`^(?:${[...TAGS].join('|')})$`);
      const everything = (inside: Element): Element[] => inside.children.flatMap((child) => (typeof child === 'string' ? [] : [child, ...everything(child)]));
      expect(everything(document).filter(({ tag }) => !isTag.test(tag)).map(({ tag }) => tag)).toEqual([]);
      for (const item of document.querySelectorAll('.exchange-item')) {
        const text = said.get(item.dataset.id)!;
        expect(item.querySelector('.exchange-msg')!.textContent).toBe(text.length > 300 ? `${text.slice(0, 300)}...` : text);
      }
      const paths = document.querySelectorAll('.project-card').map((card) => card.querySelector('.project-path')!.textContent);
      if (paths.length > 0) expect(paths.sort()).toEqual(index.folders.map(({ name }) => homeless(name)).sort());
    }
  }, { runs: 60 });
});

describe('the login of the chat', () => {
  forAll('takes every password there can be, and tells when there is none', [fc.oneof(anyText, fc.stringMatching(/^[0-9]{3,5}$/), fc.string()), fc.string()], async (password, wrong) => {
    const access = new Access(password, 1);
    const sent: string[] = [];
    let entered = false;
    const { document } = openPage(pageFor(access, undefined), {
      location: { reload: () => { entered = true; } },
      fetch: async (_: string, { body }: { body: string }) => {
        sent.push(JSON.parse(body).password);
        return { status: 200, json: async () => ({ ok: access.login('here', sent.at(-1)) !== null }) };
      },
    });
    expect(document.body as Element).toMatchObject({ dataset: { login: !password ? 'off' : /^\d{4}$/.test(password) ? 'pin' : 'password' } });
    if (!password) return;
    const field = document.querySelector('#password')! as Element & { maxLength?: number };
    for (const typed of [wrong, password]) {
      field.value = typed.slice(0, field.maxLength);
      field.fire('input');
      document.querySelector('#login')!.fire('submit');
      await settled();
      if (typed === password) expect([sent.at(-1), entered]).toEqual([password, true]);
    }
  });
});

const PAGES = ['docs/graph-3d.html', 'ui/dashboard.html', 'ui/hue-os.html', 'ui/hue-os-login.html', 'ui/relations/index.html'];
it('no page keeps anything in the browser', () => expect([...PAGES, 'ui/relations/app.js'].filter((file) => /\b(?:local|session)Storage\s*[.[]/.test(pageOf(file)))).toEqual([]));
/** Nothing here can lay a page out. What a browser showed at 81 widths comes from these rules. */
it('the rules are there that keep every page within a small screen, and every button of the filters on it high enough for a finger', () => {
  for (const file of PAGES) expect(pageOf(file), file).toMatch(/\*\s*\{[^}]*box-sizing:\s*border-box/);
  expect(pageOf('ui/hue-os-login.html')).toMatch(/#notConfigured code\{[^}]*overflow-wrap:anywhere/);
  const [page, script] = [pageOf(PAGES[4]), pageOf('ui/relations/app.js')];
  expect(page).toMatch(/#controls,#activeFilters\{[^}]*flex-wrap:wrap/);
  // Those that are always there, and those that are made of what is picked.
  const filters = /<div id="controls">.*?<div id="activeFilters">/s.exec(page)![0] + /function chips\(\).*?\n\}/s.exec(script)![0];
  const buttons = [...filters.matchAll(/(?:<button class="|button\(')([\w-]+)/g)].map(([, name]) => `.${name}`);
  expect([...new Set(buttons)].sort()).toEqual(/([^\s{}]+)\{min-height:28px\}/.exec(page)![1].split(',').sort());
});
