/**
 * Every order in which the steps of several processes can interleave, with the code as it is.
 *
 * A step is a file operation, a statement or a whole transaction on the shared database, or a look at another
 * process (`process.kill(pid, 0)`, `ps`). A process is where its steps got it: to let it take one more, its code runs
 * again from the start, the answers it already had are given to it again, the next step is carried out on the
 * shared state, and the run is cut off right after it. The search keeps the states it has seen, so it ends, and what
 * it says holds for every schedule of the given processes - with a process dying between any two steps when
 * `crashes` allows it.
 *
 * The code must do the same when it runs again with the same answers: ids come from `cryptoModule`, time stands still,
 * and what it awaits (stand-ins for the models) does not depend on anything else.
 *
 * Use: vi.mock('node:fs', async () => (await import('./kit/interleave.js')).fsModule), the same for
 * 'node:child_process' with `processModule`, 'node:net' with `netModule` and 'node:crypto' (or 'crypto') with
 * `cryptoModule`, as far as the code needs them; give the processes `sharedDb()` as their database and `explore` the
 * database they start from.
 */
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { vi } from 'vitest';

/** Not imported: a test that puts `cryptoModule` in its place would wait for this module, and this module for it. */
const crypto = process.getBuiltinModule('node:crypto');

interface FileEntry { text: string | null; ino: number; mtimeMs: number }
interface Answer { value?: unknown; error?: Error & { code: string } }
/** What a process has been told so far. The same answers in the same order are the same object. */
interface History { id: number; answers: Answer[]; next: Map<string, History> }
interface State {
  files: Map<string, FileEntry>;
  db: Buffer | null;
  told: History[];
  done: Array<{ value: unknown } | null>;
  dead: boolean[];
  crashes: number;
  notes: Array<[number, unknown]>;
}
interface Actor { pid: number; run: () => unknown; began?: number }

class Cut extends Error {}
class FsError extends Error {
  constructor(public code: string, op: string, file: string) { super(`${code}: ${op} '${file}'`); }
}

let state: State;
let actors: Actor[] = [];
let others: Record<number, number> = {};
let now = 0;
let inodes = 0;
let histories = 0;
/** The running process: which one, how many of its answers it has used, whether its step is made. */
let self = 0;
let used = 0;
let cut = false;

function learn(told: History, answer: Answer): History {
  const key = answer.error ? `${answer.error.code} ${answer.error.message}` : JSON.stringify(answer.value) ?? '';
  if (!told.next.has(key)) told.next.set(key, { id: ++histories, answers: [...told.answers, answer], next: new Map() });
  return told.next.get(key)!;
}

/**
 * One step of the running process: answered from what it was told, or carried out and then cut off. A step on files
 * that only this process knows by name is not cut off: nobody can see whether it came before or after another's.
 */
function step<T>(run: () => T, own = false): T {
  if (cut) throw new Cut();
  if (used === state.told[self].answers.length) {
    let answer: Answer;
    try {
      answer = { value: run() };
    } catch (error) {
      if (error instanceof Cut) throw error;
      answer = { error: error as Answer['error'] }; // the code's own too: a transaction it rolls back is a step like any other
    }
    state.told[self] = learn(state.told[self], answer);
    if (!own) { cut = true; throw new Cut(); }
  }
  const { value, error } = state.told[self].answers[used++];
  if (error) throw error;
  return structuredClone(value) as T; // the code may change what it was given, and is given it again
}

/** A name with a random id in it is another one when the code runs again: the n-th such name of a run is the same file each time. */
let random = new Map<string, string>();
const named = (file: string): string => file.replace(/[0-9a-f]{8}-[0-9a-f-]{27}(?=\.tmp)/, (id) => {
  if (!random.has(id)) random.set(id, `${actors[self].pid}#${random.size}`);
  return random.get(id)!;
});

