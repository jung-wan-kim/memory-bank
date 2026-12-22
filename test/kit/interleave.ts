/**
 * Every order in which the file operations of several processes can interleave, with the code as it is.
 *
 * The code under test is synchronous and sees the world only through its file operations, `process.kill(pid, 0)`,
 * `ps` and the clock. So a process is where its operations got it: to let it take one more step, its code runs again
 * from the start, the answers it already had are given to it again, the next operation is carried out on the
 * shared files, and the run is cut off right after it. The search keeps the states it has seen (files, answers so
 * far, who is alive), so it ends, and what it says holds for every schedule of the given processes - with a
 * process dying between any two operations when `crashes` allows it.
 *
 * Use: vi.mock('node:fs', async () => (await import('./kit/interleave.js')).fsModule), and the same for
 * 'node:child_process' with `processModule` when the code asks `ps` when a process began.
 */
import path from 'node:path';

interface FileEntry { text: string | null; ino: number; mtimeMs: number }
interface Answer { value?: unknown; error?: FsError }
/** What a process has been told so far. The same answers in the same order are the same object. */
interface History { id: number; answers: Answer[]; next: Map<string, History> }
interface State {
  files: Map<string, FileEntry>;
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
  const key = answer.error ? answer.error.code : JSON.stringify(answer.value) ?? '';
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
      if (!(error instanceof FsError)) throw error;
      answer = { error };
    }
    state.told[self] = learn(state.told[self], answer);
    if (!own) { cut = true; throw new Cut(); }
  }
  const { value, error } = state.told[self].answers[used++];
  if (error) throw error;
  return value as T;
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
const put = (file: string, text: string | null, ino = ++inodes): void => { state.files.set(file, { text, ino, mtimeMs: now }); };
const under = (dir: string): string[] => [...state.files.keys()].filter((f) => f.startsWith(`${dir}/`));

/** The part of node:fs that lock code uses. test/pid-lock-real.test.ts compares it with the real one. */
const operations: Record<string, (...args: never[]) => unknown> = {
  existsSync: (file: string) => { try { return look(file, 'access') !== undefined; } catch { return false; } },
  statSync: (file: string) => { const { mtimeMs, text } = entry(file, 'stat'); return { mtimeMs, directory: text === null }; },
  readFileSync: (file: string) => {
    const { text } = entry(file, 'open');
    if (text === null) throw new FsError('EISDIR', 'read', file);
    return text;
  },
  writeFileSync: (file: string, text: string, options?: { flag?: string }) => {
    const found = look(file, 'open');
    if (found && options?.flag === 'wx') throw new FsError('EEXIST', 'open', file);
    if (found?.text === null) throw new FsError('EISDIR', 'open', file);
    put(file, String(text), found?.ino);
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
    state.files.delete(file);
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
  return name === 'statSync' ? { ...answer as object, isDirectory: () => (answer as { directory: boolean }).directory } : answer;
}]));
export const fsModule = { default: virtualFs, ...virtualFs };

/** `ps -o lstart= -p <pid>`: when that process began. */
export const processModule = {
  spawnSync: (_: string, args: string[]) => ({ stdout: step(() => {
    const pid = Number(args.at(-1));
    const began = others[pid] ?? actors.find((a) => a.pid === pid)?.began ?? 0;
    return new Date(began).toUTCString().replace(' GMT', '');
  }) }),
};

/** Something the check looks at (a lock is held, work begins). It is a step like a file operation. */
export const note = (value: unknown): void => { step(() => { state.notes = [...state.notes, [actors[self].pid, value]]; }); };

export interface View {
  notes: Array<[number, unknown]>;
  dead: number[];
  /** What each process that ended returned. */
  done: Map<number, unknown>;
  files: Record<string, string | null>;
}
export interface Exploration {
  /** What each process runs, with its pid and the time it began (default: long ago). */
  processes: Actor[];
  /** What is there before (null: a directory), last changed at `writtenAt`. */
  files?: Record<string, string | null>;
  writtenAt?: number;
  /** Other processes that are alive, and when they began. */
  alive?: Record<number, number>;
  crashes?: number;
  nowMs?: number;
  /** Called in every state; throw to report it. */
  check?: (view: View) => void;
  /** Called in every state in which nobody can go on. */
  atEnd?: (view: View) => void;
}

/** Search all schedules. Returns how many states there are; throws what a check throws, with the schedule that led there. */
export function explore({ processes, files = {}, writtenAt = 0, alive = {}, crashes = 0, nowMs = 1_000_000_000, check, atEnd }: Exploration): { states: number; ends: number } {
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
    return seen.size < seen.add(key).size;
  };
  const view = (s: State): View => ({
    notes: s.notes,
    dead: actors.filter((_, i) => s.dead[i]).map((a) => a.pid),
    done: new Map(actors.flatMap((a, i) => (s.done[i] ? [[a.pid, s.done[i]!.value] as const] : []))),
    files: Object.fromEntries([...s.files].map(([f, { text }]) => [f, text])),
  });

  const real = { pid: Object.getOwnPropertyDescriptor(process, 'pid')!, kill: process.kill, now: Date.now };
  Date.now = () => now;
  process.kill = ((pid: number) => {
    const at = actors.findIndex((a) => a.pid === pid);
    if (!step(() => (at < 0 ? pid in others : !state.dead[at]))) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    return true;
  }) as typeof process.kill;
  let ends = 0;
  try {
    const nothing: History = { id: 0, answers: [], next: new Map() };
    const stack: Array<{ s: State; way: string }> = [{ way: '', s: {
      files: new Map(Object.entries(files).map(([f, text]) => [f, { text, ino: ++inodes, mtimeMs: writtenAt }])),
      told: actors.map(() => nothing), done: actors.map(() => null), dead: actors.map(() => false), crashes, notes: [],
    } }];
    while (stack.length > 0) {
      const { s, way } = stack.pop()!;
      if (!isNew(s)) continue;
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
        self = i; used = 0; cut = false; random = new Map();
        Object.defineProperty(process, 'pid', { value: actors[i].pid, configurable: true });
        let value: unknown;
        try {
          value = actors[i].run();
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
    Date.now = real.now;
  }
  return { states: seen.size, ends };
}
