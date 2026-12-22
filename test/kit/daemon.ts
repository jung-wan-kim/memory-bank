/** Both sides of the prompt hook: daemons that do what a test says, and hooks run the way the host runs them. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterAll } from 'vitest';
import type { HookInput } from '../../src/inject-protocol.js';
import { ownVersion } from '../../src/proc.js';
import { injectSocketPathIn } from '../../src/version-guard.js';

const folders: string[] = [];
const servers = new Set<net.Server>();
afterAll(() => {
  for (const server of servers) server.close();
  for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true });
});

/** A config folder, `dir` or a new one. A socket needs a short path, and the usual folder for temporary files has a long one. */
export function shortConfig(dir = fs.mkdtempSync('/tmp/mb-')): { dir: string; index: string; socket: string } {
  folders.push(dir);
  const index = path.join(dir, 'conversation-index');
  fs.mkdirSync(index, { recursive: true });
  return { dir, index, socket: injectSocketPathIn(index, ownVersion())! };
}

/** A shell script that can be run. */
export function program(folder: string, name: string, text: string): string {
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, name);
  fs.writeFileSync(file, `#!/bin/bash\n${text}\n`, { mode: 0o755 });
  return file;
}

/** The bytes of a text, cut at these places. */
export function pieces(text: string | Buffer, cuts: number[]): Buffer[] {
  const bytes = Buffer.from(text as string);
  const at = [0, ...cuts.filter((cut) => cut < bytes.length).sort((a, b) => a - b), bytes.length];
  return at.slice(1).map((end, i) => bytes.subarray(at[i], end));
}

/** Listens on `socket` until the test file ends, or until it is closed. */
export async function listening(socket: string, serve: Act): Promise<net.Server> {
  const server = net.createServer((conn) => {
    conn.on('error', () => { /* the client is gone */ });
    serve(conn);
  });
  servers.add(server);
  await new Promise<void>((resolve, reject) => { server.on('error', reject).listen(socket, resolve); });
  return server;
}

/** What a killed server leaves: a socket nobody listens on. */
export async function deadSocket(file: string): Promise<void> {
  const server = await listening(`${file}.x`, () => {});
  fs.renameSync(`${file}.x`, file);
  await new Promise((resolve) => { server.close(resolve); });
}

/** What a daemon does with a request it has heard. */
export type Act = (conn: net.Socket) => void;
export const says = (words: string): Act => (conn) => { conn.end(words); };
/** Says the same every 50 ms. */
export const again = (words: string): Act => (conn) => {
  const timer = setInterval(() => conn.write(words), 50);
  conn.on('close', () => clearInterval(timer));
};

export interface Heard {
  /** The requests that came, and all that was said after them. */
  requests: HookInput[];
  after: string;
  /** Resolves when the last connection is closed. */
  over?: Promise<unknown>;
}
/** A daemon that hears a request to its end and then does `act`. */
export async function daemonThat(socket: string, act: Act): Promise<Heard> {
  const heard: Heard = { requests: [], after: '' };
  await listening(socket, (conn) => {
    let line = '';
    let isRead = false;
    heard.over = new Promise((resolve) => { conn.on('close', resolve); });
    conn.setEncoding('utf8');
    conn.on('data', (chunk: string) => {
      if (isRead) { heard.after += chunk; return; }
      line += chunk;
      if (!line.endsWith('\n')) return;
      isRead = true;
      heard.requests.push(JSON.parse(line));
      act(conn);
    });
  });
  return heard;
}

/** Say `pieces` one after the other and hear all that comes back; `then` is what to say to that. */
export function talk(socket: string, pieces: Array<string | Buffer>, then: (heard: string) => string | null = () => null): Promise<string> {
  return new Promise((resolve) => {
    const conn = net.connect({ path: socket, allowHalfOpen: true });
    let heard = '';
    conn.setEncoding('utf8');
    conn.on('error', () => resolve(heard));
    conn.on('close', () => resolve(heard));
    conn.on('data', (chunk) => { heard += chunk; });
    conn.on('end', () => { conn.end(then(heard) ?? ''); });
    const say = (): void => {
      const piece = pieces.shift();
      if (piece !== undefined) conn.write(piece, () => setImmediate(say));
    };
    conn.on('connect', say);
  });
}

export interface HookRun { out: string; err: string; status: number | null; ms: number }
/** Run a program as a hook with nothing in its environment but `env`. `input: null` leaves its stdin open. */
export function runHook(command: string, args: string[], { input = '', env = {}, cwd = '/tmp', deaf = false }: {
  input?: string | Buffer | null; env?: Record<string, string>; cwd?: string; /** nobody reads what it prints */ deaf?: boolean;
} = {}): Promise<HookRun> {
  return new Promise((resolve) => {
    const began = performance.now();
    const child = spawn(command, args, { cwd, env: { PATH: process.env.PATH, ...env }, timeout: 45_000, killSignal: 'SIGKILL' });
    const run: HookRun = { out: '', err: '', status: null, ms: 0 };
    child.stdout.setEncoding('utf8').on('data', (text) => { run.out += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { run.err += text; });
    if (deaf) child.stdout.destroy();
    child.stdin.on('error', () => { /* it did not wait for all of it */ });
    if (input !== null) child.stdin.end(input);
    child.on('close', (status) => { child.stdin.destroy(); resolve({ ...run, status, ms: performance.now() - began }); });
  });
}