/** The folders on the way to a file, outermost first. */
const foldersTo = (file: string): string[] => file.split('/').slice(1, -1).map((_, i, names) => `/${names.slice(0, i + 1).join('/')}`);
/** The file of that name, when there is one; its folders have to be there. */
function look(file: string, op: string): FileEntry | undefined {
  for (const folder of foldersTo(file)) {
    const found = state.files.get(folder);
    if (found?.text !== null) throw new FsError(found ? 'ENOTDIR' : 'ENOENT', op, file);
  }
  return state.files.get(file);
}
function entry(file: string, op: string): FileEntry {
  const found = look(file, op);
  if (!found) throw new FsError('ENOENT', op, file);
  return found;
}
/** The number of a file that a process makes at this point: the same one, whatever the others did before, or no two schedules would meet again. */
const numbers = new Map<string, number>();
function numberOf(file: string): number {
  const key = `${self} ${state.told[self].id} ${file}`;
  if (!numbers.has(key)) numbers.set(key, ++inodes);
  return numbers.get(key)!;
}
/** Write a file, whichever of its names it is opened by. */
const put = (file: string, text: string | null, ino = numberOf(file)): void => {
  for (const [name, { ino: its }] of [...state.files, [file, { ino }] as const]) if (its === ino) state.files.set(name, { text, ino, mtimeMs: now });
};
const under = (dir: string): string[] => [...state.files.keys()].filter((f) => f.startsWith(`${dir}/`));

/** The process that listens on a socket, when it is alive; a socket file is one that says `socket <pid>`. */
const listenerOf = (file: FileEntry | undefined): number | undefined => {
  const pid = Number(/^socket (\d+)$/.exec(file?.text ?? '')?.[1]);
  const at = actors.findIndex((a) => a.pid === pid);
  return (at < 0 ? pid in others : !state.dead[at]) ? pid : undefined;
};
const remember = (value: unknown): void => { state.notes = [...state.notes, [actors[self].pid, value]]; };
/** Take a file away. Taking the socket of another process that listens on it is noted: nobody can reach that one any more. */
function takeAway(file: string): void {
  const listener = listenerOf(state.files.get(file));
  if (listener !== undefined && listener !== actors[self].pid) remember(`took the socket of ${listener}`);
  state.files.delete(file);
}

/** The part of node:fs that lock, log and socket code uses. test/pid-lock-real.test.ts compares it with the real one. */
const operations: Record<string, (...args: never[]) => unknown> = {
  existsSync: (file: string) => { try { return look(file, 'access') !== undefined; } catch { return false; } },
  statSync: (file: string, options?: { throwIfNoEntry?: boolean }) => {
    const found = options?.throwIfNoEntry === false ? look(file, 'stat') : entry(file, 'stat');
    return found && { ino: found.ino, mtimeMs: found.mtimeMs, size: found.text?.length ?? 0, directory: found.text === null };
  },
  lstatSync: (file: string, options?: { throwIfNoEntry?: boolean }) => {
    const found = options?.throwIfNoEntry === false ? look(file, 'lstat') : entry(file, 'lstat');
    return found && { ino: found.ino, mtimeMs: found.mtimeMs, ctimeNs: found.mtimeMs, socket: found.text?.startsWith('socket ') ?? false };
  },
  readdirSync: (dir: string) => { entry(dir, 'scandir'); return under(dir).map((f) => f.slice(dir.length + 1)).filter((f) => !f.includes('/')); },
  appendFileSync: (file: string, text: string) => {
    const found = look(file, 'open');
    if (found?.text === null) throw new FsError('EISDIR', 'open', file);
    put(file, (found?.text ?? '') + text, found?.ino);
  },
  readFileSync: (file: string) => {
    const { text } = entry(file, 'open');
    if (text === null) throw new FsError('EISDIR', 'read', file);
    return text;
  },
  writeFileSync: (file: string, text: string | Uint8Array, options?: { flag?: string }) => {
    const found = look(file, 'open');
    if (found && options?.flag === 'wx') throw new FsError('EEXIST', 'open', file);
    if (found?.text === null) throw new FsError('EISDIR', 'open', file);
    put(file, typeof text === 'string' ? text : new TextDecoder().decode(text), found?.ino);
  },
  linkSync: (from: string, to: string) => {
    const source = entry(from, 'link');
    if (source.text === null) throw new FsError('EPERM', 'link', from);
    if (look(to, 'link')) throw new FsError('EEXIST', 'link', to);
    state.files.set(to, source);
  },
  renameSync: (from: string, to: string) => {
    const source = entry(from, 'rename');
    const target = look(to, 'rename');
    if (target && source.text === null && target.text !== null) throw new FsError('ENOTDIR', 'rename', to);
    if (target && source.text !== null && target.text === null) throw new FsError('EISDIR', 'rename', to);
    if (source.text === null && under(to).length > 0) throw new FsError('ENOTEMPTY', 'rename', to);
    if (target?.ino === source.ino) return; // two names of one file: nothing happens
    for (const file of [from, ...under(from)]) {
      const moved = state.files.get(file)!;
      state.files.delete(file);
      state.files.set(to + file.slice(from.length), moved);
    }
  },
  unlinkSync: (file: string) => {
    if (entry(file, 'unlink').text === null) throw new FsError('EPERM', 'unlink', file);
    takeAway(file);
  },
  rmSync: (file: string, options?: { force?: boolean; recursive?: boolean }) => {
    if (!options?.force) entry(file, 'rm');
    for (const f of options?.recursive ? [file, ...under(file)] : [file]) state.files.delete(f);
  },
  mkdirSync: (file: string, options?: { recursive?: boolean }) => {
    if (options?.recursive) for (const folder of foldersTo(file)) if (!state.files.has(folder)) put(folder, null);
    const found = look(file, 'mkdir');
    if (found && !(options?.recursive && found.text === null)) throw new FsError('EEXIST', 'mkdir', file);
    if (!found) put(file, null);
  },
};
const virtualFs = Object.fromEntries(Object.entries(operations).map(([name, run]) => [name, (...args: unknown[]) => {
  const given = args.map((a) => (typeof a === 'string' && a.startsWith('/') ? named(a) : a));
  const own = given.every((a) => typeof a !== 'string' || !a.startsWith('/') || a.includes(`.${actors[self].pid}#`));
  const answer = step(() => run(...given as never[]), own);
  const { directory, socket, mtimeMs } = (answer ?? {}) as { directory?: boolean; socket?: boolean; mtimeMs?: number };
  if (directory === undefined && socket === undefined) return answer;
  const more = { dev: 1, mtimeNs: mtimeMs, ctimeNs: mtimeMs, isDirectory: () => directory, isFile: () => !directory, isSocket: () => socket };
  return { ...answer as object, ...more };
}]));
export const fsModule = { default: virtualFs, ...virtualFs };

