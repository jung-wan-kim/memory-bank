import fs from 'node:fs';
import net from 'node:net';

/**
 * Who is behind the path of a unix socket, and when its file may go. A killed server leaves its file. A server refuses
 * connections like a dead one while it is between bind() and listen(), and on macOS while its queue is full. And libuv
 * unlinks a socket by name when its server closes, whoever has the name by then.
 */
const PROBE_TIMEOUT_MS = 500;
/** A queue that is full now has been read by then. */
const DEAD_CONFIRM_MS = 1_000;

/** Which file it is, to see later whether it still is. Null when there is none or it is not a socket. */
export function socketIdentity(p: string): { ino: number; ctimeMs: number; mtimeMs: number } | null {
  const stat = fs.lstatSync(p, { throwIfNoEntry: false });
  return stat?.isSocket() ? { ino: stat.ino, ctimeMs: stat.ctimeMs, mtimeMs: stat.mtimeMs } : null;
}

/** Whether the name is taken, by a link to nowhere too. */
export const nameExists = (p: string): boolean => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;

export type Listener = 'alive' | 'dead' | 'absent' | 'unknown';
const REFUSALS: Record<string, Listener> = { ECONNREFUSED: 'dead', ENOENT: 'absent' };

/** 'dead': a file nobody listens on, as far as one look can tell. 'unknown': no answer, or an error that says nothing. */
export function probeSocket(p: string): Promise<Listener> {
  return new Promise((resolve) => {
    const probe = net.connect(p);
    const say = (answer: Listener): void => { probe.destroy(); resolve(answer); };
    probe.setTimeout(PROBE_TIMEOUT_MS, () => say('unknown'));
    probe.once('connect', () => say('alive'));
    probe.on('error', (error: NodeJS.ErrnoException) => say(REFUSALS[error.code ?? ''] ?? 'unknown'));
  });
}

/**
 * Remove a socket file nobody listens on: not a new one, refused twice with a pause between, and still the same file. Who
 * calls this holds the lock beside it (`<socket>.lock`), so nobody binds the name anew between the last look and the removal.
 */
export async function removeIfDead(p: string, minAgeMs: number): Promise<boolean> {
  const before = socketIdentity(p);
  // A time ahead of the clock is no age: the clock was set back since.
  if (!before || Math.abs(Date.now() - before.mtimeMs) < minAgeMs || (await probeSocket(p)) !== 'dead') return false;
  await new Promise<void>((resolve) => { setTimeout(resolve, DEAD_CONFIRM_MS).unref(); });
  if ((await probeSocket(p)) !== 'dead') return false;
  const now = socketIdentity(p);
  if (now?.ino !== before.ino || now.ctimeMs !== before.ctimeMs) return false;
  try { fs.unlinkSync(p); } catch { return false; }
  return true;
}
