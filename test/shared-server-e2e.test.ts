import { afterAll, describe, expect, it, vi } from 'vitest';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { commandLineOf } from '../src/proc.js';
import { sharedMode } from '../src/shared-mode.js';
import { configDir, endAll, filesOf, installPlugin, serverLog, serversOf, Session, sessionEnv, shortDir } from './kit/sessions.js';

// monotonicity-ok: a server that is killed, hangs, is updated or rebuilt had a test each; now one session lives through all of
// them. That ps shows a long command line and that an ending server leaves the socket of another is seen on the real servers
// here (their path is long, their socket file is taken away), and what ships is checked in wrapper.test.ts.
const plugin = installPlugin();
const until = (what: () => void): Promise<void> => vi.waitFor(what, { timeout: 60_000, interval: 50 });
const session = (config: string, extra: NodeJS.ProcessEnv = {}, cwd?: string): Session => new Session(plugin.wrapper, sessionEnv(config, extra), cwd);
const works = async (one: Session): Promise<void> => expect(await one.tool('graph_stats')).toContain('Knowledge Graph Statistics');
afterAll(endAll);

describe('sessions and their shared server, as processes', () => {
  it('sessions that start at once share one server that knows each of them and nothing of what is theirs alone, and that ends after them', async () => {
    const config = configDir();
    const folders = [shortDir(), shortDir(), shortDir()];
    const own = { CLAUDE_CODE_SESSION_ID: 'mine', ANTHROPIC_API_KEY: 'k', GITHUB_TOKEN: 't', LANG: 'ko_KR.UTF-8' };
    const all = await Promise.all(folders.map((folder, i) => session(config, i === 0 ? own : {}, folder).begin()));
    expect(await Promise.all(all.map((s) => s.tool('list_tags')))).toEqual(folders.map((folder) => expect.stringContaining(`Project: ${folder}\n`)));
    const [server, ...others] = serversOf(config);
    expect(others).toEqual([]);
    expect(serverLog(config).match(/ready: /g)).toHaveLength(1);
    const names = /environment names: (.*)/.exec(serverLog(config))![1].split(', ');
    expect(names.filter((name) => !name.startsWith('MEMORY_BANK_'))).toEqual(['HOME']);
    expect(fs.statSync(filesOf(config, '.sock')[0]).mode & 0o077).toBe(0);
    // Each session is one process, and it needs no signal to end.
    for (const s of all) s.child.stdin!.end();
    expect(await Promise.all(all.map((s) => s.ended))).toEqual(all.map(() => ({ code: 0, signal: null })));
    await until(() => expect(commandLineOf(server)).toBe(''));
    expect(serverLog(config)).toContain('exit: idle');
    expect(filesOf(config)).toEqual([]);
  }, 600_000);

  it('a session goes on when its server is killed or hangs, after an update, and after a rebuild of the same version', async () => {
    const config = configDir();
    const one = await session(config, { MEMORY_BANK_RELAY_PING_AFTER_MS: '500', MEMORY_BANK_RELAY_STABLE_MS: '1' }).begin();
    await works(one);
    for (const end of ['SIGKILL', 'SIGSTOP'] as const) {
      const [server] = serversOf(config);
      process.kill(server, 'SIGSTOP');
      const lost = one.tool('graph_stats');
      process.kill(server, end);
      expect(await lost).toMatch(/^error -32001: .*please retry/);
      await works(one);
      expect(commandLineOf(server)).toBe('');
    }
    plugin.setVersion('99.0.0');
    await until(() => expect(one.err).toContain('live-swapping server'));
    await works(one);
    expect(serverLog(config)).toContain('ready: version 99.0.0');
    fs.appendFileSync(path.join(plugin.root, 'dist', 'show.js'), '\n// built again\n');
    await until(() => expect(serverLog(config)).toContain('retiring: the compiled code on disk changed'));
    for (const server of serversOf(config)) process.kill(server, 'SIGKILL');
    await until(() => expect(one.err).toContain('server crashed (code=77 signal=null)'));
    await works(one);
    expect(new Set(one.messages.map((m) => m.id)).size).toBe(one.messages.length);
  }, 600_000);

  it('a server whose socket file was removed makes way for another, and does not take that one its name when it ends', async () => {
    const config = configDir();
    const one = await session(config).begin();
    const [first] = serversOf(config);
    fs.unlinkSync(filesOf(config, '.sock')[0]);
    await until(() => expect(serverLog(config)).toContain('retiring: socket name lost'));
    const two = await session(config).begin();
    await works(one);
    one.child.stdin!.end();
    await until(() => expect(commandLineOf(first)).toBe(''));
    await works(await session(config).begin());
    await works(two);
    expect(serverLog(config).match(/ready: /g)).toHaveLength(2);
  }, 600_000);

  it('a server clears the start lock of a relay that was killed, not that of a living one, and says who answers the prompt hooks', async () => {
    const config = configDir();
    const one = await session(config).begin();
    const lock = filesOf(config, '.sock')[0].replace(/sock$/, 'lock');
    // Nobody has its pid any more, or a program that began after the lock was made. The clock was ahead once.
    for (const [pid, hours] of [[spawnSync(process.execPath, ['-e', '']).pid, 3], [process.pid, -24]]) {
      fs.writeFileSync(lock, `${pid}`);
      fs.utimesSync(lock, new Date(), new Date(Date.now() + hours * 3_600_000));
      await until(() => expect(fs.existsSync(lock)).toBe(false));
    }
    fs.writeFileSync(lock, `${process.pid}`);
    await until(() => expect(serverLog(config)).toContain('prompt injection: this server answers the hooks of this index dir'));
    expect(fs.readFileSync(lock, 'utf8')).toBe(`${process.pid}`);
    // Another server of this index dir says once that it does not answer them, and nothing about who does.
    const other = await session(config, { MEMORY_BANK_FACT_MODEL: 'another' }).begin();
    await until(() => expect(serverLog(config)).toContain('prompt injection: this server does not hold the inject socket of this index dir'));
    await Promise.all([works(one), works(other)]);
    expect(serverLog(config).match(/prompt injection:/g)).toHaveLength(2);
  }, 600_000);

  it('answers while another process has the write lock, also to the other sessions', async () => {
    const config = configDir();
    const [one, two] = await Promise.all([session(config).begin(), session(config).begin()]);
    await works(one);
    const db = new Database(path.join(config, 'conversation-index', 'db.sqlite'));
    db.exec('BEGIN IMMEDIATE');
    const from = Date.now();
    const tagged = one.tool('tag_fact', { fact_id: 'x', add: ['t'] });
    const reads = ['graph_stats', 'list_tags', 'search_ontology'].flatMap((name) => [one.tool(name), two.tool(name)]);
    reads.push(...['search_facts', 'trace_fact', 'explore_graph', 'cross_project_insights'].map((name) => two.tool(name, { query: 'anything' })));
    for (const answer of await Promise.all(reads)) expect(answer).not.toMatch(/locked|^error/i);
    expect(Date.now() - from).toBeLessThan(4_500);
    db.exec('ROLLBACK');
    db.close();
    expect(await tagged).toBe('Error: fact not found: x');
  }, 600_000);

  it.each([[{}, 'stdin'], [{}, 'SIGTERM'], [{ MEMORY_BANK_SHARED_SERVER: '0' }, 'stdin']] as const)(
    'dist/mcp-server.js on its own is a server too, for the wrappers of older versions, and ends with 0 when it is told to: %o, %s', async (extra, end) => {
      const one = await new Session(plugin.entry, sessionEnv(configDir(), extra)).begin();
      expect((await one.ask('tools/list')).result.tools).toHaveLength(11);
      expect(one.err.includes('shared server off: MEMORY_BANK_SHARED_SERVER is off')).toBe('MEMORY_BANK_SHARED_SERVER' in extra);
      if (end === 'stdin') one.child.stdin!.end();
      else one.child.kill(end);
      expect((await one.ended).code).toBe(0);
    }, 600_000);

  it('whatever else has the name of the socket is left alone, nothing is made where it points, and the session is told', async () => {
    await Promise.all(['a file', 'a folder', 'a link', 'a pipe'].map(async (what) => {
      const config = configDir();
      const mode = sharedMode({ entryUrl: `file://${plugin.entry}`, env: sessionEnv(config), cwd: '/tmp' });
      if (mode.kind !== 'shared') throw new Error(mode.reason);
      const { socketPath } = mode;
      const nowhere = path.join(config, 'nowhere');
      fs.mkdirSync(path.dirname(socketPath), { recursive: true });
      if (what === 'a file') fs.writeFileSync(socketPath, 'text');
      if (what === 'a folder') fs.mkdirSync(socketPath);
      if (what === 'a link') fs.symlinkSync(nowhere, socketPath);
      if (what === 'a pipe') spawnSync('mkfifo', [socketPath]);
      const { ino, mtimeMs } = fs.lstatSync(socketPath);
      const one = session(config);
      expect((await one.ask('initialize')).error, what).toMatchObject({ code: -32003 });
      expect((await one.ended).code, what).toBe(69);
      expect(one.err, what).toContain('the server exited during start-up (code 69)');
      expect(serverLog(config), what).toContain('something that is not a socket has the name of the socket');
      expect(fs.lstatSync(socketPath), what).toMatchObject({ ino, mtimeMs });
      expect(fs.existsSync(nowhere)).toBe(false);
    }));
  }, 600_000);

  it('a server that meets half of an update is started again; npm is not asked to repair that', async () => {
    const half = installPlugin();
    const file = path.join(half.root, 'dist', 'show.js');
    const whole = fs.readFileSync(file, 'utf8');
    const finish = `disk.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(whole)});`;
    fs.writeFileSync(file, `import disk from 'node:fs'; ${finish} throw new Error('the rest was written only now');\n${whole}`);
    const one = await new Session(half.wrapper, sessionEnv(configDir())).begin();
    await works(one);
    expect(one.err).toContain('server crashed (code=77 signal=null)');
    expect(one.err).not.toContain('rescue attempt');
  }, 600_000);

  it('an install that cannot run ends the session with the reason, and not as a server of its own', async () => {
    const broken = installPlugin();
    fs.unlinkSync(path.join(broken.root, 'node_modules'));
    fs.mkdirSync(path.join(broken.root, 'node_modules'));
    const config = configDir();
    const one = new Session(broken.wrapper, sessionEnv(config));
    expect((await one.ask('initialize')).error).toMatchObject({ code: -32003 });
    expect((await one.ended).code).toBe(70);
    expect(one.err).toContain('cannot start the shared server: the server exited during start-up (code 70)');
    expect(serverLog(config)).toContain('the server modules do not load');

    fs.unlinkSync(path.join(broken.root, 'dist', 'shared-server.js'));
    const two = new Session(broken.wrapper, sessionEnv(config));
    expect((await two.ended).code).toBe(69);
    expect(two.err).toContain('this install is incomplete: dist/shared-server.js is missing');
  }, 600_000);
});

