/** Sessions as Claude Code starts them: a copy of the plugin, processes, and one end for all of them. */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { onLines } from '../../src/wrapper-core.js';
import { commandLineOf } from '../../src/proc.js';
import { emptyDb, REPO } from './world.js';

/** A socket path has to be short, and the temp folder of a Mac is long. */
export const shortDir = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/mbs-'));
  dirs.push(dir);
  return dir;
};
const dirs: string[] = [];
/** A config folder with an empty index in it. */
export function configDir(): string {
  const dir = shortDir();
  fs.mkdirSync(path.join(dir, 'conversation-index'));
  fs.writeFileSync(path.join(dir, 'conversation-index', 'db.sqlite'), emptyDb().serialize());
  return dir;
}
const sessions: Session[] = [];

export interface Plugin { root: string; wrapper: string; entry: string; setVersion(version: string): void }

/** An installed plugin that a test may change, in a long path. Its embedding model makes the same vector of every text. */
export function installPlugin(): Plugin {
  const root = path.join(shortDir(), 'long'.repeat(50), 'long'.repeat(50));
  for (const part of ['dist', 'cli']) fs.cpSync(path.join(REPO, part), path.join(root, part), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'dist', 'embeddings.js'), `export * from './embedding-version.js';
    export const initEmbeddings = async () => {}, embeddingsReady = () => true, BACKGROUND_PROBES = [], queryBaseline = async () => 0.8;
    export const generateEmbedding = async () => Array(384).fill(384 ** -0.5), generateExchangeEmbedding = generateEmbedding;`);
  const original = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const setVersion = (version: string): void => {
    fs.writeFileSync(path.join(root, 'package.json.new'), JSON.stringify({ ...original, version }));
    fs.renameSync(path.join(root, 'package.json.new'), path.join(root, 'package.json'));
  };
  setVersion(original.version);
  return { root, wrapper: path.join(root, 'cli', 'mcp-server-wrapper.js'), entry: path.join(root, 'dist', 'mcp-server.js'), setVersion };
}

/** The environment of a session with this config dir: nothing of the developer's, short times. */
export const sessionEnv = (config: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH, HOME: path.join(config, 'home'), MEMORY_BANK_CONFIG_DIR: config, MEMORY_BANK_TEST_GUARD: '1',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
  MEMORY_BANK_SHARED_IDLE_MS: '1500', MEMORY_BANK_SHARED_TICK_MS: '300', MEMORY_BANK_SHARED_RETIRE_GRACE_MS: '300', MEMORY_BANK_WRAPPER_POLL_MS: '200',
  MEMORY_BANK_RELAY_DEBUG: '1', MEMORY_BANK_WRAPPER_NO_NPM: '1', ...extra,
});

type Message = Record<string, any>;
export class Session {
  readonly child: ChildProcess;
  readonly messages: Message[] = [];
  err = '';
  readonly ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private last = 0;
  private readonly waiting = new Map<number, (message: Message) => void>();

  constructor(program: string, env: NodeJS.ProcessEnv, cwd = '/tmp') {
    sessions.push(this);
    this.child = spawn(process.execPath, [program], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    onLines(this.child.stdout!, (line) => {
      const message = JSON.parse(line);
      this.messages.push(message);
      this.waiting.get(message.id)?.(message);
    });
    this.child.stderr!.setEncoding('utf8').on('data', (text: string) => { this.err += text; });
    this.child.stdin!.on('error', () => { /* it has ended */ });
    this.ended = new Promise((resolve) => { this.child.on('close', (code, signal) => resolve({ code, signal })); });
  }

  send(message: object): void { this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); }
  ask(method: string, params: object = {}): Promise<Message> {
    const id = ++this.last;
    this.send({ id, method, params });
    return new Promise((resolve) => { this.waiting.set(id, resolve); });
  }
  async begin(): Promise<this> {
    const { result, error } = await this.ask('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    if (!result) throw new Error(`no server: ${JSON.stringify(error)}`);
    this.send({ method: 'notifications/initialized' });
    return this;
  }
  /** What a tool says, or the error of the call. */
  async tool(name: string, args: object = {}): Promise<string> {
    const { result, error } = await this.ask('tools/call', { name, arguments: args });
    return error ? `error ${error.code}: ${error.message}` : result.content[0].text;
  }
}

/** The files of the shared servers of this config dir that end like this: '.sock', '.pid', '.lock'. */
export function filesOf(config: string, end = ''): string[] {
  const index = path.join(config, 'conversation-index');
  const names = fs.existsSync(index) ? fs.readdirSync(index) : [];
  return names.filter((name) => /^mb-shared-[\d.]+-[\da-f]{8}\./.test(name) && name.endsWith(end)).map((name) => path.join(index, name));
}
/** The shared servers that run for this config dir. */
export const serversOf = (config: string): number[] => filesOf(config, '.pid').map((file) => Number(fs.readFileSync(file, 'utf8')))
  .filter((pid) => commandLineOf(pid).includes('shared-server.js --mb-shared='));
export const serverLog = (config: string): string => fs.readFileSync(path.join(config, 'conversation-index', 'logs', 'shared-server.log'), 'utf8');

/** End everything the tests started. */
export async function endAll(): Promise<void> {
  const all = sessions.splice(0);
  for (const { child } of all) child.kill('SIGKILL');
  await Promise.all(all.map((s) => s.ended));
  for (const dir of dirs.splice(0)) {
    for (const pid of serversOf(dir)) process.kill(pid, 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
