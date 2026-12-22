import { initDatabase } from '../src/db.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/** How many databases this process opened, what ran in which order, and what the Agent SDK was asked with which environment. */
const seen = vi.hoisted(() => ({ opened: 0, failure: '', ran: [] as string[], asked: [] as Array<{ prompt: string; env: NodeJS.ProcessEnv }> }));
vi.mock('better-sqlite3', async (real) => {
  const { default: Database } = await real<{ default: new (...args: unknown[]) => object }>();
  return { default: class extends Database { constructor(...args: unknown[]) { super(...args); seen.opened++; } } };
});
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: ({ prompt, options }: { prompt: string; options: { env: NodeJS.ProcessEnv } }) => {
  seen.asked.push({ prompt, env: options.env });
  const result = JSON.stringify({ answer: `answer to ${/Question: (.*)/.exec(prompt)![1]}`, confidence: 0.8, cited_fact_ids: [] });
  return (async function* () {
    if (seen.failure) throw new Error(seen.failure);
    yield { type: 'result', subtype: 'success', result };
  })();
} }));
vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js'));
vi.mock('../src/facts-tool.js', async (real) => {
  const tools = await real<Record<string, (...args: never[]) => string>>();
  return { ...tools, formatGraphStats: (...args: never[]) => { seen.ran.push('a call'); return tools.formatGraphStats(...args); } };
});

import { getSearchDb } from '../src/search.js';
import { getFactTags, setFactTags } from '../src/fact-tags.js';
import { ANSWER_MAX_CHARS, createMemoryBankServer } from '../src/server-core.js';
import type { SessionContext } from '../src/session-context.js';
import { during } from './kit/embeddings.js';
import { forAll } from './kit/property.js';
import { addFact, addTurn } from './kit/rows.js';
import { turn } from './kit/transcript.js';
import { machine, REPO, type Machine } from './kit/world.js';

/** One session with a server of its own, as a client sees it. */
function connect(ctx: SessionContext) {
  const waiting = new Map<number, (message: any) => void>();
  const transport: any = { start: async () => {}, close: async () => {}, send: async (m: any) => { waiting.get(m.id)?.(m); } };
  void createMemoryBankServer(ctx).connect(transport);
  let last = 0;
  const ask = (method: string, params: object): Promise<any> => new Promise((resolve) => {
    waiting.set(++last, resolve);
    transport.onmessage({ jsonrpc: '2.0', id: last, method, params });
  });
  const tool = async (name: string, args?: object): Promise<{ text: string; isError: boolean }> => {
    const { result } = await ask('tools/call', { name, arguments: args });
    return { text: result.content[0].text, isError: result.isError === true };
  };
  return { ask, tool };
}

interface Listed {
  name: string;
  description: string;
  inputSchema: { properties: Record<string, any>; required?: string[] };
}
let home: Machine;
let tools: Listed[];
let talk: string;
const me = connect({ cwd: '/work/a' });
const fact = (text: string, project = '/work/a'): string => addFact(getSearchDb(), { fact: text, project, near: 'deploy rule', sources: ['turn-1'] });

beforeAll(async () => {
  home = machine();
  talk = path.join(home.archive, 'proj', 'talk.jsonl');
  fs.mkdirSync(path.dirname(talk), { recursive: true });
  fs.writeFileSync(talk, turn('how do we deploy?', 'with the release script'));
  initDatabase().close();
  addTurn(getSearchDb(), { archivePath: talk, userMessage: 'how do we deploy?', assistantMessage: 'with the release script' });
  for (let i = 0; i < 5; i++) fact(`rule ${i} for the deploy`);
  tools = (await me.ask('tools/list', {})).result.tools;
});
/** test/setup.ts puts its own defaults back before every test. */
beforeEach(() => { Object.assign(process.env, { MEMORY_BANK_CONFIG_DIR: home.dir, HOME: home.home }); });
afterEach(() => { delete during.embedding; vi.unstubAllEnvs(); });