/**
 * node:net on the same files. A process listens on a socket until it closes it or dies, and closing removes whatever
 * has the name by then, as libuv does. It has the name (`socket <pid> bound`) before it takes connections.
 */
type Listeners = Record<string, (error?: Error) => void>;
const virtualNet = {
  connect: (file: string) => {
    const on: Listeners = {};
    const outcome = step(() => {
      const found = look(file, 'connect');
      return listenerOf(found) !== undefined ? 'connect' : found ? 'ECONNREFUSED' : 'ENOENT';
    });
    queueMicrotask(() => (outcome === 'connect' ? on.connect?.() : on.error?.(Object.assign(new Error(outcome), { code: outcome }))));
    const listen = (event: string, run: () => void): void => { on[event] = run; };
    return { on: listen, once: listen, setTimeout: () => {}, destroy: () => {} };
  },
  createServer: () => {
    let name = '';
    const on: Listeners = {};
    const listen = (event: string, run: (error?: Error) => void) => { on[event] = run; return server; };
    const server = {
      listening: false,
      on: listen,
      once: listen,
      off: (event: string) => { delete on[event]; return server; },
      unref: () => {},
      listen: (file: string, done?: () => void) => {
        name = file;
        const { pid } = actors[self];
        const ino = pid * 1000 + used; // the same number when the code runs again
        server.listening = step(() => {
          if (look(file, 'bind')) return false;
          put(file, `socket ${pid} bound`, ino);
          return true;
        });
        if (server.listening) step(() => { if (state.files.get(file)?.ino === ino) put(file, `socket ${pid}`, ino); });
        queueMicrotask(() => (server.listening ? done?.() : on.error?.(new FsError('EADDRINUSE', 'listen', file))));
      },
      close: (closed?: () => void) => {
        step(() => takeAway(name));
        server.listening = false;
        closed?.();
      },
    };
    return server;
  },
};
export const netModule = { default: virtualNet, ...virtualNet };
/** That process takes connections on its socket again, after its queue was full: nothing else about the file changes. */
export const takesConnections = (file: string, pid: number): void => step(() => { state.files.set(file, { ...state.files.get(file)!, text: `socket ${pid}` }); });
/** The process is killed here. */
export const die = (): void => { step(() => { remember('dead'); state.dead = state.dead.map((d, i) => d || i === self); }); };

/** `ps -o stat= -o lstart= -p <pid>`: that it runs, and when it began. */
export const processModule = {
  spawnSync: (_: string, args: string[]) => ({ stdout: step(() => {
    const pid = Number(args.at(-1));
    const began = others[pid] ?? actors.find((a) => a.pid === pid)?.began ?? 0;
    return `S ${new Date(began).toUTCString().replace(' GMT', '')}`;
  }) }),
};