describe('which way a session runs', () => {
  it('is one of three, for one reason, and an incomplete install is never a way to run: every combination of what decides it', () => {
    const root = shortDir();
    const places = { short: root, long: path.join(root, 'x'.repeat(90)), relative: path.join(root, 'relative') };
    for (const place of Object.values(places)) fs.mkdirSync(path.join(place, 'conversation-index'), { recursive: true });
    fs.mkdirSync(path.join(root, 'dist'));
    const put = (there: boolean, text: string, ...file: string[]): void => {
      if (there) fs.writeFileSync(path.join(...file), text);
      else fs.rmSync(path.join(...file), { force: true });
    };
    const kinds = new Set<string>();
    for (const server of [true, false]) for (const version of ['1.2.3', 'not a file name', '', null]) for (const offFile of [true, false]) {
      for (const config of ['short', 'long', 'relative'] as const) for (const off of [undefined, '0', 'OFF', 'false', 'no', '1', '']) {
        for (const cwd of [root, null]) for (const platform of ['darwin', 'win32'] as const) for (const entry of ['mcp-server.js', 'mcp-server.ts']) {
          put(server, '', root, 'dist', 'shared-server.js');
          put(version !== null, JSON.stringify({ version }), root, 'package.json');
          put(offFile, '', places[config], 'conversation-index', 'shared-server.off');
          const nowhere = config === 'relative' && cwd === null;
          const rules: Array<[boolean, string]> = [
            [['0', 'OFF', 'false', 'no'].includes(off ?? ''), 'switch-off'], [platform === 'win32', 'windows'], [entry.endsWith('.ts'), 'source-run'],
            [offFile && !nowhere, 'switch-off-file'], [!server, 'server-file-missing'], [!version, 'no-version'], [nowhere, 'relative-path'],
            [config === 'long' || version === 'not a file name', 'socket-path-too-long'], [true, 'shared'],
          ];
          const expected = rules.find(([applies]) => applies)![1];
          const env = { MEMORY_BANK_CONFIG_DIR: config === 'relative' ? config : places[config], MEMORY_BANK_SHARED_SERVER: off };
          const mode = sharedMode({ entryUrl: `file://${root}/dist/${entry}`, env, cwd, platform });
          const given = JSON.stringify({ server, version, config, offFile, off, cwd, platform, entry });
          assert.equal(mode.kind === 'shared' ? 'shared' : mode.reason, expected, given);
          assert.equal(mode.kind === 'broken', ['no-version', 'server-file-missing'].includes(expected));
          kinds.add(mode.kind);
        }
      }
    }
    expect([...kinds].sort()).toEqual(['broken', 'session-local', 'shared']);
    sharedMode({ entryUrl: `file://${root}/dist/mcp-server.js`, env: { MEMORY_BANK_CONFIG_DIR: path.join(root, 'new') }, cwd: null });
    expect(fs.existsSync(path.join(root, 'new'))).toBe(false);
  }, 600_000);
});