describe('the tools, and what is written about them', () => {
  const read = (file: string): string => fs.readFileSync(path.join(REPO, file), 'utf8');
  const names = (): string[] => tools.map((t) => t.name).sort();

  it('the reference has every tool with its arguments: names, types, which are required, ranges and defaults', () => {
    const [index, ...sections] = read('skills/remembering-conversations/MCP-TOOLS.md').split(/^## /m);
    expect([...index.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]).sort()).toEqual(names());
    expect(index).toContain(`registers ${tools.length} MCP tools`);
    expect(sections.map((s) => s.split('\n')[0]).sort()).toEqual(names());
    for (const section of sections) {
      const { inputSchema: { properties, required = [] }, name } = tools.find((t) => t.name === section.split('\n')[0])!;
      expect(section).toContain(`**Tool name:** \`mcp__plugin_memory-bank_memory-bank__${name}\``);
      const rows = [...section.matchAll(/^\| `(\w+)` \| (.*) \| (Yes|No) \| (.*) \|$/gm)];
      expect(rows.map(([, argument]) => argument).sort(), name).toEqual(Object.keys(properties).sort());
      for (const [, argument, type, needed, text] of rows) {
        const { oneOf, enum: choices, minimum, maximum, default: value, ...schema } = properties[argument];
        const where = `${name}.${argument}`;
        const kinds = (oneOf ?? [schema]).map((s: { type: string }) => (s.type === 'array' ? 'string[]' : s.type));
        expect([...type.matchAll(/`"?([^`"]+)"?`/g)].map((m) => m[1]), where).toEqual(choices ?? kinds);
        expect(needed === 'Yes', where).toBe(required.includes(argument));
        if (maximum !== undefined) expect(text, where).toContain(`${minimum}-${maximum}`);
        if (value) expect(text, where).toMatch(new RegExp(`[Dd]efault \`?"?${value}\\b`));
      }
    }
  });

  it('every text has a limit that the list and the reference name, and a longer one is refused before anything is done with it', async () => {
    const documented = /holds at most ([^.]*)\. A longer one is refused/.exec(read('skills/remembering-conversations/MCP-TOOLS.md'))![1];
    const limits = new Set<number>();
    const touched: string[] = [];
    during.embedding = () => { touched.push('the model'); };
    const db = vi.spyOn(getSearchDb(), 'prepare');
    for (const { name, inputSchema: { properties, required = [] } } of tools) for (const [argument, schema] of Object.entries(properties)) {
      const least = Object.fromEntries(required.map((other) => [other, 'some text']));
      for (const form of schema.oneOf ?? [schema]) {
        const { type, enum: choices, pattern, maxLength } = form.type === 'array' ? form.items : form;
        if (type !== 'string' || choices || pattern) continue;
        const where = `${name}.${argument}`;
        const pass = (text: string) => me.tool(name, { ...least, [argument]: form.type === 'array' ? Array(form.minItems ?? 1).fill(text) : text });
        const tooLong = /too_big|too long/i;
        for (const text of ['x'.repeat(maxLength), `${'x'.repeat(maxLength - 1)}😀`]) expect((await pass(text)).text, where).not.toMatch(tooLong);
        limits.add(maxLength);
        db.mockClear();
        touched.length = 0;
        for (const text of ['x'.repeat(maxLength + 1), `${'x'.repeat(maxLength)}😀`, '가'.repeat(1_000_000)]) {
          const { text: refusal, isError } = await pass(text);
          expect([isError, touched, db.mock.calls.length], where).toEqual([true, [], 0]);
          expect(refusal, where).toMatch(tooLong);
          expect(refusal, where).toContain(argument);
        }
      }
    }
    db.mockRestore();
    expect([...documented.replace(',', '').matchAll(/\d+/g)].map(Number)).toEqual([...limits].sort((a, b) => b - a));
  });

  it('every document that ships names tools the server has, and the profiles of the project name them all', () => {
    const folders = ['agents', 'skills', 'commands', 'prompts', 'hooks', 'scripts'];
    const files = folders.flatMap((dir) => fs.readdirSync(path.join(REPO, dir), { recursive: true, encoding: 'utf8' }).map((file) => path.join(dir, file)))
      .filter((file) => /\.(md|json|m?js|cjs|sh)$/.test(file)).concat('README.md', 'README-KR.md', 'CLAUDE.md', 'CODEX.md', '.claude-plugin/plugin.json');
    const named = files.flatMap((file) => [...read(file).matchAll(/mcp__[\w-]*memory-bank__(\w+)|`(\w+)` tool\b|\busing `(\w+)` to\b/g)]
      .map((m) => ({ file, name: m[1] ?? m[2] ?? m[3] })));
    expect(named.length).toBeGreaterThan(20);
    expect(named.filter(({ name }) => !names().includes(name))).toEqual([]);
    for (const profile of ['CLAUDE.md', 'CODEX.md']) {
      const lines = read(profile).split('\n').filter((line) => /MCP server\b.*\bexposing\b/.test(line));
      expect(lines.map((line) => [...line.matchAll(/`([a-z_, ]+)`/g)].flatMap((m) => m[1].split(/,\s*/)).sort()), profile).toEqual([names()]);
    }
    const allowed = /^tools: (.*)$/m.exec(read('agents/search-conversations.md'))![1];
    expect([...allowed.matchAll(/memory-bank__(\w+)/g)].map((m) => m[1]).sort()).toEqual(['read', 'search']);
  });

  it('the prompt of the search agent has its parts, and an example with percentages the tool really gives, which says what they are not', () => {
    expect(tools.find((t) => t.name === 'search')!.description).toMatch(/cosine similarity[^.]*unrelated text[^.]*8\d%[^.]*not as a confidence/);
    const [rules, example] = read('prompts/search-agent.md').split('## Example Output');
    const own = ['{TOPIC}', '{SEARCH_QUERY}', '{FOCUS_AREAS}', '**DO:**', '**DO NOT:**', '200-1000 words', 'File:', 'Status:'];
    expect(own.filter((part) => !rules.includes(part))).toEqual([]);
    for (const part of ['### Summary', '### Sources', '### For Follow-Up']) expect([rules, example]).toEqual(Array(2).fill(expect.stringContaining(part)));
    const percentages = [...example.matchAll(/(\d+)% match/g)].map((m) => Number(m[1]));
    expect(percentages.length).toBeGreaterThan(2);
    expect(percentages.filter((p) => p < 83 || p > 92)).toEqual([]);
  });

  it('the server says which version of the plugin it is', async () => {
    const { result } = await me.ask('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(result.serverInfo).toEqual({ name: 'memory-bank', version: JSON.parse(read('package.json')).version });
  });
});

describe('sessions on one server', () => {
  const PLACES = ['/work/a', '/work/b', '/work/c'];
  const ACCOUNT = ['ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'CLAUDE_CONFIG_DIR'];
  const SESSIONS: SessionContext[] = [
    { cwd: '/work/a', childEnv: { ANTHROPIC_API_KEY: 'key-a', ANTHROPIC_MODEL: 'model-a' } },
    { cwd: '/work/b', childEnv: { ANTHROPIC_API_KEY: 'key-b', CLAUDE_CONFIG_DIR: '/b' } },
    { cwd: '/work/c', childEnv: { ANTHROPIC_API_KEY: 'key-c' }, childEnvMissing: ['CLAUDE_CONFIG_DIR'] },
    { cwd: null, childEnv: {} },
  ];
  /** What is asked in the n-th call, and the argument that names another project than the session's own. */
  const ASKS: Record<string, { args: (n: number) => object; project: string }> = {
    search_facts: { args: () => ({ query: 'deploy rule' }), project: 'project' },
    trace_fact: { args: () => ({ query: 'deploy rule', limit: 10 }), project: 'project' },
    list_tags: { args: () => ({}), project: 'project' },
    cross_project_insights: { args: () => ({ query: 'deploy rule', limit: 20 }), project: 'current_project' },
    ask_avatar: { args: (n) => ({ question: `${n}: which rule?` }), project: 'project' },
  };
  const anyCall = fc.record({ who: fc.nat(3), name: fc.constantFrom(...Object.keys(ASKS)), named: fc.constantFrom(undefined, undefined, '', ...PLACES) });

  // monotonicity-ok: sessions whose settings or whose working directory did not arrive had tests of their own; they are in this property now
  forAll('each gets the answers of its own project or the one it names, with its own account or none, whatever the others ask at the same time',
    [fc.array(anyCall, { minLength: 1, maxLength: 12 })], async (calls) => {
      const db = getSearchDb();
      if (db.prepare(`SELECT 1 FROM facts WHERE fact LIKE 'only %'`).get() === undefined) {
        for (const project of PLACES) setFactTags(db, fact(`only ${project} deploys like this`, project), [`tag-of-${project.slice(-1)}`]);
      }
      for (const name of ACCOUNT) vi.stubEnv(name, 'the server');
      seen.asked.length = 0;
      const sessions = SESSIONS.map(connect);
      const answers = await Promise.all(calls.map(({ who, name, named }, n) =>
        sessions[who].tool(name, { ...ASKS[name].args(n), [ASKS[name].project]: named })));
      let asked = 0;
      for (const [n, { text, isError }] of answers.entries()) {
        const { who, name, named } = calls[n];
        const project = named || SESSIONS[who].cwd;
        const isAvatar = name === 'ask_avatar';
        let refusal = null;
        if (isAvatar && who === 2) refusal = 'CLAUDE_CONFIG_DIR';
        if (project === null) refusal = `pass \`${ASKS[name].project}\``;
        expect(isError, text).toBe(refusal !== null);
        if (refusal !== null || isAvatar) expect(text).toContain(refusal ?? `answer to ${n}: `);
        if (refusal !== null) continue;
        asked += Number(isAvatar);
        const inIt = PLACES.filter((p) => text.includes(name === 'list_tags' ? `tag-of-${p.slice(-1)}` : `only ${p} deploys`));
        if (name === 'cross_project_insights') expect(inIt).toEqual(PLACES.filter((p) => p !== project));
        else if (!isAvatar || inIt.length > 0) expect(inIt).toEqual([project]);
      }
      expect(seen.asked).toHaveLength(asked);
      for (const { prompt, env } of seen.asked) {
        const { childEnv } = SESSIONS[calls[Number(/Question: (\d+)/.exec(prompt)![1])].who];
        for (const name of ACCOUNT) expect(env[name], name).toBe(childEnv![name] ?? 'the server');
      }
    }, { runs: 40, timeout: 600_000 });

  it('dates and the order of names are those of the session that asks', async () => {
    const words = ['zebra', 'äpple', 'apple'];
    for (const word of words) setFactTags(getSearchDb(), fact(`about ${word}`, '/work/words'), [word]);
    const day = new Date('2026-10-01T00:00:00.000Z');
    await Promise.all(['de-DE', 'sv-SE'].map(async (locale) => {
      const session = connect({ cwd: '/work/words', locale });
      const tags = [...(await session.tool('list_tags')).text.matchAll(/^- (\S+) \(1\)/gm)].map((m) => m[1]);
      expect(tags.filter((tag) => words.includes(tag))).toEqual([...words].sort((a, b) => a.localeCompare(b, locale)));
      expect((await session.tool('read', { path: talk })).text).toContain(day.toLocaleString(locale));
    }));
    expect('äpple'.localeCompare('zebra', 'de-DE')).not.toBe('äpple'.localeCompare('zebra', 'sv-SE'));
  });
});

describe('a call', () => {
  /** Arguments as the schema of a tool has them, some left out and some wrong. */
  const argumentsFor = ({ inputSchema: { properties, required = [] } }: Listed): fc.Arbitrary<Record<string, unknown>> => {
    const value = (schema: any): fc.Arbitrary<unknown> => {
      if (schema.oneOf) return fc.oneof(...schema.oneOf.map(value));
      if (schema.enum) return fc.constantFrom(...schema.enum);
      if (schema.type === 'array') return fc.array(value(schema.items), { minLength: schema.minItems ?? 0, maxLength: 3 });
      if (schema.type === 'number') return fc.integer({ min: schema.minimum ?? 0, max: Math.min(schema.maximum ?? 9, 9) });
      if (schema.type === 'boolean') return fc.boolean();
      return schema.pattern ? fc.constantFrom('2026-01-01', '2026-12-31') : fc.constantFrom('deploy rule', '배포 설정', '/work/a', 'no such thing', '%_\\');
    };
    const right = fc.record(Object.fromEntries(Object.entries(properties).map(([name, schema]) => [name, value(schema)])), { requiredKeys: required });
    const wrong = fc.dictionary(fc.constantFrom(...Object.keys(properties), 'not_an_argument'), fc.constantFrom(null, -1, 1e9, '', {}, []), { maxKeys: 2 });
    return fc.oneof({ weight: 4, arbitrary: right }, { weight: 1, arbitrary: fc.tuple(right, wrong).map(([r, w]) => ({ ...r, ...w })) });
  };

  it('is answered whatever its arguments are, and opens no database of its own, whether it works or fails', async () => {
    const db = getSearchDb();
    const { opened } = seen;
    let failures = 0;
    for (const tool of tools) {
      await fc.assert(fc.asyncProperty(argumentsFor(tool), fc.constantFrom('works', 'works', 'no embedding', 'no table', 'no model'), async (args, how) => {
        if (how === 'no model') seen.failure = 'API Error: 400 invalid request';
        if (how === 'no embedding') during.embedding = () => { throw new Error('the model is gone'); };
        if (how === 'no table') db.exec('ALTER TABLE facts RENAME TO facts_away');
        const { text, isError } = await me.tool(tool.name, args).finally(() => {
          delete during.embedding;
          seen.failure = '';
          if (how === 'no table') db.exec('ALTER TABLE facts_away RENAME TO facts');
        });
        if (text.includes('⚠️ LLM')) expect([isError, ++failures > 0]).toEqual([true, true]);
        expect(text).not.toMatch(/ReferenceError|is not defined|require|is not a function|Cannot read propert/);
        if (isError) expect(text.length).toBeGreaterThan(10);
        else expect(args).not.toHaveProperty('not_an_argument');
        expect([getSearchDb() === db, db.open, db.inTransaction, seen.opened]).toEqual([true, true, false, opened]);
      }), { seed: 20261222, numRuns: 25 });
    }
    expect(failures, 'a notice in the place of an answer').toBeGreaterThan(0);
  }, 600_000);

  it('without arguments is one with none, and names what is missing: every tool', async () => {
    for (const { name, inputSchema: { required = [] } } of tools) {
      const without = await me.tool(name);
      expect(without, name).toEqual(await me.tool(name, {}));
      expect(without.isError, name).toBe(required.length > 0);
      for (const argument of required) expect(without.text, name).toContain(argument);
    }
    expect((await me.tool('no_such_tool')).text).toBe('Error: Unknown tool: no_such_tool');
  });

  it('to search shows what it found also when the facts beside it cannot be shown, and says so once', async () => {
    const db = getSearchDb();
    for (const query of ['how do we deploy?', 'deploy rule', 'nothing like it']) for (const response_format of ['markdown', 'json']) {
      const whole = await me.tool('search', { query, response_format });
      expect(whole.text).not.toContain('Related knowledge unavailable');
      const [found] = whole.text.split('\n---\n**Related Knowledge');
      for (const why of ['no such table: facts', 'the model is gone']) {
        let embeddings = 0;
        during.embedding = () => { if (++embeddings > 1 && why === 'the model is gone') throw new Error(why); };
        if (why !== 'the model is gone') db.exec('ALTER TABLE facts RENAME TO facts_away');
        const answer = await me.tool('search', { query, response_format });
        if (why !== 'the model is gone') db.exec('ALTER TABLE facts_away RENAME TO facts');
        delete during.embedding;
        expect(answer).toEqual({ isError: false, text: response_format === 'json' ? whole.text : `${found}\n---\n_Related knowledge unavailable: ${why}_\n` });
      }
    }
  });

  it('that passes an argument which changes nothing is told so, and nobody else is', async () => {
    const note = '_Note: `project` is not applied: these totals cover the whole graph (every project)._\n';
    const { text } = await me.tool('graph_stats');
    expect(await me.tool('graph_stats', { project: '/work/a' })).toEqual({ isError: false, text: text + note });
    expect(tools.find((t) => t.name === 'graph_stats')!.inputSchema.properties.project.description).toContain('not applied');
  });

  it('starts in a turn of the event loop of its own, so a server with many of them hears its other sessions between two', async () => {
    seen.ran.length = 0;
    let going = true;
    const others = (): void => { seen.ran.push('the others'); if (going) setImmediate(others); };
    setImmediate(others);
    await Promise.all(Array.from({ length: 30 }, () => me.tool('graph_stats')));
    going = false;
    expect(seen.ran.filter((who) => who === 'a call')).toHaveLength(30);
    expect(seen.ran.join(' ')).not.toContain('a call a call');
  });

  const anyTags = fc.array(fc.constantFrom('a', 'b', 'c', 'Kept Tag', 'bad"tag', 'bad tag!', ''), { maxLength: 3 });
  const tooMany = Array.from({ length: 31 }, (_, i) => `t${i}`);
  const some = fc.option(fc.oneof({ weight: 5, arbitrary: anyTags }, { weight: 1, arbitrary: fc.constant(tooMany) }), { nil: undefined });
  const anyChange = fc.record({ set: some, add: some, remove: some }, { requiredKeys: [] });
  forAll('to tag_fact does all of it or nothing', [fc.uniqueArray(fc.constantFrom('a', 'b', 'x'), { maxLength: 3 }), anyChange], async (before, change) => {
    const id = fact('a fact with tags');
    setFactTags(getSearchDb(), id, before);
    const { text, isError } = await me.tool('tag_fact', { fact_id: id, ...change });
    const { set, add = [], remove = [] } = change;
    const named = (tags: string[]): string[] => tags.map((tag) => tag.trim().toLowerCase().replace(/\s+/g, '-'));
    const changed = [...new Set([...(set ? named(set) : before), ...named(add)])].filter((tag) => !named(remove).includes(tag));
    expect(getFactTags(getSearchDb(), id)).toEqual(isError ? before : changed);
    if (!isError) expect(text).toContain(`Current tags: ${changed.join(', ') || '(none)'}`);
  }, { runs: 300, examples: [[['a', 'b'], { set: ['c'], add: ['bad"tag'] }], [['a'], { set: ['b', 'c'], add: tooMany }]] });

  const anyLengths = fc.array(fc.integer({ min: 1, max: 60_000 }), { minLength: 1, maxLength: 6 });
  forAll('is answered in so many characters at most, says when that was not enough, and JSON stays whole',
    [anyLengths, fc.constantFrom('search_facts', 'trace_fact', 'explore_graph', 'list_tags', 'search')], async (lengths, name) => {
      const project = `/work/${lengths.join('-')}`;
      const texts = lengths.map((length, i) => `${i}`.padEnd(length, '긴 사실 ').trim());
      for (const text of texts) setFactTags(getSearchDb(), fact(text, project), ['long']);
      const session = connect({ cwd: project });
      const { text } = await session.tool(name, name === 'list_tags' ? { tags: ['long'] } : { query: 'deploy rule' });
      expect(text.length).toBeLessThanOrEqual(ANSWER_MAX_CHARS);
      const isCut = /_Output truncated: \d+ characters is more than one answer holds\./.test(text);
      if (isCut) expect(text.length).toBeGreaterThan(ANSWER_MAX_CHARS - 10);
      else if (name === 'search_facts') expect(texts.filter((whole) => !text.includes(whole))).toEqual([]);
      expect(JSON.parse((await session.tool('search', { query: 'deploy rule', limit: 50, response_format: 'json' })).text)).toHaveProperty('results');
    }, { runs: 40, timeout: 600_000 });
});

describe('read opens files of the conversation folders and no other', () => {
  /** What each of the two forms of a conversation can be. */
  const KINDS = ['absent', 'a file', 'a link inside', 'a link to a trap', 'a link outside'] as const;
  const write = (file: string, words: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, file.endsWith('.zst') ? zlib.zstdCompressSync(Buffer.from(turn('q', words))) : turn('q', words));
  };
  const outside = (): string => path.join(home.dir, 'outside');

  it('every arrangement of a conversation and its packed form: files, links and which is newer', async () => {
    const inside = (dir: string): string => path.join(home.archive, dir);
    for (const [end, other] of [['', '.zst'], ['.zst', '']]) {
      write(path.join(outside(), `c.jsonl${end}`), 'SECRET');
      write(path.join(inside('inner'), `c.jsonl${end}`), 'inside');
      // A trap: a file inside whose other form is newer and leads outside.
      write(path.join(inside(`trap${end}`), `c.jsonl${end}`), 'inside');
      fs.utimesSync(path.join(inside(`trap${end}`), `c.jsonl${end}`), 0, 0);
      fs.symlinkSync(path.join(outside(), `c.jsonl${other}`), path.join(inside(`trap${end}`), `c.jsonl${other}`));
    }
    const sources = path.join(home.dir, 'other-agent');
    vi.stubEnv('MEMORY_BANK_AGENT_SOURCES', JSON.stringify([{ name: 'other', sourceDir: sources }]));
    const outcomes = { refused: 0, given: 0 };
    for (const root of [home.archive, home.projects, sources]) for (const plain of KINDS) for (const zst of KINDS) for (const newer of ['', '.zst']) {
      const dir = path.join(root, `${plain}-${zst}-${newer}`.replaceAll(' ', '-'));
      fs.mkdirSync(dir, { recursive: true });
      for (const [kind, end] of [[plain, ''], [zst, '.zst']] as const) {
        const file = path.join(dir, `x.jsonl${end}`);
        const at = new Date(end === newer ? '2026-02-01' : '2026-01-01');
        const target = { 'a link inside': inside('inner'), 'a link to a trap': inside(`trap${end}`) }[kind as string] ?? outside();
        if (kind === 'a file') write(file, 'inside');
        if (kind === 'a file') fs.utimesSync(file, at, at);
        else if (kind !== 'absent') fs.symlinkSync(path.join(target, `c.jsonl${end}`), file);
      }
      for (const asked of ['', '.zst']) {
        const { text, isError } = await me.tool('read', { path: path.join(dir, `x.jsonl${asked}`) });
        const where = `${root} ${plain} ${zst} ${newer} ${asked}: ${text.slice(0, 80)}`;
        expect([text.includes('SECRET'), text.includes('inside')], where).toEqual([false, !isError]);
        if (!/trap|outside/.test(plain + zst) && plain + zst !== 'absentabsent') expect(isError, where).toBe(false);
        outcomes[isError ? 'refused' : 'given']++;
      }
    }
    expect(Math.min(...Object.values(outcomes))).toBeGreaterThan(20);
  }, 600_000);

  it('a path outside is refused with the same words whether a file is there or not, and a relative one is from the folder of the session', async () => {
    write(path.join(outside(), 'there.jsonl'), 'SECRET');
    fs.symlinkSync(outside(), path.join(home.archive, 'way-out'));
    const refusal = { isError: true, text: 'Error: Access denied: path is outside the conversation archive' };
    for (const dir of [outside(), `${home.archive}/../outside`, path.join(home.archive, 'way-out')]) for (const name of ['there', 'not-there']) {
      expect(await me.tool('read', { path: `${dir}/${name}.jsonl` })).toEqual(refusal);
    }
    const from = async (cwd: string | null): Promise<string> => (await connect({ cwd }).tool('read', { path: 'talk.jsonl' })).text;
    expect(await from(path.dirname(talk))).toContain('with the release script');
    expect(await from(outside())).toContain('Access denied');
    expect(await from(null)).toContain('pass the absolute path');
  });
});