/**
 * node:crypto with ids that are the same when the code runs again. The number of the step is in them: what a
 * transaction makes is not made again in later runs, so counting alone would give its ids out a second time.
 */
let ids = 0;
export const cryptoModule = { ...crypto, default: { ...crypto, randomUUID }, randomUUID };
function randomUUID(): string {
  const digits = (n: number, width: number): string => String(n).padStart(width, '0');
  return `00000000-0000-4000-8000-${digits(actors[self]?.pid ?? 0, 4)}${digits(used, 3)}${digits(++ids, 5)}`; // outside explore() too
}

/** Runs `use` on a copy of the shared database, which then takes its place if anything in it changed. */
let open: Database.Database | null = null;
function onDb<T>(use: (db: Database.Database) => T): T {
  if (open) return use(open); // inside a transaction
  return step(() => {
    open = databaseFrom(state.db!);
    const changes = () => `${open!.prepare('SELECT total_changes()').pluck().get()} ${open!.pragma('schema_version', { simple: true })}`;
    const before = changes();
    try {
      return use(open);
    } finally {
      if (changes() !== before) state.db = open.serialize();
      open.close();
      open = null;
    }
  });
}
/** Loading the vector extension takes longer than everything else in a step: it waits until something needs it. */
function databaseFrom(bytes: Buffer): Database.Database {
  const db = new Database(bytes);
  for (const name of ['prepare', 'exec'] as const) {
    const call = db[name].bind(db) as (sql: string) => never;
    db[name] = (sql: string) => {
      try {
        return call(sql);
      } catch (error) {
        if (!/vec0|vec_/.test((error as Error).message)) throw error;
        sqliteVec.load(db);
        return call(sql);
      }
    };
  }
  return db;
}
/** The database of the processes `explore` runs. A statement outside a transaction is a step, and a transaction is one. */
export function sharedDb(): Database.Database {
  const statement = (sql: string, how: Array<'pluck' | 'raw'> = []): unknown => Object.fromEntries([
    // Every step has a connection of its own, which cannot tell that another one has written: its content does.
    ...(['run', 'get', 'all'] as const).map((method) => [method, (...args: unknown[]) =>
      onDb((db) => (sql.includes('data_version') ? contentOf(state.db!) : how.reduce((s, h) => s[h](), db.prepare(sql))[method](...args)))]),
    ['iterate', (...args: unknown[]) => onDb((db) => how.reduce((s, h) => s[h](), db.prepare(sql)).all(...args))[Symbol.iterator]()],
    ...(['pluck', 'raw'] as const).map((h) => [h, () => statement(sql, [...how, h])]),
  ]);
  const transaction = (work: (...args: unknown[]) => unknown) => {
    const whole = (...args: unknown[]) => onDb((db) => db.transaction(() => work(...args))());
    return Object.assign(whole, { default: whole, deferred: whole, immediate: whole, exclusive: whole });
  };
  return {
    prepare: statement, transaction, open: true, name: ':memory:', memory: true, readonly: false,
    exec: (sql: string) => onDb((db) => { db.exec(sql); }),
    pragma: (sql: string, options?: Database.PragmaOptions) => onDb((db) => (sql === 'data_version' ? contentOf(state.db!) : db.pragma(sql, options))),
    close: () => {}, get inTransaction() { return open?.inTransaction ?? false; },
  } as unknown as Database.Database;
}

/** Something the check looks at (a lock is held, work begins). It is a step like a file operation. */
export const note = (value: unknown): void => { step(() => remember(value)); };

export interface View {
  notes: Array<[number, unknown]>;
  dead: number[];
  /** What each process that ended returned. */
  done: Map<number, unknown>;
  files: Record<string, string | null>;
  /** Looks into the shared database as it is in this state. */
  db: <T>(use: (db: Database.Database) => T) => T;
}
export interface Exploration {
  /** What each process runs, with its pid and the time it began (default: long ago). */
  processes: Actor[];
  /** What is there before (null: a directory), last changed at `writtenAt`. */
  files?: Record<string, string | null>;
  writtenAt?: number;
  /** The database the processes share, as `serialize()` returns it. */
  db?: Buffer;
  /** Other processes that are alive, and when they began. */
  alive?: Record<number, number>;
  crashes?: number;
  nowMs?: number;
  /** Called in every state; throw to report it. */
  check?: (view: View) => void;
  /** Called in every state in which nobody can go on. */
  atEnd?: (view: View) => void;
}

/** Two databases with the same bytes are the same; the header counts how often a file was written, which says nothing. */
const contents = new WeakMap<Buffer, string>();
function contentOf(db: Buffer): string {
  if (!contents.has(db)) {
    const hash = crypto.createHash('sha1').update(db.subarray(0, 24)).update(db.subarray(28, 92)).update(db.subarray(100));
    contents.set(db, hash.digest('hex'));
  }
  return contents.get(db)!;
}

/** The tests here may put something else in its place. */
const { setImmediate } = globalThis;

/** Search all schedules. Returns how many states there are; throws what a check throws, with the schedule that led there. */
export async function explore({ processes, files = {}, writtenAt = 0, db = null as never, alive = {}, crashes = 0, nowMs = 1_000_000_000, check, atEnd }: Exploration): Promise<{ states: number; ends: number }> {
  actors = processes;
  others = alive;
  now = nowMs;
  const seen = new Set<string>();
  const isNew = (s: State): boolean => {
    const names = new Map<number, number>(); // inode numbers only have to be told apart
    let key = `${s.told.map((t, i) => `${t.id}${s.dead[i] ? 'x' : ''}${s.done[i] ? 'd' : ''}`)}|${s.crashes}|${s.notes}`;
    for (const file of [...s.files.keys()].sort()) {
      const { text, ino, mtimeMs } = s.files.get(file)!;
      if (!names.has(ino)) names.set(ino, names.size);
      key += `\n${file} ${names.get(ino)} ${mtimeMs} ${text}`;
    }
    if (s.db) key += `\n${contentOf(s.db)}`;
    return seen.size < seen.add(key).size;
  };
  const view = (s: State): View => ({
    notes: s.notes,
    dead: actors.filter((_, i) => s.dead[i]).map((a) => a.pid),
    done: new Map(actors.flatMap((a, i) => (s.done[i] ? [[a.pid, s.done[i]!.value] as const] : []))),
    files: Object.fromEntries([...s.files].map(([f, { text }]) => [f, text])),
    db: (use) => {
      const copy = databaseFrom(s.db!);
      try { return use(copy); } finally { copy.close(); }
    },
  });

  const real = { pid: Object.getOwnPropertyDescriptor(process, 'pid')!, kill: process.kill };
  vi.useFakeTimers({ toFake: ['Date'], now });
  process.kill = ((pid: number) => {
    const at = actors.findIndex((a) => a.pid === pid);
    if (!step(() => (at < 0 ? pid in others : !state.dead[at]))) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    return true;
  }) as typeof process.kill;
  let ends = 0;
  try {
    const nothing: History = { id: 0, answers: [], next: new Map() };
    const stack: Array<{ s: State; way: string }> = [{ way: '', s: {
      files: new Map(Object.entries(files).map(([f, text]) => [f, { text, ino: ++inodes, mtimeMs: writtenAt }])), db,
      told: actors.map(() => nothing), done: actors.map(() => null), dead: actors.map(() => false), crashes, notes: [],
    } }];
    while (stack.length > 0) {
      const { s, way } = stack.pop()!;
      if (!isNew(s)) continue;
      if (seen.size % 1_000 === 0) await new Promise((resolve) => { setImmediate(resolve); }); // the test runner wants to hear from us
      const able = actors.map((_, i) => i).filter((i) => !s.dead[i] && !s.done[i]);
      if (able.length === 0) ends++;
      try {
        check?.(view(s));
        if (able.length === 0) atEnd?.(view(s));
      } catch (error) {
        (error as Error).message += `\n  after:${way}`;
        throw error;
      }
      for (const i of able) {
        state = { ...s, files: new Map(s.files), told: [...s.told], done: [...s.done] };
        self = i; used = 0; cut = false; random = new Map(); ids = 0;
        Object.defineProperty(process, 'pid', { value: actors[i].pid, configurable: true });
        let value: unknown;
        try {
          value = await actors[i].run();
        } catch (error) {
          if (!cut) throw error; // the code itself failed
        }
        if (!cut) state.done[i] = { value }; // else it was in the middle of something, whatever a `finally` made of it
        stack.push({ s: state, way: `${way} ${actors[i].pid}` });
        if (s.crashes > 0) {
          stack.push({ s: { ...s, dead: s.dead.map((d, k) => d || k === i), crashes: s.crashes - 1 }, way: `${way} ${actors[i].pid}†` });
        }
      }
    }
  } finally {
    Object.defineProperty(process, 'pid', real.pid);
    process.kill = real.kill;
    vi.useRealTimers();
  }
  return { states: seen.size, ends };
}
